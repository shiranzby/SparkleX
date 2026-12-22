use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{watch, Semaphore};
use uuid::Uuid;

pub const DEFAULT_SERVICE_NAME: &str = "PrismlineService";
pub const DEFAULT_PIPE_NAME: &str = r"\\.\pipe\PrismlineService";
pub const SERVICE_PROTOCOL_VERSION: u32 = 1;
pub const MAX_IPC_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_PIPE_INSTANCES: usize = 16;
pub const IPC_IO_TIMEOUT: Duration = Duration::from_secs(5);
pub const SERVICE_TOKEN_FILE: &str = "service-token.key";
pub const FIREWALL_RULE_NAME: &str = "Prismline EasyTier SOCKS5 Block Non-Loopback";
pub const ADMIN_ONLY_SDDL: &str = "O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
pub const SCM_PIPE_SDDL: &str = "D:(A;;GA;;;SY)(A;;GA;;;BA)";
pub const STANDALONE_PIPE_SDDL: &str = "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;OW)";

static FIREWALL_LOCK: Mutex<()> = Mutex::new(());
static MIHOMO_LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceEnvelope {
    pub token: String,
    pub request: ServiceRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ServiceRequest {
    Ping,
    GetStatus,
    StartMihomo {
        bin_path: String,
        config_path: String,
        work_dir: String,
    },
    StopMihomo,
    ApplyFirewallRule {
        port: u16,
    },
    RemoveFirewallRule,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceResponse {
    pub ok: bool,
    pub error: Option<String>,
    pub protocol_version: u32,
    pub pid: Option<u32>,
    pub mihomo_running: Option<bool>,
    pub mihomo_pid: Option<u32>,
    pub message: Option<String>,
}

impl ServiceResponse {
    pub fn ok_msg(msg: impl Into<String>, mihomo_pid: Option<u32>) -> Self {
        Self {
            ok: true,
            error: None,
            protocol_version: SERVICE_PROTOCOL_VERSION,
            pid: Some(std::process::id()),
            mihomo_running: Some(mihomo_pid.is_some()),
            mihomo_pid,
            message: Some(msg.into()),
        }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(msg.into()),
            protocol_version: SERVICE_PROTOCOL_VERSION,
            pid: Some(std::process::id()),
            mihomo_running: None,
            mihomo_pid: None,
            message: None,
        }
    }

    /// Used for unauthenticated rejections so the service never discloses its PID.
    pub fn err_unauth(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(msg.into()),
            protocol_version: SERVICE_PROTOCOL_VERSION,
            pid: None,
            mihomo_running: None,
            mihomo_pid: None,
            message: None,
        }
    }
}

/// Returns the fixed machine-level directory owned by SYSTEM/Administrators (`%ProgramData%\PrismlineService`)
/// resolved via `SHGetKnownFolderPath(FOLDERID_ProgramData)` (ignoring caller-controlled env vars).
/// Never honors `PRISMLINE_DATA_DIR`, `SPARKLEX_DATA_DIR`, `%LOCALAPPDATA%`, or `Temp`.
pub fn service_program_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::Com::CoTaskMemFree;
        use windows::Win32::UI::Shell::{
            FOLDERID_ProgramData, SHGetKnownFolderPath, KF_FLAG_DEFAULT,
        };
        unsafe {
            if let Ok(pwstr) = SHGetKnownFolderPath(&FOLDERID_ProgramData, KF_FLAG_DEFAULT, None) {
                let s = pwstr.to_string().ok();
                CoTaskMemFree(Some(pwstr.0.cast()));
                if let Some(dir) = s {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
                        return PathBuf::from(trimmed).join("PrismlineService");
                    }
                }
            }
        }
    }
    PathBuf::from(r"C:\ProgramData\PrismlineService")
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn is_valid_hex_token(token: &str) -> bool {
    let t = token.trim();
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn generate_hex_token() -> String {
    let mut hasher = Sha256::new();
    for _ in 0..4 {
        hasher.update(Uuid::new_v4().as_bytes());
    }
    hasher.update(std::process::id().to_le_bytes());
    let now_ns = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    hasher.update(now_ns.to_le_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

#[cfg(target_os = "windows")]
struct LocalFreeSd(*mut std::ffi::c_void);

#[cfg(target_os = "windows")]
impl Drop for LocalFreeSd {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = windows::Win32::Foundation::LocalFree(Some(
                    windows::Win32::Foundation::HLOCAL(self.0),
                ));
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub fn apply_admin_only_dacl(path: &Path) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW,
        SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{
        GetSecurityDescriptorDacl, GetSecurityDescriptorOwner, ACL, DACL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID,
    };

    if has_reparse_point_in_ancestry(path) {
        return Err(format!("拒绝修改含符号链接/重解析点的 ACL: {}", path.display()));
    }

    let sddl_w: Vec<u16> = ADMIN_ONLY_SDDL
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_w.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| format!("解析安全描述符失败: {}", e))?;
    }
    let _sd_guard = LocalFreeSd(sd.0);

    let mut dacl_present = windows::core::BOOL(0);
    let mut dacl_ptr: *mut ACL = std::ptr::null_mut();
    let mut dacl_defaulted = windows::core::BOOL(0);
    let mut owner_sid = PSID::default();
    let mut owner_defaulted = windows::core::BOOL(0);
    unsafe {
        GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl_ptr, &mut dacl_defaulted)
            .map_err(|e| format!("提取 DACL 失败: {}", e))?;
        GetSecurityDescriptorOwner(sd, &mut owner_sid, &mut owner_defaulted)
            .map_err(|e| format!("提取 Owner SID 失败: {}", e))?;
    }
    if !dacl_present.as_bool() || dacl_ptr.is_null() || owner_sid.0.is_null() {
        return Err("生成的管理员安全描述符无效".to_string());
    }

    let path_w: Vec<u16> = path
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let err = unsafe {
        SetNamedSecurityInfoW(
            PCWSTR(path_w.as_ptr()),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION
                | DACL_SECURITY_INFORMATION
                | PROTECTED_DACL_SECURITY_INFORMATION,
            Some(owner_sid),
            None,
            Some(dacl_ptr),
            None,
        )
    };
    if err.0 != 0 {
        return Err(format!("应用管理员专用 Owner/ACL 失败 (Win32 {}): {}", err.0, path.display()));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn apply_admin_only_dacl(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn is_node_reparse(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    match fs::symlink_metadata(path) {
        Ok(m) => (m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0,
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

#[cfg(not(target_os = "windows"))]
fn is_node_reparse(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(m) => m.file_type().is_symlink(),
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Checks every component and existing prefix of `path` for symlinks/junctions/reparse points
/// and rejects NTFS alternate data streams (`:` inside non-drive components).
pub fn has_reparse_point_in_ancestry(path: &Path) -> bool {
    let mut cur = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                cur.push(p.as_os_str());
            }
            Component::RootDir => {
                cur.push(comp.as_os_str());
            }
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.contains(':') || s.contains('\0') {
                    return true;
                }
                cur.push(seg);
                if is_node_reparse(&cur) {
                    return true;
                }
            }
            Component::CurDir => {}
            Component::ParentDir => {
                cur.push(comp.as_os_str());
                if is_node_reparse(&cur) {
                    return true;
                }
            }
        }
    }
    false
}

pub fn system32_exe_path(exe_name: &str) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::Com::CoTaskMemFree;
        use windows::Win32::UI::Shell::{FOLDERID_System, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
        unsafe {
            if let Ok(pwstr) = SHGetKnownFolderPath(&FOLDERID_System, KF_FLAG_DEFAULT, None) {
                let s = pwstr.to_string().ok();
                CoTaskMemFree(Some(pwstr.0.cast()));
                if let Some(dir) = s {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
                        return PathBuf::from(trimmed).join(exe_name);
                    }
                }
            }
        }
        PathBuf::from(r"C:\Windows\System32").join(exe_name)
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from(exe_name)
    }
}

pub fn reject_hardlinks(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let f = fs::File::open(path).map_err(|e| format!("检查文件硬链接失败: {}", e))?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe {
            GetFileInformationByHandle(HANDLE(f.as_raw_handle()), &mut info)
                .map_err(|e| format!("读取文件句柄信息失败: {}", e))?;
        }
        if info.nNumberOfLinks > 1 {
            return Err("拒绝使用包含多个 NTFS 硬链接的文件".to_string());
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Ok(())
    }
}

pub fn regenerate_token_file(path: &Path, admin_only: bool) -> Result<String, String> {
    if has_reparse_point_in_ancestry(path) {
        return Err("拒绝符号链接或重解析点令牌路径".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建令牌目录失败: {}", e))?;
        if has_reparse_point_in_ancestry(parent) {
            return Err("拒绝符号链接或重解析点令牌目录".to_string());
        }
        if admin_only {
            apply_admin_only_dacl(parent)?;
        }
    }
    if let Err(e) = fs::remove_file(path) {
        if e.kind() != ErrorKind::NotFound {
            return Err(format!("清理旧服务令牌失败: {}", e));
        }
    }
    let token = generate_hex_token();
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| format!("创建新服务令牌失败: {}", e))?;
    if let Err(e) = f.write_all(token.as_bytes()).and_then(|_| f.flush()) {
        drop(f);
        let _ = fs::remove_file(path);
        return Err(format!("写入新服务令牌失败: {}", e));
    }
    drop(f);
    if admin_only {
        apply_admin_only_dacl(path)?;
    }
    Ok(token)
}

pub fn load_or_create_token_file(path: &Path, admin_only: bool) -> Result<String, String> {
    if has_reparse_point_in_ancestry(path) {
        return Err("拒绝符号链接或重解析点令牌路径".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建令牌目录失败: {}", e))?;
        if has_reparse_point_in_ancestry(parent) {
            return Err("拒绝符号链接或重解析点令牌目录".to_string());
        }
        if admin_only {
            apply_admin_only_dacl(parent)?;
        }
    }

    // Attempt exclusive creation first to eliminate create-race TOCTOU.
    let token = generate_hex_token();
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut f) => {
            if let Err(e) = f.write_all(token.as_bytes()).and_then(|_| f.flush()) {
                drop(f);
                let _ = fs::remove_file(path);
                return Err(format!("写入服务令牌失败: {}", e));
            }
            drop(f);
            if admin_only {
                apply_admin_only_dacl(path)?;
            }
            Ok(token)
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            if has_reparse_point_in_ancestry(path) {
                return Err("拒绝读取符号链接令牌文件".to_string());
            }
            let meta = fs::symlink_metadata(path)
                .map_err(|err| format!("读取服务令牌元数据失败: {}", err))?;
            if !meta.file_type().is_file() {
                return Err("服务令牌路径不是常规文件".to_string());
            }
            reject_hardlinks(path)?;
            if admin_only {
                apply_admin_only_dacl(path)?;
            }
            load_token_file(path)
        }
        Err(e) => Err(format!("创建服务令牌失败: {}", e)),
    }
}

pub fn load_token_file(path: &Path) -> Result<String, String> {
    if has_reparse_point_in_ancestry(path) {
        return Err("拒绝读取符号链接或重解析点令牌文件".to_string());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| format!("读取服务令牌元数据失败: {}", e))?;
    if !meta.file_type().is_file() || meta.len() > 256 {
        return Err("服务令牌路径非法或文件过大".to_string());
    }
    reject_hardlinks(path)?;
    let raw = fs::read_to_string(path).map_err(|e| format!("读取服务令牌失败: {}", e))?;
    let trimmed = raw.trim().to_ascii_lowercase();
    if !is_valid_hex_token(&trimmed) {
        return Err("服务令牌格式非法".to_string());
    }
    Ok(trimmed)
}

pub fn is_valid_pipe_name(pipe_name: &str) -> bool {
    let trimmed = pipe_name.trim();
    if !trimmed.starts_with(r"\\.\pipe\") {
        return false;
    }
    let suffix = &trimmed[r"\\.\pipe\".len()..];
    !suffix.is_empty()
        && suffix.len() <= 128
        && !suffix.contains('\\')
        && !suffix.contains('/')
        && !suffix.chars().any(|c| c.is_control() || c == '\0')
}

fn has_bad_path_chars(raw: &str) -> bool {
    let t = raw.trim();
    t.is_empty() || t.chars().any(|c| c.is_control() || c == '\0')
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn path_eq_platform(a: &Path, b: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(target_os = "windows"))]
    {
        a == b
    }
}

fn path_starts_with_platform(path: &Path, base: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        let p = path.to_string_lossy().to_ascii_lowercase();
        let b = base.to_string_lossy().to_ascii_lowercase();
        let b_norm = b.trim_end_matches(['\\', '/']);
        p == b_norm || p.starts_with(&format!("{}\\", b_norm)) || p.starts_with(&format!("{}/", b_norm))
    }
    #[cfg(not(target_os = "windows"))]
    {
        path.starts_with(base)
    }
}

/// Strictly allows launching ONLY `<allowed_data_dir>/bin/mihomo.exe` with config and workdir
/// strictly contained inside `<allowed_data_dir>/work`, rejecting symlinks/reparse points in any
/// ancestor component, NTFS ADS, and traversal.
pub fn validate_mihomo_launch_paths(
    allowed_data_dir: &Path,
    bin_path: &str,
    config_path: &str,
    work_dir: &str,
) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    if has_bad_path_chars(bin_path) || has_bad_path_chars(config_path) || has_bad_path_chars(work_dir)
    {
        return Err("路径包含非法字符或为空".to_string());
    }
    let bin = Path::new(bin_path.trim());
    let cfg = Path::new(config_path.trim());
    let work = Path::new(work_dir.trim());
    if !allowed_data_dir.is_absolute() || !bin.is_absolute() || !cfg.is_absolute() || !work.is_absolute()
    {
        return Err("必须使用绝对路径".to_string());
    }
    if has_reparse_point_in_ancestry(allowed_data_dir)
        || has_reparse_point_in_ancestry(bin)
        || has_reparse_point_in_ancestry(cfg)
        || has_reparse_point_in_ancestry(work)
    {
        return Err("拒绝包含符号链接、重解析点或 ADS 的路径".to_string());
    }

    let base_canon = fs::canonicalize(allowed_data_dir)
        .map_err(|_| "服务数据目录不可访问".to_string())?;
    let expected_bin = base_canon.join("bin").join("mihomo.exe");
    let expected_work = base_canon.join("work");
    let bin_canon = fs::canonicalize(bin).map_err(|_| "内核路径不存在或不可访问".to_string())?;
    let cfg_canon = fs::canonicalize(cfg).map_err(|_| "配置文件不存在或不可访问".to_string())?;
    let work_canon = fs::canonicalize(work).map_err(|_| "工作目录不存在或不可访问".to_string())?;

    if !expected_bin.is_file() || !path_eq_platform(&bin_canon, &expected_bin) {
        return Err("拒绝启动非白名单可执行文件（仅允许 <data_dir>/bin/mihomo.exe）".to_string());
    }
    if !work_canon.is_dir() || !path_starts_with_platform(&work_canon, &expected_work) {
        return Err("工作目录必须位于 <data_dir>/work 之内".to_string());
    }
    if !cfg_canon.is_file() || !path_starts_with_platform(&cfg_canon, &work_canon) {
        return Err("配置文件必须位于工作目录之内".to_string());
    }
    reject_hardlinks(&bin_canon)?;
    reject_hardlinks(&cfg_canon)?;
    Ok((bin_canon, cfg_canon, work_canon))
}

pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Vec<u8>, String> {
    let mut len_buf = [0u8; 4];
    tokio::time::timeout(IPC_IO_TIMEOUT, reader.read_exact(&mut len_buf))
        .await
        .map_err(|_| "IPC 读取超时".to_string())?
        .map_err(|e| format!("IPC 读取长度失败: {}", e))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_IPC_FRAME_BYTES {
        return Err(format!("IPC 帧长度非法: {} bytes", len));
    }
    let mut payload = vec![0u8; len];
    tokio::time::timeout(IPC_IO_TIMEOUT, reader.read_exact(&mut payload))
        .await
        .map_err(|_| "IPC 读取载荷超时".to_string())?
        .map_err(|e| format!("IPC 读取载荷失败: {}", e))?;
    Ok(payload)
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, payload: &[u8]) -> Result<(), String> {
    if payload.is_empty() || payload.len() > MAX_IPC_FRAME_BYTES {
        return Err("IPC 响应帧长度越界".to_string());
    }
    let len_buf = (payload.len() as u32).to_be_bytes();
    tokio::time::timeout(IPC_IO_TIMEOUT, async {
        writer.write_all(&len_buf).await?;
        writer.write_all(payload).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| "IPC 写入超时".to_string())?
    .map_err(|e| format!("IPC 写入失败: {}", e))
}

struct ManagedChildState {
    child: Option<Child>,
}

fn kill_and_wait_bounded(mut ch: Child, timeout: Duration) {
    let _ = ch.kill();
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match ch.try_wait() {
            Ok(Some(_)) | Err(_) => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Ok(None) => break,
        }
    }
}

impl ManagedChildState {
    fn poll_alive(&mut self) -> Option<u32> {
        if let Some(ref mut ch) = self.child {
            match ch.try_wait() {
                Ok(None) => Some(ch.id()),
                _ => {
                    self.child = None;
                    None
                }
            }
        } else {
            None
        }
    }

    fn take(&mut self) -> Option<Child> {
        self.child.take()
    }

    fn stop(&mut self) {
        if let Some(ch) = self.child.take() {
            kill_and_wait_bounded(ch, Duration::from_secs(5));
        }
    }
}

impl Drop for ManagedChildState {
    fn drop(&mut self) {
        self.stop();
    }
}

fn netsh_exe_path() -> PathBuf {
    system32_exe_path("netsh.exe")
}

fn run_netsh_argv(args: &[&str]) -> Result<(), String> {
    let mut cmd = Command::new(netsh_exe_path());
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("调用 netsh 失败: {}", e))?;
    if out.status.success() {
        Ok(())
    } else {
        let stdout = crate::toolbox::decode_console_bytes(&out.stdout);
        let stderr = crate::toolbox::decode_console_bytes(&out.stderr);
        let detail = format!("{} {}", stdout.trim(), stderr.trim());
        Err(format!("netsh 退出码 {:?}: {}", out.status.code(), detail.trim()))
    }
}

fn is_netsh_rule_absent_error(err: &str) -> bool {
    let low = err.to_ascii_lowercase();
    low.contains("no rules match") || err.contains("没有与指定标准匹配的规则")
}

fn run_firewall_rule(port: Option<u16>) -> Result<(), String> {
    // Validate port BEFORE taking any destructive action on existing rules.
    if let Some(p) = port {
        if !(1024..=65534).contains(&p) {
            return Err("防火墙规则端口必须位于 1024–65534".to_string());
        }
    }
    let _guard = FIREWALL_LOCK
        .lock()
        .map_err(|_| "防火墙锁不可用".to_string())?;
    let name_arg = format!("name={}", FIREWALL_RULE_NAME);
    let del_res = run_netsh_argv(&["advfirewall", "firewall", "delete", "rule", &name_arg]);
    let Some(p) = port else {
        return match del_res {
            Ok(()) => Ok(()),
            Err(e) if is_netsh_rule_absent_error(&e) => Ok(()),
            Err(e) => Err(e),
        };
    };
    let localport_arg = format!("localport={}", p);
    for proto in ["protocol=TCP", "protocol=UDP"] {
        for remote in [
            "remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255",
            "remoteip=::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        ] {
            if let Err(err) = run_netsh_argv(&[
                "advfirewall",
                "firewall",
                "add",
                "rule",
                &name_arg,
                "dir=in",
                "action=block",
                proto,
                &localport_arg,
                remote,
            ]) {
                // Roll back partial rule set on error.
                let _ = run_netsh_argv(&["advfirewall", "firewall", "delete", "rule", &name_arg]);
                return Err(err);
            }
        }
    }
    Ok(())
}

fn handle_envelope(
    env: ServiceEnvelope,
    expected_token: &str,
    allowed_data_dir: &Path,
    child_state: &Arc<Mutex<ManagedChildState>>,
) -> ServiceResponse {
    let provided = env.token.trim().to_ascii_lowercase();
    if !is_valid_hex_token(&provided)
        || !constant_time_eq(provided.as_bytes(), expected_token.as_bytes())
    {
        return ServiceResponse::err_unauth("unauthorized");
    }
    match env.request {
        ServiceRequest::Ping => {
            let pid = child_state
                .lock()
                .ok()
                .and_then(|mut g| g.poll_alive());
            ServiceResponse::ok_msg("pong", pid)
        }
        ServiceRequest::GetStatus => {
            let pid = child_state
                .lock()
                .ok()
                .and_then(|mut g| g.poll_alive());
            ServiceResponse::ok_msg("status", pid)
        }
        ServiceRequest::StartMihomo {
            bin_path,
            config_path,
            work_dir,
        } => {
            let (bin, cfg, work) =
                match validate_mihomo_launch_paths(allowed_data_dir, &bin_path, &config_path, &work_dir)
                {
                    Ok(v) => v,
                    Err(e) => return ServiceResponse::err(e),
                };
            let is_scm_dir = path_eq_platform(
                &strip_verbatim_prefix(allowed_data_dir),
                &strip_verbatim_prefix(&service_program_data_dir()),
            );
            if is_scm_dir {
                if let Err(e) = apply_admin_only_dacl(&bin) {
                    return ServiceResponse::err(e);
                }
            }
            let _lifecycle = match MIHOMO_LIFECYCLE_LOCK.lock() {
                Ok(g) => g,
                Err(_) => return ServiceResponse::err("服务生命周期锁不可用"),
            };
            let prev_child = match child_state.lock() {
                Ok(mut g) => g.take(),
                Err(_) => return ServiceResponse::err("服务状态锁不可用"),
            };
            if let Some(ch) = prev_child {
                kill_and_wait_bounded(ch, Duration::from_secs(5));
            }
            let bin_clean = strip_verbatim_prefix(&bin);
            let cfg_clean = strip_verbatim_prefix(&cfg);
            let work_clean = strip_verbatim_prefix(&work);
            let mut cmd = Command::new(&bin_clean);
            cmd.current_dir(&work_clean)
                .arg("-d")
                .arg(&work_clean)
                .arg("-f")
                .arg(&cfg_clean)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            match cmd.spawn() {
                Ok(ch) => {
                    let pid = ch.id();
                    crate::startup::assign_child_to_kill_on_close_job(&ch);
                    if let Ok(mut guard) = child_state.lock() {
                        guard.child = Some(ch);
                        ServiceResponse::ok_msg("mihomo started", Some(pid))
                    } else {
                        kill_and_wait_bounded(ch, Duration::from_secs(5));
                        ServiceResponse::err("服务状态锁不可用")
                    }
                }
                Err(e) => ServiceResponse::err(format!("启动托管内核失败: {}", e)),
            }
        }
        ServiceRequest::StopMihomo => {
            let _lifecycle = match MIHOMO_LIFECYCLE_LOCK.lock() {
                Ok(g) => g,
                Err(_) => return ServiceResponse::err("服务生命周期锁不可用"),
            };
            let prev = child_state.lock().ok().and_then(|mut g| g.take());
            if let Some(ch) = prev {
                kill_and_wait_bounded(ch, Duration::from_secs(5));
            }
            ServiceResponse::ok_msg("mihomo stopped", None)
        }
        ServiceRequest::ApplyFirewallRule { port } => match run_firewall_rule(Some(port)) {
            Ok(()) => ServiceResponse::ok_msg("firewall applied", None),
            Err(e) => ServiceResponse::err(e),
        },
        ServiceRequest::RemoveFirewallRule => match run_firewall_rule(None) {
            Ok(()) => ServiceResponse::ok_msg("firewall removed", None),
            Err(e) => ServiceResponse::err(e),
        },
    }
}

#[cfg(target_os = "windows")]
pub async fn send_pipe_request_with_expected_pid(
    pipe_name: &str,
    token: &str,
    request: ServiceRequest,
    expected_pid: Option<u32>,
) -> Result<ServiceResponse, String> {
    use std::os::windows::io::AsRawHandle;
    use tokio::net::windows::named_pipe::ClientOptions;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Pipes::GetNamedPipeServerProcessId;

    const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
    const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;

    if !is_valid_pipe_name(pipe_name) {
        return Err("管道名称非法".to_string());
    }
    // Retry briefly on ERROR_PIPE_BUSY (231) while the server rotates to its next instance.
    let mut client = {
        let mut last_err = None;
        let mut opened = None;
        for attempt in 0..10 {
            match ClientOptions::new()
                .security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION)
                .open(pipe_name)
            {
                Ok(c) => {
                    opened = Some(c);
                    break;
                }
                Err(e) if e.raw_os_error() == Some(231) && attempt < 9 => {
                    last_err = Some(e);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
            }
        }
        opened.ok_or_else(|| {
            format!(
                "连接服务管道失败: {}",
                last_err
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "unknown error".to_string())
            )
        })?
    };

    // Verify server PID BEFORE transmitting the plaintext auth token.
    if let Some(exp_pid) = expected_pid {
        let mut server_pid = 0u32;
        let handle = HANDLE(client.as_raw_handle());
        unsafe {
            GetNamedPipeServerProcessId(handle, &mut server_pid)
                .map_err(|e| format!("校验服务管道身份失败: {}", e))?;
        }
        if server_pid != exp_pid {
            return Err(format!(
                "服务管道进程身份不匹配（期望 PID {}，实际 {}），已中止发送令牌",
                exp_pid, server_pid
            ));
        }
    }

    let env = ServiceEnvelope {
        token: token.to_string(),
        request,
    };
    let req_bytes =
        serde_json::to_vec(&env).map_err(|e| format!("序列化 IPC 请求失败: {}", e))?;
    write_frame(&mut client, &req_bytes).await?;
    let resp_bytes = read_frame(&mut client).await?;
    serde_json::from_slice::<ServiceResponse>(&resp_bytes)
        .map_err(|e| format!("解析 IPC 响应失败: {}", e))
}

#[cfg(target_os = "windows")]
pub async fn send_pipe_request(
    pipe_name: &str,
    token: &str,
    request: ServiceRequest,
) -> Result<ServiceResponse, String> {
    send_pipe_request_with_expected_pid(pipe_name, token, request, None).await
}

#[cfg(not(target_os = "windows"))]
pub async fn send_pipe_request_with_expected_pid(
    _pipe_name: &str,
    _token: &str,
    _request: ServiceRequest,
    _expected_pid: Option<u32>,
) -> Result<ServiceResponse, String> {
    Err("Named Pipe IPC 仅支持 Windows".to_string())
}

#[cfg(not(target_os = "windows"))]
pub async fn send_pipe_request(
    _pipe_name: &str,
    _token: &str,
    _request: ServiceRequest,
) -> Result<ServiceResponse, String> {
    Err("Named Pipe IPC 仅支持 Windows".to_string())
}

#[cfg(target_os = "windows")]
fn create_pipe_instance_with_sddl(
    pipe_name: &str,
    first_instance: bool,
    sddl_dacl: &str,
) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows::core::PCWSTR;
    use windows::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};

    let sddl_w: Vec<u16> = sddl_dacl.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_w.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| format!("解析管道 SDDL 失败: {}", e))?;
    }
    let _sd_guard = LocalFreeSd(sd.0);

    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: windows::core::BOOL(0),
    };
    let res = unsafe {
        ServerOptions::new()
            .first_pipe_instance(first_instance)
            .reject_remote_clients(true)
            // +1 reserves a listening slot alongside MAX_PIPE_INSTANCES active workers.
            .max_instances(MAX_PIPE_INSTANCES + 1)
            .create_with_security_attributes_raw(pipe_name, (&mut sa as *mut SECURITY_ATTRIBUTES).cast())
    };
    res.map_err(|e| format!("创建 Named Pipe 实例失败: {}", e))
}

#[cfg(target_os = "windows")]
pub async fn run_named_pipe_server(
    pipe_name: String,
    expected_token: String,
    allowed_data_dir: PathBuf,
    sddl_dacl: &str,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), String> {
    if !is_valid_pipe_name(&pipe_name) {
        return Err("管道名称非法".to_string());
    }
    let norm_token = expected_token.trim().to_ascii_lowercase();
    if !is_valid_hex_token(&norm_token) {
        return Err("服务令牌非法（须为 64 位十六进制）".to_string());
    }
    let sem = Arc::new(Semaphore::new(MAX_PIPE_INSTANCES));
    let child_state = Arc::new(Mutex::new(ManagedChildState { child: None }));

    let mut server = create_pipe_instance_with_sddl(&pipe_name, true, sddl_dacl)?;

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            conn_res = server.connect() => {
                match conn_res {
                    Ok(()) => {
                        let connected = server;
                        let mut recreated = None;
                        for _ in 0..5 {
                            match create_pipe_instance_with_sddl(&pipe_name, false, sddl_dacl) {
                                Ok(next) => {
                                    recreated = Some(next);
                                    break;
                                }
                                Err(_) => {
                                    tokio::time::sleep(Duration::from_millis(50)).await;
                                }
                            }
                        }
                        let Some(next_server) = recreated else {
                            drop(connected);
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            match create_pipe_instance_with_sddl(&pipe_name, false, sddl_dacl) {
                                Ok(next) => {
                                    server = next;
                                    continue;
                                }
                                Err(e) => {
                                    if let Ok(mut guard) = child_state.lock() {
                                        guard.stop();
                                    }
                                    return Err(e);
                                }
                            }
                        };
                        server = next_server;
                        let Ok(permit) = sem.clone().try_acquire_owned() else {
                            drop(connected);
                            continue;
                        };
                        let tok = norm_token.clone();
                        let dir = allowed_data_dir.clone();
                        let ch_st = Arc::clone(&child_state);
                        tokio::spawn(async move {
                            let _permit = permit;
                            let mut stream = connected;
                            let resp = match read_frame(&mut stream).await {
                                Ok(raw) => match serde_json::from_slice::<ServiceEnvelope>(&raw) {
                                    Ok(env) => tokio::task::spawn_blocking(move || {
                                        handle_envelope(env, &tok, &dir, &ch_st)
                                    })
                                    .await
                                    .unwrap_or_else(|_| ServiceResponse::err("内部处理异常")),
                                    Err(_) => ServiceResponse::err_unauth("无效 JSON-RPC 请求"),
                                },
                                Err(_) => ServiceResponse::err_unauth("IPC 帧无效或超时"),
                            };
                            if let Ok(bytes) = serde_json::to_vec(&resp) {
                                let _ = write_frame(&mut stream, &bytes).await;
                            }
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                }
            }
        }
    }

    let _lifecycle = MIHOMO_LIFECYCLE_LOCK.lock();
    if let Ok(mut guard) = child_state.lock() {
        guard.stop();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_and_token_validation_work() {
        let tok = generate_hex_token();
        assert!(is_valid_hex_token(&tok));
        assert!(constant_time_eq(tok.as_bytes(), tok.as_bytes()));
        assert!(!constant_time_eq(b"abcd", b"abce"));
        assert!(!constant_time_eq(b"abcd", b"abc"));
        assert!(!is_valid_hex_token("short"));
        assert!(is_valid_pipe_name(DEFAULT_PIPE_NAME));
        assert!(!is_valid_pipe_name(r"\\.\pipe\bad\slash"));
        assert!(!is_valid_pipe_name("plain-name"));
        assert!(service_program_data_dir().is_absolute());
    }

    #[test]
    fn launch_path_allowlist_blocks_arbitrary_binaries_ads_and_outside_configs() {
        let tmp = std::env::temp_dir().join(format!("prismline-svc-test-{}", Uuid::new_v4().simple()));
        let bin_dir = tmp.join("bin");
        let work_dir = tmp.join("work");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&work_dir).unwrap();
        let mihomo = bin_dir.join("mihomo.exe");
        let cfg = work_dir.join("runtime-config.yaml");
        fs::write(&mihomo, b"stub").unwrap();
        fs::write(&cfg, b"port: 17890\n").unwrap();

        assert!(validate_mihomo_launch_paths(
            &tmp,
            &mihomo.to_string_lossy(),
            &cfg.to_string_lossy(),
            &work_dir.to_string_lossy()
        )
        .is_ok());

        // Arbitrary executable must be rejected
        assert!(validate_mihomo_launch_paths(
            &tmp,
            r"C:\Windows\System32\cmd.exe",
            &cfg.to_string_lossy(),
            &work_dir.to_string_lossy()
        )
        .is_err());

        // ADS suffix must be rejected
        assert!(has_reparse_point_in_ancestry(Path::new(r"C:\tmp\mihomo.exe:stream")));

        // Config outside work_dir must be rejected
        let outside_cfg = tmp.join("evil.yaml");
        fs::write(&outside_cfg, b"port: 1\n").unwrap();
        assert!(validate_mihomo_launch_paths(
            &tmp,
            &mihomo.to_string_lossy(),
            &outside_cfg.to_string_lossy(),
            &work_dir.to_string_lossy()
        )
        .is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn unauthorized_response_omits_service_pid_and_bad_firewall_port_fails_early() {
        let child_state = Arc::new(Mutex::new(ManagedChildState { child: None }));
        let tok = generate_hex_token();
        let bad = handle_envelope(
            ServiceEnvelope {
                token: "0".repeat(64),
                request: ServiceRequest::Ping,
            },
            &tok,
            Path::new(r"C:\ProgramData\PrismlineService"),
            &child_state,
        );
        assert!(!bad.ok);
        assert_eq!(bad.pid, None);

        let fw_err = run_firewall_rule(Some(80));
        assert!(fw_err.is_err());
    }

    #[tokio::test]
    async fn framing_rejects_oversize_and_empty_frames() {
        let mut bad_empty = std::io::Cursor::new(0u32.to_be_bytes().to_vec());
        assert!(read_frame(&mut bad_empty).await.is_err());

        let mut bad_big = std::io::Cursor::new(((MAX_IPC_FRAME_BYTES as u32) + 1).to_be_bytes().to_vec());
        assert!(read_frame(&mut bad_big).await.is_err());

        let mut buf = Vec::new();
        write_frame(&mut buf, b"{\"ok\":true}").await.unwrap();
        let mut reader = std::io::Cursor::new(buf);
        let decoded = read_frame(&mut reader).await.unwrap();
        assert_eq!(decoded, b"{\"ok\":true}");
    }
}
