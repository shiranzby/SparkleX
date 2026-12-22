use std::fs;
use std::path::PathBuf;

use prismline_lib::service_ipc::{
    apply_admin_only_dacl, has_reparse_point_in_ancestry, is_valid_pipe_name,
    load_or_create_token_file, run_named_pipe_server, service_program_data_dir,
    DEFAULT_PIPE_NAME, DEFAULT_SERVICE_NAME, SCM_PIPE_SDDL, SERVICE_TOKEN_FILE,
    STANDALONE_PIPE_SDDL,
};
use tokio::sync::watch;

enum CliMode {
    Scm,
    InstallService,
    UninstallService,
    Standalone {
        pipe_name: String,
        token_file: PathBuf,
        data_dir: PathBuf,
    },
}

fn parse_cli_args(args: &[String]) -> Result<CliMode, String> {
    if args.len() <= 1 {
        return Ok(CliMode::Scm);
    }
    if args.len() == 2 && args[1] == "--install-service" {
        return Ok(CliMode::InstallService);
    }
    if args.len() == 2 && args[1] == "--uninstall-service" {
        return Ok(CliMode::UninstallService);
    }

    let mut pipe_name = None;
    let mut token_file = None;
    let mut data_dir = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--standalone-pipe" => {
                if pipe_name.is_some() {
                    return Err("重复参数 --standalone-pipe".to_string());
                }
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| "缺少 --standalone-pipe 参数值".to_string())?;
                pipe_name = Some(v.clone());
                i += 2;
            }
            "--token-file" => {
                if token_file.is_some() {
                    return Err("重复参数 --token-file".to_string());
                }
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| "缺少 --token-file 参数值".to_string())?;
                token_file = Some(PathBuf::from(v));
                i += 2;
            }
            "--data-dir" => {
                if data_dir.is_some() {
                    return Err("重复参数 --data-dir".to_string());
                }
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| "缺少 --data-dir 参数值".to_string())?;
                data_dir = Some(PathBuf::from(v));
                i += 2;
            }
            other => {
                return Err(format!("未知参数: {}", other));
            }
        }
    }

    let pipe = pipe_name.ok_or_else(|| "独立模式必须提供 --standalone-pipe".to_string())?;
    let tok = token_file.ok_or_else(|| "独立模式必须显式提供 --token-file".to_string())?;
    let dir = data_dir.ok_or_else(|| "独立模式必须显式提供 --data-dir".to_string())?;
    Ok(CliMode::Standalone {
        pipe_name: pipe,
        token_file: tok,
        data_dir: dir,
    })
}

fn run_standalone(pipe_name: String, token_file: PathBuf, data_dir: PathBuf) -> Result<(), String> {
    if !is_valid_pipe_name(&pipe_name) {
        return Err("管道名称非法".to_string());
    }
    let token = load_or_create_token_file(&token_file, false)?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| format!("初始化运行时失败: {}", e))?;
    rt.block_on(async move {
        let (tx, rx) = watch::channel(false);
        tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            let _ = tx.send(true);
        });
        run_named_pipe_server(pipe_name, token, data_dir, STANDALONE_PIPE_SDDL, rx).await
    })
}

#[cfg(target_os = "windows")]
mod scm {
    use super::*;
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::System::Services::{
        ChangeServiceConfigW, CloseServiceHandle, ControlService, CreateServiceW, DeleteService,
        OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, RegisterServiceCtrlHandlerExW,
        SetServiceStatus, StartServiceCtrlDispatcherW, StartServiceW, SC_MANAGER_CREATE_SERVICE,
        SC_STATUS_PROCESS_INFO, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_ALL_ACCESS,
        SERVICE_AUTO_START, SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SHUTDOWN,
        SERVICE_CONTROL_STOP, SERVICE_ERROR_NORMAL, SERVICE_RUNNING, SERVICE_START_PENDING,
        SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STATUS_PROCESS, SERVICE_STOPPED,
        SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
    };

    static STOP_TX: OnceLock<watch::Sender<bool>> = OnceLock::new();
    static STATUS_HANDLE: OnceLock<usize> = OnceLock::new();

    fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn report_state(
        handle: SERVICE_STATUS_HANDLE,
        state: windows::Win32::System::Services::SERVICE_STATUS_CURRENT_STATE,
        accepted: u32,
        exit_code: u32,
        wait_hint: u32,
    ) {
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: accepted,
            dwWin32ExitCode: if exit_code == 0 { 0 } else { 1066 /* ERROR_SERVICE_SPECIFIC_ERROR */ },
            dwServiceSpecificExitCode: exit_code,
            dwCheckPoint: 0,
            dwWaitHint: wait_hint,
        };
        let _ = SetServiceStatus(handle, &status);
    }

    unsafe extern "system" fn ctrl_handler(
        control: u32,
        _event_type: u32,
        _event_data: *mut c_void,
        _context: *mut c_void,
    ) -> u32 {
        match control {
            SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
                if let Some(&raw) = STATUS_HANDLE.get() {
                    report_state(
                        SERVICE_STATUS_HANDLE(raw as *mut c_void),
                        SERVICE_STOP_PENDING,
                        0,
                        0,
                        5000,
                    );
                }
                if let Some(tx) = STOP_TX.get() {
                    let _ = tx.send(true);
                }
                0
            }
            SERVICE_CONTROL_INTERROGATE => 0,
            _ => 120,
        }
    }

    unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
        let name_w = to_wide_nul(DEFAULT_SERVICE_NAME);
        let Ok(handle) =
            RegisterServiceCtrlHandlerExW(PCWSTR(name_w.as_ptr()), Some(ctrl_handler), None)
        else {
            return;
        };
        let _ = STATUS_HANDLE.set(handle.0 as usize);
        report_state(handle, SERVICE_START_PENDING, 0, 0, 5000);

        let result = std::panic::catch_unwind(|| {
            let base = service_program_data_dir();
            for sub in ["", "bin", "work"] {
                let d = if sub.is_empty() {
                    base.clone()
                } else {
                    base.join(sub)
                };
                if has_reparse_point_in_ancestry(&d)
                    || fs::create_dir_all(&d).is_err()
                    || apply_admin_only_dacl(&d).is_err()
                {
                    return 1u32;
                }
            }
            let token = match load_or_create_token_file(&base.join(SERVICE_TOKEN_FILE), true) {
                Ok(t) => t,
                Err(_) => return 1u32,
            };
            let (tx, rx) = watch::channel(false);
            let _ = STOP_TX.set(tx);
            report_state(
                handle,
                SERVICE_RUNNING,
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN,
                0,
                0,
            );

            match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => match rt.block_on(run_named_pipe_server(
                    DEFAULT_PIPE_NAME.to_string(),
                    token,
                    base,
                    SCM_PIPE_SDDL,
                    rx,
                )) {
                    Ok(()) => 0,
                    Err(_) => 1,
                },
                Err(_) => 1,
            }
        });
        let exit_code = result.unwrap_or(2);
        report_state(handle, SERVICE_STOPPED, 0, exit_code, 0);
    }

    pub fn run_scm() -> Result<(), String> {
        let mut name_w = to_wide_nul(DEFAULT_SERVICE_NAME);
        let table = [
            SERVICE_TABLE_ENTRYW {
                lpServiceName: PWSTR(name_w.as_mut_ptr()),
                lpServiceProc: Some(service_main),
            },
            SERVICE_TABLE_ENTRYW {
                lpServiceName: PWSTR::null(),
                lpServiceProc: None,
            },
        ];
        unsafe {
            StartServiceCtrlDispatcherW(table.as_ptr())
                .map_err(|e| format!("启动 SCM 服务分发失败（独立测试请传 --standalone-pipe）: {}", e))
        }
    }

    unsafe fn wait_for_state(
        svc: windows::Win32::System::Services::SC_HANDLE,
        desired: windows::Win32::System::Services::SERVICE_STATUS_CURRENT_STATE,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let mut status = SERVICE_STATUS_PROCESS::default();
            let mut needed = 0u32;
            let buf = std::slice::from_raw_parts_mut(
                (&mut status as *mut SERVICE_STATUS_PROCESS).cast::<u8>(),
                std::mem::size_of::<SERVICE_STATUS_PROCESS>(),
            );
            if QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, Some(buf), &mut needed).is_ok()
                && status.dwCurrentState == desired
            {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn install_service() -> Result<(), String> {
        if !prismline_lib::startup::is_process_elevated() {
            return Err("安装系统服务需要管理员权限".to_string());
        }
        let cur_exe =
            std::env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径: {}", e))?;
        if has_reparse_point_in_ancestry(&cur_exe) {
            return Err("拒绝从包含符号链接或重解析点的路径安装系统服务".to_string());
        }

        // Stage the service binary inside %ProgramData%\PrismlineService protected by SYSTEM+Admins DACL
        // so modifying the user's app folder cannot escalate to SYSTEM.
        let base = service_program_data_dir();
        if has_reparse_point_in_ancestry(&base) {
            return Err("ProgramData 服务目录包含非法重解析点".to_string());
        }
        for sub in ["", "bin", "work"] {
            let d = if sub.is_empty() {
                base.clone()
            } else {
                base.join(sub)
            };
            if has_reparse_point_in_ancestry(&d) {
                return Err(format!("服务子目录包含非法重解析点: {}", d.display()));
            }
            fs::create_dir_all(&d).map_err(|e| format!("创建服务目录失败: {}", e))?;
            apply_admin_only_dacl(&d)?;
        }
        let dst_exe = base.join("prismline-service.exe");
        if has_reparse_point_in_ancestry(&dst_exe) {
            return Err("目标服务二进制包含非法重解析点".to_string());
        }
        let strip_v = |p: &std::path::Path| {
            let s = p.to_string_lossy();
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        };
        let cur_cmp = fs::canonicalize(&cur_exe)
            .map(|p| strip_v(&p))
            .unwrap_or_else(|_| strip_v(&cur_exe));
        let dst_cmp = fs::canonicalize(&dst_exe)
            .map(|p| strip_v(&p))
            .unwrap_or_else(|_| strip_v(&dst_exe));
        let same_exe = cur_cmp.eq_ignore_ascii_case(&dst_cmp);
        if dst_exe.exists() {
            prismline_lib::service_ipc::reject_hardlinks(&dst_exe)?;
            apply_admin_only_dacl(&dst_exe)?;
        }
        if !same_exe {
            // Stage copy with admin-only DACL BEFORE stopping the old service so partial failure never corrupts dst_exe.
            let tmp_exe = base.join(format!("prismline-service.new-{}.exe", uuid::Uuid::new_v4().simple()));
            if let Err(e) = fs::copy(&cur_exe, &tmp_exe) {
                let _ = fs::remove_file(&tmp_exe);
                return Err(format!("暂存服务二进制失败: {}", e));
            }
            if let Err(e) = apply_admin_only_dacl(&tmp_exe) {
                let _ = fs::remove_file(&tmp_exe);
                return Err(e);
            }
            if let Ok(scm_stop) =
                unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), windows::Win32::System::Services::SC_MANAGER_CONNECT) }
            {
                let nw = to_wide_nul(DEFAULT_SERVICE_NAME);
                if let Ok(svc_stop) = unsafe { OpenServiceW(scm_stop, PCWSTR(nw.as_ptr()), SERVICE_ALL_ACCESS) } {
                    let mut st = SERVICE_STATUS::default();
                    let _ = unsafe { ControlService(svc_stop, SERVICE_CONTROL_STOP, &mut st) };
                    let stopped = unsafe { wait_for_state(svc_stop, SERVICE_STOPPED, Duration::from_secs(8)) };
                    let _ = unsafe { CloseServiceHandle(svc_stop) };
                    if !stopped {
                        let _ = unsafe { CloseServiceHandle(scm_stop) };
                        let _ = fs::remove_file(&tmp_exe);
                        return Err("等待旧系统服务停止超时，已放弃覆盖".to_string());
                    }
                }
                let _ = unsafe { CloseServiceHandle(scm_stop) };
            }
            if let Err(e) = fs::rename(&tmp_exe, &dst_exe) {
                let _ = fs::remove_file(&tmp_exe);
                return Err(format!("原子替换服务二进制失败: {}", e));
            }
        } else {
            // Stop the running service before rotating the token so IPC never desyncs.
            if let Ok(scm_stop) =
                unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), windows::Win32::System::Services::SC_MANAGER_CONNECT) }
            {
                let nw = to_wide_nul(DEFAULT_SERVICE_NAME);
                if let Ok(svc_stop) = unsafe { OpenServiceW(scm_stop, PCWSTR(nw.as_ptr()), SERVICE_ALL_ACCESS) } {
                    let mut st = SERVICE_STATUS::default();
                    let _ = unsafe { ControlService(svc_stop, SERVICE_CONTROL_STOP, &mut st) };
                    let stopped = unsafe { wait_for_state(svc_stop, SERVICE_STOPPED, Duration::from_secs(8)) };
                    let _ = unsafe { CloseServiceHandle(svc_stop) };
                    if !stopped {
                        let _ = unsafe { CloseServiceHandle(scm_stop) };
                        return Err("等待旧系统服务停止超时，已放弃轮换令牌".to_string());
                    }
                }
                let _ = unsafe { CloseServiceHandle(scm_stop) };
            }
        }
        apply_admin_only_dacl(&dst_exe)?;
        // Always regenerate token on install to eliminate any pre-planted token file.
        prismline_lib::service_ipc::regenerate_token_file(&base.join(SERVICE_TOKEN_FILE), true)?;

        let bin_path_quoted = format!("\"{}\"", dst_exe.to_string_lossy());
        let name_w = to_wide_nul(DEFAULT_SERVICE_NAME);
        let display_w = to_wide_nul("Prismline Helper Service");
        let bin_w = to_wide_nul(&bin_path_quoted);

        unsafe {
            const ERROR_SERVICE_EXISTS_HR: i32 = -2147023823; // HRESULT_FROM_WIN32(1073)
            const ERROR_SERVICE_ALREADY_RUNNING_HR: i32 = -2147023840; // HRESULT_FROM_WIN32(1056)
            let scm = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CREATE_SERVICE)
                .map_err(|e| format!("打开 SCM 失败: {}", e))?;
            let svc = match CreateServiceW(
                scm,
                PCWSTR(name_w.as_ptr()),
                PCWSTR(display_w.as_ptr()),
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL,
                PCWSTR(bin_w.as_ptr()),
                PCWSTR::null(),
                None,
                PCWSTR::null(),
                PCWSTR::null(),
                PCWSTR::null(),
            ) {
                Ok(h) => h,
                Err(create_err) if create_err.code().0 == ERROR_SERVICE_EXISTS_HR => {
                    let h = match OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_ALL_ACCESS) {
                        Ok(h) => h,
                        Err(e) => {
                            let _ = CloseServiceHandle(scm);
                            return Err(format!("打开已存在服务失败: {}", e));
                        }
                    };
                    if let Err(e) = ChangeServiceConfigW(
                        h,
                        SERVICE_WIN32_OWN_PROCESS,
                        SERVICE_AUTO_START,
                        SERVICE_ERROR_NORMAL,
                        PCWSTR(bin_w.as_ptr()),
                        PCWSTR::null(),
                        None,
                        PCWSTR::null(),
                        PCWSTR::null(),
                        PCWSTR::null(),
                        PCWSTR(display_w.as_ptr()),
                    ) {
                        let _ = CloseServiceHandle(h);
                        let _ = CloseServiceHandle(scm);
                        return Err(format!("更新已存在服务配置失败: {}", e));
                    }
                    h
                }
                Err(create_err) => {
                    let _ = CloseServiceHandle(scm);
                    return Err(format!("创建系统服务失败: {}", create_err));
                }
            };
            if let Err(start_err) = StartServiceW(svc, None) {
                if start_err.code().0 != ERROR_SERVICE_ALREADY_RUNNING_HR {
                    let _ = CloseServiceHandle(svc);
                    let _ = CloseServiceHandle(scm);
                    return Err(format!("启动系统服务失败: {}", start_err));
                }
            }
            let running = wait_for_state(svc, SERVICE_RUNNING, Duration::from_secs(5));
            let _ = CloseServiceHandle(svc);
            let _ = CloseServiceHandle(scm);
            if !running {
                return Err("系统服务启动超时，请稍后刷新状态确认".to_string());
            }
        }
        Ok(())
    }

    pub fn uninstall_service() -> Result<(), String> {
        if !prismline_lib::startup::is_process_elevated() {
            return Err("卸载系统服务需要管理员权限".to_string());
        }
        let name_w = to_wide_nul(DEFAULT_SERVICE_NAME);
        unsafe {
            let scm = OpenSCManagerW(
                PCWSTR::null(),
                PCWSTR::null(),
                windows::Win32::System::Services::SC_MANAGER_CONNECT,
            )
            .map_err(|e| format!("打开 SCM 失败: {}", e))?;
            if let Ok(svc) = OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_ALL_ACCESS) {
                let mut st = SERVICE_STATUS::default();
                let _ = ControlService(svc, SERVICE_CONTROL_STOP, &mut st);
                let stopped = wait_for_state(svc, SERVICE_STOPPED, Duration::from_secs(8));
                let del_res = DeleteService(svc);
                let _ = CloseServiceHandle(svc);
                let _ = CloseServiceHandle(scm);
                if let Err(e) = del_res {
                    return Err(format!("删除服务失败: {}", e));
                }
                if !stopped {
                    return Err("服务已标记删除，但等待停止超时".to_string());
                }
            } else {
                let _ = CloseServiceHandle(scm);
            }
        }
        let base = service_program_data_dir();
        let strip_v = |p: &std::path::Path| -> String {
            let s = p.to_string_lossy();
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        };
        let cur_cmp = std::env::current_exe()
            .ok()
            .map(|p| fs::canonicalize(&p).map(|c| strip_v(&c)).unwrap_or_else(|_| strip_v(&p)));
        for f in [SERVICE_TOKEN_FILE, "prismline-service.exe"] {
            let p = base.join(f);
            if !has_reparse_point_in_ancestry(&p) {
                if let Err(e) = fs::remove_file(&p) {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        continue;
                    }
                    let target_cmp = fs::canonicalize(&p).map(|c| strip_v(&c)).unwrap_or_else(|_| strip_v(&p));
                    let is_self = f == "prismline-service.exe"
                        && cur_cmp.as_deref().is_some_and(|c| c.eq_ignore_ascii_case(&target_cmp));
                    if is_self && e.kind() == std::io::ErrorKind::PermissionDenied {
                        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_DELAY_UNTIL_REBOOT};
                        let pw = to_wide_nul(&target_cmp);
                        let _ = unsafe { MoveFileExW(PCWSTR(pw.as_ptr()), PCWSTR::null(), MOVEFILE_DELAY_UNTIL_REBOOT) };
                        continue;
                    }
                    return Err(format!("清理 {} 失败: {}", p.display(), e));
                }
            }
        }
        Ok(())
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let res = match parse_cli_args(&args) {
        Ok(CliMode::Standalone {
            pipe_name,
            token_file,
            data_dir,
        }) => run_standalone(pipe_name, token_file, data_dir),
        Ok(CliMode::Scm) => {
            #[cfg(target_os = "windows")]
            {
                scm::run_scm()
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("prismline-service SCM 模式仅支持 Windows".to_string())
            }
        }
        Ok(CliMode::InstallService) => {
            #[cfg(target_os = "windows")]
            {
                scm::install_service()
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("安装系统服务仅支持 Windows".to_string())
            }
        }
        Ok(CliMode::UninstallService) => {
            #[cfg(target_os = "windows")]
            {
                scm::uninstall_service()
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("卸载系统服务仅支持 Windows".to_string())
            }
        }
        Err(err) => Err(err),
    };
    if let Err(err) = res {
        eprintln!("[prismline-service] {}", err);
        std::process::exit(1);
    }
}
