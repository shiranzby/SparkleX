use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::service_ipc::{
    has_reparse_point_in_ancestry, load_token_file, send_pipe_request_with_expected_pid,
    service_program_data_dir, ServiceRequest, DEFAULT_PIPE_NAME, DEFAULT_SERVICE_NAME,
    SERVICE_PROTOCOL_VERSION, SERVICE_TOKEN_FILE,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatusSnapshot {
    pub installed: bool,
    pub running: bool,
    pub pipe_reachable: bool,
    pub protocol_version: u32,
    pub service_pid: Option<u32>,
    pub message: String,
    pub can_manage: bool,
}

#[cfg(target_os = "windows")]
fn query_scm_service_status() -> (bool, bool, Option<u32>) {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_ACCESS_DENIED;
    use windows::Win32::System::Services::{
        CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx,
        SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_RUNNING,
        SERVICE_STATUS_PROCESS,
    };

    unsafe {
        let Ok(scm) = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT) else {
            return (false, false, None);
        };
        let name_w: Vec<u16> = DEFAULT_SERVICE_NAME
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let svc = match OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_QUERY_STATUS) {
            Ok(h) => h,
            Err(e) => {
                let _ = CloseServiceHandle(scm);
                // ERROR_ACCESS_DENIED means the service exists but caller lacks query rights.
                let installed = e.code() == ERROR_ACCESS_DENIED.to_hresult();
                return (installed, false, None);
            }
        };
        let mut status = SERVICE_STATUS_PROCESS::default();
        let mut bytes_needed = 0u32;
        let buf = std::slice::from_raw_parts_mut(
            (&mut status as *mut SERVICE_STATUS_PROCESS) as *mut u8,
            std::mem::size_of::<SERVICE_STATUS_PROCESS>(),
        );
        let ok = QueryServiceStatusEx(
            svc,
            SC_STATUS_PROCESS_INFO,
            Some(buf),
            &mut bytes_needed,
        )
        .is_ok();
        let _ = CloseServiceHandle(svc);
        let _ = CloseServiceHandle(scm);
        if !ok {
            return (true, false, None);
        }
        let running = status.dwCurrentState == SERVICE_RUNNING;
        let pid = (status.dwProcessId > 0).then_some(status.dwProcessId);
        (true, running, pid)
    }
}

#[cfg(not(target_os = "windows"))]
fn query_scm_service_status() -> (bool, bool, Option<u32>) {
    (false, false, None)
}

pub async fn get_service_status(base: &Path) -> ServiceStatusSnapshot {
    let can_manage =
        !crate::storage::is_isolated_data_dir(base) && crate::storage::is_live_app_dir(base);
    if !can_manage {
        return ServiceStatusSnapshot {
            installed: false,
            running: false,
            pipe_reachable: false,
            protocol_version: SERVICE_PROTOCOL_VERSION,
            service_pid: None,
            message: "当前处于隔离数据目录模式，系统服务管理已安全禁用".to_string(),
            can_manage: false,
        };
    }

    let (installed, running, scm_pid) =
        tokio::task::spawn_blocking(query_scm_service_status)
            .await
            .unwrap_or((false, false, None));

    let mut pipe_reachable = false;
    let mut service_pid = scm_pid;
    if running {
        if let Some(expected_pid) = scm_pid {
            let token_path = service_program_data_dir().join(SERVICE_TOKEN_FILE);
            if let Ok(token) = load_token_file(&token_path) {
                if let Ok(resp) = send_pipe_request_with_expected_pid(
                    DEFAULT_PIPE_NAME,
                    &token,
                    ServiceRequest::Ping,
                    Some(expected_pid),
                )
                .await
                {
                    if resp.ok {
                        pipe_reachable = true;
                        service_pid = resp.pid.or(service_pid);
                    }
                }
            }
        }
    }

    let message = if !installed {
        "尚未安装 PrismlineService（可选；默认零权限 RuleInject 无需服务）".to_string()
    } else if running && pipe_reachable {
        "PrismlineService 运行中且 Named Pipe 鉴权连通".to_string()
    } else if running {
        "PrismlineService 运行中（受限管理管道仅限管理员/SYSTEM 会话鉴权）".to_string()
    } else {
        "PrismlineService 已安装但当前未运行".to_string()
    };

    ServiceStatusSnapshot {
        installed,
        running,
        pipe_reachable,
        protocol_version: SERVICE_PROTOCOL_VERSION,
        service_pid,
        message,
        can_manage: true,
    }
}

/// Installs or uninstalls the optional Windows service ONLY when running against the live app dir
/// and ONLY upon explicit user button click (triggers standard Windows UAC prompt).
/// Uses direct `ShellExecuteExW` invoking `prismline-service.exe --install-service|--uninstall-service`
/// (which calls Win32 SCM APIs directly and stages the binary under `%ProgramData%\PrismlineService`
/// with a SYSTEM+Administrators DACL). Zero PowerShell / `sc.exe` command construction.
pub fn install_or_uninstall_service_if_live_app_dir(base: &Path, install: bool) -> Result<(), String> {
    if crate::storage::is_isolated_data_dir(base) || !crate::storage::is_live_app_dir(base) {
        return Err("隔离目录禁止安装或卸载系统服务".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
        use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .ok_or_else(|| "无法定位 Prismline 安装目录".to_string())?;
        let candidate_app = exe_dir.join("prismline-service.exe");
        let candidate_staged = service_program_data_dir().join("prismline-service.exe");
        let svc_bin = if install {
            if has_reparse_point_in_ancestry(&candidate_app) {
                return Err("拒绝执行包含符号链接或重解析点的服务可执行文件".to_string());
            }
            candidate_app
        } else {
            let staged_has_reparse = has_reparse_point_in_ancestry(&candidate_staged);
            let staged_meta = if staged_has_reparse {
                return Err("拒绝执行包含符号链接或重解析点的已安装服务可执行文件".to_string());
            } else {
                std::fs::symlink_metadata(&candidate_staged).ok()
            };
            match staged_meta {
                Some(m) if m.file_type().is_file() => candidate_staged,
                Some(_) => {
                    return Err("已安装服务路径不是常规文件，已拒绝回退执行".to_string());
                }
                None => candidate_app,
            }
        };
        if has_reparse_point_in_ancestry(&svc_bin) {
            return Err("拒绝执行包含符号链接或重解析点的服务可执行文件".to_string());
        }
        if !std::fs::symlink_metadata(&svc_bin).is_ok_and(|m| m.file_type().is_file()) {
            return Err(format!(
                "未找到服务可执行文件：{}（请先构建完整发行包）",
                svc_bin.display()
            ));
        }

        let flag = if install {
            "--install-service"
        } else {
            "--uninstall-service"
        };
        let verb_w: Vec<u16> = "runas".encode_utf16().chain(std::iter::once(0)).collect();
        let file_w: Vec<u16> = svc_bin
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let params_w: Vec<u16> = flag.encode_utf16().chain(std::iter::once(0)).collect();

        let mut sei = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            lpVerb: PCWSTR(verb_w.as_ptr()),
            lpFile: PCWSTR(file_w.as_ptr()),
            lpParameters: PCWSTR(params_w.as_ptr()),
            nShow: SW_HIDE.0,
            ..Default::default()
        };

        unsafe {
            ShellExecuteExW(&mut sei)
                .map_err(|_| "用户取消了 UAC 授权或无法拉起提权服务管理程序".to_string())?;
            if sei.hProcess.is_invalid() {
                return Err("未能获取服务管理程序进程句柄，请刷新状态确认结果".to_string());
            }
            let wait = WaitForSingleObject(sei.hProcess, 15_000);
            if wait != WAIT_OBJECT_0 {
                let _ = CloseHandle(sei.hProcess);
                return Err("等待系统服务变更超时，请稍后刷新状态确认".to_string());
            }
            let mut exit_code = 1u32;
            let got_exit = GetExitCodeProcess(sei.hProcess, &mut exit_code).is_ok();
            let _ = CloseHandle(sei.hProcess);
            if !got_exit || exit_code != 0 {
                return Err(format!("服务管理程序执行失败（退出码 {}）", exit_code));
            }
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = install;
        Err("系统服务仅支持 Windows".to_string())
    }
}
