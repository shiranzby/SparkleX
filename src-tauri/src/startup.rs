use chrono::Utc;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::panic::PanicHookInfo;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_STARTUP_LOG_BYTES: u64 = 256 * 1024;
static STARTUP_LOG_LOCK: Mutex<()> = Mutex::new(());

/// Returns the current Windows process integrity RID (for example `0x1000` Low,
/// `0x2000` Medium, `0x3000` High), or `None` on non-Windows targets or API failure.
pub fn process_integrity_rid() -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        use std::mem::size_of;
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::Security::{
            GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation,
            TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
        };
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        unsafe {
            let mut token = HANDLE::default();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
                return None;
            }
            let mut len = 0u32;
            let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut len);
            if (len as usize) < size_of::<TOKEN_MANDATORY_LABEL>() {
                let _ = CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; len as usize];
            let ok = GetTokenInformation(
                token,
                TokenIntegrityLevel,
                Some(buf.as_mut_ptr().cast::<c_void>()),
                len,
                &mut len,
            )
            .is_ok();
            let _ = CloseHandle(token);
            if !ok {
                return None;
            }
            let tml = &*(buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>());
            let sid = tml.Label.Sid;
            if sid.0.is_null() {
                return None;
            }
            let count_ptr = GetSidSubAuthorityCount(sid);
            if count_ptr.is_null() {
                return None;
            }
            let count = *count_ptr;
            if count == 0 {
                return None;
            }
            let rid_ptr = GetSidSubAuthority(sid, (count - 1) as u32);
            if rid_ptr.is_null() {
                return None;
            }
            Some(*rid_ptr)
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Returns `true` when an integrity RID is below Medium (`0x2000`).
pub fn is_low_integrity_rid(rid: u32) -> bool {
    rid < 0x2000
}

/// Returns `true` when the current process was downgraded below Medium Integrity.
pub fn is_process_low_integrity() -> bool {
    process_integrity_rid()
        .map(is_low_integrity_rid)
        .unwrap_or(false)
}

/// Returns a Low-Integrity-writable diagnostic directory under `%USERPROFILE%\AppData\LocalLow\Prismline`.
pub fn low_integrity_log_base() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE")?;
    let trimmed = home.to_string_lossy().trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    Some(
        PathBuf::from(trimmed)
            .join("AppData")
            .join("LocalLow")
            .join("Prismline"),
    )
}

/// Formats an actionable Chinese dialog explaining why a Low-Integrity launch cannot initialize
/// `%LOCALAPPDATA%` / WebView2 and how to repair its file integrity label.
pub fn format_low_integrity_message(exe_path: Option<&Path>, log_path: Option<&Path>) -> String {
    let exe_str = exe_path
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "prismline.exe".to_string());
    let mut msg = format!(
        "Prismline 当前在「低完整性 (Low Integrity)」受限权限下启动，无法读写 %LOCALAPPDATA%\\Prismline 或启动 WebView2 界面。\n\n\
        常见原因：程序所在目录继承了 Windows `Low Mandatory Level` 标记，导致双击时被系统自动降权。\n\n\
        修复方式（任选其一）：\n\
        1. 若由源码构建，请改用 `pnpm build:desktop` 重新打包。\n\
        2. 在终端执行以下指令恢复程序完整性级别后重新双击：\n\
        icacls \"{}\" /setintegritylevel medium\n\
        3. 或将程序复制到普通本地目录（如桌面或 D:\\Apps\\Prismline）后运行。",
        exe_str
    );
    if let Some(lp) = log_path {
        msg.push_str(&format!("\n\n诊断日志已写入：\n{}", lp.display()));
    }
    msg
}

/// Returns `true` when the current Windows process holds an elevated administrator token.
/// Fails safe to `false` if token inspection fails or on non-Windows targets.
pub fn is_process_elevated() -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        use std::mem::size_of;
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::Security::{
            GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
        };
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        unsafe {
            let mut token = HANDLE::default();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
                return false;
            }
            let mut elevation = TOKEN_ELEVATION::default();
            let mut ret_len = 0u32;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                Some((&mut elevation as *mut TOKEN_ELEVATION).cast::<c_void>()),
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
            .is_ok();
            let _ = CloseHandle(token);
            ok && elevation.TokenIsElevated != 0
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Resolves the WebView2 `userDataFolder`, separating standard (Medium Integrity) and
/// elevated (High Integrity) sessions to prevent `HRESULT 0x800700AA` profile lock errors.
pub fn resolve_webview2_data_dir(
    base: &Path,
    elevated: bool,
    env_override: Option<&str>,
) -> PathBuf {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    base.join("webview2")
        .join(if elevated { "elevated" } else { "standard" })
}

/// Returns an isolated per-PID fallback directory for automatic WebView2 recovery.
pub fn recovery_webview2_data_dir(base: &Path, pid: u32) -> PathBuf {
    base.join("webview2").join(format!("recovery-{}", pid))
}

/// Removes stale `recovery-<pid>` folders while preserving the current process's folder
/// and ignoring any in-use directories.
pub fn cleanup_stale_recovery_dirs(base: &Path, current_pid: u32) {
    let wv2_root = base.join("webview2");
    let Ok(entries) = fs::read_dir(&wv2_root) else {
        return;
    };
    let active_name = format!("recovery-{}", current_pid);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(|s| s.to_string()) else {
            continue;
        };
        if name.starts_with("recovery-") && name != active_name {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// Returns the path to SparkleX's persistent startup diagnostic log.
pub fn startup_log_path(base: &Path) -> PathBuf {
    base.join("logs").join("startup.log")
}

/// Appends a timestamped diagnostic line to `startup.log`, truncating first if the log
/// exceeds 256 KiB and ignoring I/O errors so logging itself never panics.
pub fn append_startup_log(base: &Path, message: &str) {
    let _guard = STARTUP_LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = startup_log_path(base);
    if let Some(parent) = path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    let needs_truncate = fs::metadata(&path)
        .map(|m| m.len() > MAX_STARTUP_LOG_BYTES)
        .unwrap_or(false);

    let mut opts = OpenOptions::new();
    opts.create(true).write(true);
    if needs_truncate {
        opts.truncate(true);
    } else {
        opts.append(true);
    }

    if let Ok(mut file) = opts.open(&path) {
        let line = format!("[{}] {}\n", Utc::now().to_rfc3339(), message);
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

/// Truncates `startup.log` in place under `STARTUP_LOG_LOCK` to avoid Windows rename
/// sharing violations with concurrent `append_startup_log` calls.
pub fn clear_startup_log(base: &Path) -> Result<(), String> {
    let _guard = STARTUP_LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = startup_log_path(base);
    if !path.exists() {
        return Ok(());
    }
    let mut file = OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&path)
        .map_err(|e| format!("清空应用日志失败: {}", e))?;
    file.flush().map_err(|e| format!("刷新应用日志失败: {}", e))?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn to_wide_nul(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Displays a native modal error box for fatal startup failures when GUI subsystems hide stderr.
pub fn show_fatal_error_dialog(title: &str, message: &str) {
    if std::env::var("SPARKLEX_NO_DIALOG").as_deref() == Ok("1") {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

        let title_w = to_wide_nul(title);
        let msg_w = to_wide_nul(message);
        unsafe {
            let _ = MessageBoxW(
                None,
                PCWSTR(msg_w.as_ptr()),
                PCWSTR(title_w.as_ptr()),
                MB_OK | MB_ICONERROR,
            );
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        eprintln!("[{}] {}", title, message);
    }
}

fn format_panic_message(info: &PanicHookInfo<'_>) -> String {
    let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = info.payload().downcast_ref::<String>() {
        s.clone()
    } else {
        "未知 panic 载荷".to_string()
    };

    if let Some(loc) = info.location() {
        format!(
            "panic at {}:{}:{}: {}",
            loc.file(),
            loc.line(),
            loc.column(),
            payload
        )
    } else {
        format!("panic: {}", payload)
    }
}

/// Assigns a spawned child process (such as `mihomo.exe`) to a singleton Win32 Job Object
/// configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, guaranteeing zero orphan processes
/// even if SparkleX crashes or is terminated from Task Manager.
pub fn assign_child_to_kill_on_close_job(child: &std::process::Child) {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;
        use std::sync::OnceLock;

        const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
        const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

        #[repr(C)]
        #[derive(Default)]
        struct JobObjectBasicLimitInformation {
            per_process_user_time_limit: i64,
            per_job_user_time_limit: i64,
            limit_flags: u32,
            minimum_working_set_size: usize,
            maximum_working_set_size: usize,
            active_process_limit: u32,
            affinity: usize,
            priority_class: u32,
            scheduling_class: u32,
        }

        #[repr(C)]
        #[derive(Default)]
        struct IoCounters {
            read_operation_count: u64,
            write_operation_count: u64,
            other_operation_count: u64,
            read_transfer_count: u64,
            write_transfer_count: u64,
            other_transfer_count: u64,
        }

        #[repr(C)]
        #[derive(Default)]
        struct JobObjectExtendedLimitInformation {
            basic_limit_information: JobObjectBasicLimitInformation,
            io_info: IoCounters,
            process_memory_limit: usize,
            job_memory_limit: usize,
            peak_process_memory_used: usize,
            peak_job_memory_used: usize,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: *const u16) -> isize;
            fn SetInformationJobObject(
                h_job: isize,
                job_object_information_class: u32,
                lp_job_object_information: *const c_void,
                cb_job_object_information_length: u32,
            ) -> i32;
            fn AssignProcessToJobObject(h_job: isize, h_process: isize) -> i32;
            fn CloseHandle(h_object: isize) -> i32;
        }

        static JOB_HANDLE: OnceLock<isize> = OnceLock::new();
        let job = *JOB_HANDLE.get_or_init(|| unsafe {
            let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if h == 0 {
                return 0;
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                h,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                let _ = CloseHandle(h);
                return 0;
            }
            h
        });
        if job != 0 {
            let proc_handle = child.as_raw_handle() as isize;
            unsafe {
                let _ = AssignProcessToJobObject(job, proc_handle);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = child;
    }
}

/// Terminates ONLY orphan `mihomo.exe` processes whose executable path strictly matches
/// `<base>/bin/mihomo.exe`. Never touches external `mihomo.exe` binaries (e.g. Sparkle.exe).
pub fn reap_orphan_managed_mihomo_in_dir(base: &Path) {
    let target = base.join("bin").join("mihomo.exe");
    let Ok(target_canon) = fs::canonicalize(&target) else {
        return;
    };
    let target_norm = target_canon.to_string_lossy().to_ascii_lowercase();

    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let self_pid = Pid::from_u32(std::process::id());
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::new().with_exe(UpdateKind::Always),
    );
    let mut killed_pids = Vec::new();
    for (pid, proc_info) in sys.processes() {
        if *pid == self_pid || proc_info.parent() == Some(self_pid) {
            continue;
        }
        let Some(exe) = proc_info.exe() else {
            continue;
        };
        let Ok(exe_canon) = fs::canonicalize(exe) else {
            continue;
        };
        if exe_canon.to_string_lossy().to_ascii_lowercase() == target_norm {
            if proc_info.kill() {
                killed_pids.push(*pid);
            }
        }
    }
    if !killed_pids.is_empty() {
        for _ in 0..10 {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&killed_pids),
                true,
                ProcessRefreshKind::new(),
            );
            if killed_pids.iter().all(|pid| sys.process(*pid).is_none()) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

/// Installs a global panic hook that records panics into `startup.log` and alerts the user
/// instead of letting `windows_subsystem = "windows"` exit silently.
pub fn install_panic_hook(base: PathBuf) {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let details = format_panic_message(info);
        append_startup_log(&base, &format!("FATAL {}", details));
        let log_file = startup_log_path(&base);
        let dialog_body = format!(
            "SparkleX 启动或运行过程中遇到异常并退出：\n\n{}\n\n诊断日志已写入：\n{}",
            details,
            log_file.display()
        );
        show_fatal_error_dialog("SparkleX 启动或运行异常", &dialog_body);
        prev(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn standard_and_elevated_use_separate_webview2_directories() {
        let base = PathBuf::from(r"C:\Users\Test\AppData\Local\SparkleX");
        let std_dir = resolve_webview2_data_dir(&base, false, None);
        let ele_dir = resolve_webview2_data_dir(&base, true, None);
        assert_ne!(std_dir, ele_dir);
        assert_eq!(std_dir, base.join("webview2").join("standard"));
        assert_eq!(ele_dir, base.join("webview2").join("elevated"));
    }

    #[test]
    fn env_override_takes_precedence_for_webview2_directory() {
        let base = PathBuf::from(r"C:\Users\Test\AppData\Local\SparkleX");
        let custom = resolve_webview2_data_dir(&base, false, Some("  D:\\Custom\\WV2  "));
        assert_eq!(custom, PathBuf::from("D:\\Custom\\WV2"));

        let blank_override = resolve_webview2_data_dir(&base, true, Some("   "));
        assert_eq!(blank_override, base.join("webview2").join("elevated"));
    }

    #[test]
    fn startup_log_creates_directory_and_appends_entries() {
        let tmp =
            std::env::temp_dir().join(format!("sparklex-startup-log-{}", Uuid::new_v4().simple()));
        append_startup_log(&tmp, "first line");
        append_startup_log(&tmp, "second line");

        let log_file = startup_log_path(&tmp);
        assert!(log_file.is_file());
        let text = fs::read_to_string(&log_file).unwrap();
        assert!(text.contains("first line"));
        assert!(text.contains("second line"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cleanup_stale_recovery_dirs_removes_old_and_keeps_active() {
        let tmp =
            std::env::temp_dir().join(format!("sparklex-recovery-{}", Uuid::new_v4().simple()));
        let wv2_root = tmp.join("webview2");
        let stale_a = wv2_root.join("recovery-1001");
        let stale_b = wv2_root.join("recovery-2002");
        let active = recovery_webview2_data_dir(&tmp, 3003);
        let normal = resolve_webview2_data_dir(&tmp, false, None);

        for dir in [&stale_a, &stale_b, &active, &normal] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(stale_a.join("marker.txt"), "old").unwrap();

        cleanup_stale_recovery_dirs(&tmp, 3003);

        assert!(!stale_a.exists());
        assert!(!stale_b.exists());
        assert!(active.is_dir());
        assert!(normal.is_dir());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn low_integrity_rid_classification() {
        assert!(is_low_integrity_rid(0x0000));
        assert!(is_low_integrity_rid(0x1000));
        assert!(!is_low_integrity_rid(0x2000));
        assert!(!is_low_integrity_rid(0x3000));
        assert!(!is_low_integrity_rid(0x4000));
    }

    #[test]
    fn format_low_integrity_message_includes_icacls_command() {
        let exe = PathBuf::from(r"F:\Test\sparklex.exe");
        let log = PathBuf::from(r"C:\Users\Test\AppData\LocalLow\SparkleX\logs\startup.log");
        let msg = format_low_integrity_message(Some(&exe), Some(&log));
        assert!(msg.contains(r#"icacls "F:\Test\sparklex.exe" /setintegritylevel medium"#));
        assert!(msg.contains("Low Integrity"));
        assert!(msg.contains(r"C:\Users\Test\AppData\LocalLow\SparkleX\logs\startup.log"));
    }
}
