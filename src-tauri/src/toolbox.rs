use chrono::Utc;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::models::{
    AppSettings, AuditCheckItem, ConnectivityTargetResult, ExitIpInfo, PortOwnerInfo,
    RepairSnapshotMeta, SixLayerAuditReport,
};
use crate::storage::{load_snapshots, save_snapshots};

const ENV_AUDIT_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "SSL_CERT_FILE",
];

#[derive(Debug, Clone)]
pub struct InternetSettingsRaw {
    pub proxy_enable: u32,
    pub proxy_server: Option<String>,
    pub auto_config_url: Option<String>,
    pub proxy_override: Option<String>,
}

/// Decodes Windows console output bytes (`ipconfig`, `netsh`, etc.):
/// accepts valid UTF-8 directly, otherwise converts via Win32 `MultiByteToWideChar`
/// (`CP_OEMCP` -> GBK 936 -> `CP_ACP`) so Chinese Windows output never turns into `\u{FFFD}`.
pub fn decode_console_bytes(bytes: &[u8]) -> String {
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_string();
    }

    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Globalization::{CP_ACP, CP_OEMCP};
        for cp in [CP_OEMCP, 936, CP_ACP] {
            if let Some(decoded) = decode_with_codepage(bytes, cp) {
                return decoded;
            }
        }
    }

    String::from_utf8_lossy(bytes).to_string()
}

#[cfg(target_os = "windows")]
pub fn decode_with_codepage(bytes: &[u8], codepage: u32) -> Option<String> {
    use windows::Win32::Globalization::{MultiByteToWideChar, MULTI_BYTE_TO_WIDE_CHAR_FLAGS};
    if bytes.is_empty() {
        return Some(String::new());
    }
    let flags = MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0);
    let len = unsafe { MultiByteToWideChar(codepage, flags, bytes, None) };
    if len <= 0 {
        return None;
    }
    let mut wide = vec![0u16; len as usize];
    let written = unsafe { MultiByteToWideChar(codepage, flags, bytes, Some(&mut wide)) };
    if written <= 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&wide[..written as usize]))
}

#[cfg(target_os = "windows")]
pub fn notify_wininet_settings_changed() {
    use windows::Win32::Networking::WinInet::{
        InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
    };
    unsafe {
        let _ = InternetSetOptionW(None, INTERNET_OPTION_SETTINGS_CHANGED, None, 0);
        let _ = InternetSetOptionW(None, INTERNET_OPTION_REFRESH, None, 0);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn notify_wininet_settings_changed() {}

pub fn read_windows_internet_settings() -> InternetSettingsRaw {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(key) =
            hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        {
            return read_internet_settings_from_key(&key);
        }
    }
    InternetSettingsRaw {
        proxy_enable: 0,
        proxy_server: None,
        auto_config_url: None,
        proxy_override: None,
    }
}

#[cfg(target_os = "windows")]
fn read_internet_settings_from_key(key: &winreg::RegKey) -> InternetSettingsRaw {
    let proxy_enable: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    let proxy_server: Option<String> = key
        .get_value::<String, _>("ProxyServer")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let auto_config_url: Option<String> = key
        .get_value::<String, _>("AutoConfigURL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let proxy_override: Option<String> = key
        .get_value::<String, _>("ProxyOverride")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    InternetSettingsRaw {
        proxy_enable,
        proxy_server,
        auto_config_url,
        proxy_override,
    }
}

#[cfg(target_os = "windows")]
fn delete_reg_value_if_exists(
    key: &winreg::RegKey,
    value_name: &str,
    scope_label: &str,
) -> Result<(), String> {
    match key.delete_value(value_name) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!(
            "删除 {} 注册表项 {} 失败: {}",
            scope_label, value_name, e
        )),
    }
}

#[cfg(target_os = "windows")]
pub fn apply_internet_settings_snapshot_to_key(
    key: &winreg::RegKey,
    snap: &RepairSnapshotMeta,
) -> Result<(), String> {
    if let Some(en) = snap.proxy_enable {
        key.set_value("ProxyEnable", &en)
            .map_err(|e| format!("回滚 ProxyEnable 失败: {}", e))?;
    }
    match snap.proxy_server.as_deref() {
        Some(srv) => key
            .set_value("ProxyServer", &srv)
            .map_err(|e| format!("回滚 ProxyServer 失败: {}", e))?,
        None => delete_reg_value_if_exists(key, "ProxyServer", "Internet Settings")?,
    }
    match snap.auto_config_url.as_deref() {
        Some(pac) => key
            .set_value("AutoConfigURL", &pac)
            .map_err(|e| format!("回滚 AutoConfigURL 失败: {}", e))?,
        None => delete_reg_value_if_exists(key, "AutoConfigURL", "Internet Settings")?,
    }
    match snap.proxy_override.as_deref() {
        Some(ovr) => key
            .set_value("ProxyOverride", &ovr)
            .map_err(|e| format!("回滚 ProxyOverride 失败: {}", e))?,
        None => delete_reg_value_if_exists(key, "ProxyOverride", "Internet Settings")?,
    }
    Ok(())
}

pub fn probe_tcp_port(port: u16) -> bool {
    let addr: SocketAddr = format!("127.0.0.1:{}", port).parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_millis(160)).is_ok()
}

pub fn scan_local_proxy_ports(extra_ports: &[u16]) -> Vec<u16> {
    let mut candidates = vec![7890, 7891, 7897, 1080, 10808, 10809, 17890, 17897, 20170];
    candidates.extend_from_slice(extra_ports);
    candidates.sort_unstable();
    candidates.dedup();
    candidates
        .into_iter()
        .filter(|p| probe_tcp_port(*p))
        .collect()
}

/// Decodes variable-length IPHelper `MIB_TCP*TABLE_OWNER_PID` buffers using a 4-byte-aligned
/// `u32` backing slice and `read_unaligned` so 0-entry tables (4 bytes) or truncated buffers never cause UB.
#[cfg(target_os = "windows")]
pub(crate) fn parse_tcp_listener_rows<Row: Copy>(
    words: &[u32],
    reported_bytes: usize,
    rows_offset: usize,
    mut on_row: impl FnMut(Row),
) {
    let byte_cap = reported_bytes.min(words.len().saturating_mul(std::mem::size_of::<u32>()));
    if byte_cap < std::mem::size_of::<u32>() {
        return;
    }
    let count = words[0] as usize;
    let row_size = std::mem::size_of::<Row>();
    if count == 0 || row_size == 0 || byte_cap < rows_offset {
        return;
    }
    let max_fit_rows = (byte_cap - rows_offset) / row_size;
    let safe_count = count.min(max_fit_rows);
    let base_ptr = words.as_ptr() as *const u8;
    for i in 0..safe_count {
        let offset = rows_offset + i * row_size;
        let row = unsafe { std::ptr::read_unaligned(base_ptr.add(offset) as *const Row) };
        on_row(row);
    }
}

#[cfg(target_os = "windows")]
fn query_tcp_listeners_for_family<Row: Copy>(
    address_family: u32,
    rows_offset: usize,
    ports_filter: &HashSet<u16>,
    result: &mut HashMap<u16, u32>,
    mut extract: impl FnMut(Row) -> Option<(u16, u32)>,
) {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER,
    };
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

    let mut size: u32 = 0;
    let first = unsafe {
        GetExtendedTcpTable(
            None,
            &mut size,
            false,
            address_family,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if first != ERROR_INSUFFICIENT_BUFFER || size == 0 {
        return;
    }

    let word_len = (size as usize)
        .div_ceil(std::mem::size_of::<u32>())
        .max(1);
    let mut words = vec![0u32; word_len];
    let mut actual_size = u32::try_from(words.len() * std::mem::size_of::<u32>()).unwrap_or(size);
    let rc = unsafe {
        GetExtendedTcpTable(
            Some(words.as_mut_ptr() as *mut _),
            &mut actual_size,
            false,
            address_family,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if rc == 0 {
        parse_tcp_listener_rows::<Row>(&words, actual_size as usize, rows_offset, |row| {
            if let Some((port, pid)) = extract(row) {
                if ports_filter.contains(&port) {
                    result.entry(port).or_insert(pid);
                }
            }
        });
    }
}

#[cfg(target_os = "windows")]
fn collect_listening_tcp_pids(ports_filter: &HashSet<u16>) -> HashMap<u16, u32> {
    use windows::Win32::NetworkManagement::IpHelper::{
        MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE_LISTEN,
    };

    let mut result = HashMap::new();
    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;
    let listen_state = MIB_TCP_STATE_LISTEN.0 as u32;

    query_tcp_listeners_for_family::<MIB_TCPROW_OWNER_PID>(
        AF_INET,
        std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table),
        ports_filter,
        &mut result,
        |row| {
            (row.dwState == listen_state)
                .then_some((u16::from_be(row.dwLocalPort as u16), row.dwOwningPid))
        },
    );

    query_tcp_listeners_for_family::<MIB_TCP6ROW_OWNER_PID>(
        AF_INET6,
        std::mem::offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
        ports_filter,
        &mut result,
        |row| {
            (row.dwState == listen_state)
                .then_some((u16::from_be(row.dwLocalPort as u16), row.dwOwningPid))
        },
    );

    result
}

pub fn resolve_port_bindings(active_ports: &[u16]) -> Vec<PortOwnerInfo> {
    if active_ports.is_empty() {
        return Vec::new();
    }
    #[cfg(target_os = "windows")]
    {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System};
        let filter: HashSet<u16> = active_ports.iter().copied().collect();
        let pid_by_port = collect_listening_tcp_pids(&filter);
        if pid_by_port.is_empty() {
            return Vec::new();
        }
        let pids: Vec<Pid> = pid_by_port.values().map(|&p| Pid::from_u32(p)).collect();
        let mut sys = System::new_with_specifics(RefreshKind::new());
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&pids),
            false,
            ProcessRefreshKind::new(),
        );
        let mut out: Vec<PortOwnerInfo> = active_ports
            .iter()
            .filter_map(|&port| {
                let pid = pid_by_port.get(&port).copied()?;
                let name = sys
                    .process(Pid::from_u32(pid))
                    .map(|p| p.name().to_string_lossy().to_string())
                    .unwrap_or_else(|| "unknown".to_string());
                Some(PortOwnerInfo {
                    port,
                    pid,
                    process_name: name,
                })
            })
            .collect();
        out.sort_by_key(|x| x.port);
        return out;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Vec::new()
    }
}

pub fn extract_port_from_proxy_url(raw: &str) -> Option<u16> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = url::Url::parse(trimmed) {
        if let Some(p) = parsed.port_or_known_default() {
            return Some(p);
        }
    }
    let after_colon = trimmed.rsplit(':').next()?;
    let digits: String = after_colon
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse::<u16>().ok()
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim().trim_matches(['[', ']']).to_ascii_lowercase();
    lower == "127.0.0.1" || lower == "localhost" || lower == "::1"
}

/// Parses a Windows `Internet Settings\ProxyServer` string and returns `(host, port)`
/// ONLY for a loopback HTTP proxy endpoint (`http=...` takes priority over other schemes;
/// `socks=...` entries are never misclassified as HTTP proxies).
pub fn parse_windows_proxy_server_loopback_http(raw: &str) -> Option<(String, u16)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains('=') {
        trimmed
            .split(';')
            .map(str::trim)
            .find_map(|entry| {
                let (scheme, val) = entry.split_once('=')?;
                if scheme.trim().eq_ignore_ascii_case("http") {
                    Some(val.trim())
                } else {
                    None
                }
            })?
    } else {
        trimmed
    };
    let with_scheme = if candidate.contains("://") {
        candidate.to_string()
    } else {
        format!("http://{}", candidate)
    };
    let parsed = url::Url::parse(&with_scheme).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    if !is_loopback_host(host) {
        return None;
    }
    let port = parsed.port_or_known_default()?;
    Some((host.trim_matches(['[', ']']).to_string(), port))
}

/// Checks whether `AutoConfigURL` points to an unreachable local PAC port or missing local file.
pub fn check_pac_orphan_with_probe<F>(
    auto_config_url: Option<&str>,
    active_ports: &[u16],
    port_probe: F,
) -> Option<String>
where
    F: Fn(u16) -> bool,
{
    let raw = auto_config_url?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(parsed) = url::Url::parse(raw) {
        let scheme = parsed.scheme().to_ascii_lowercase();
        if scheme == "http" || scheme == "https" {
            if let Some(host) = parsed.host_str() {
                if is_loopback_host(host) {
                    if let Some(port) = parsed.port_or_known_default() {
                        if !active_ports.contains(&port) && !port_probe(port) {
                            return Some(format!(
                                "PAC 自动配置地址 {} 指向未监听本地端口 {}（PAC 孤儿，可能导致浏览器请求阻塞）",
                                raw, port
                            ));
                        }
                    }
                }
            }
            return None;
        }
        if scheme == "file" {
            let missing = parsed
                .to_file_path()
                .map(|p| !p.is_file())
                .unwrap_or(true);
            if missing {
                return Some(format!("PAC 本地脚本文件不存在: {}", raw));
            }
            return None;
        }
    }

    let p = Path::new(raw);
    if !p.is_file() {
        return Some(format!("PAC 路径无效或文件不存在: {}", raw));
    }
    None
}

pub fn check_pac_orphan(auto_config_url: Option<&str>, active_ports: &[u16]) -> Option<String> {
    check_pac_orphan_with_probe(auto_config_url, active_ports, probe_tcp_port)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevProxyIssue {
    pub source: &'static str, // "env" | "reg_env" | "git" | "winhttp"
    pub key: String,
    pub value: String,
    pub reason: String,
}

fn check_proxy_value_issue(key: &str, val: &str, active_ports: &[u16]) -> Option<String> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return None;
    }
    if key.eq_ignore_ascii_case("SSL_CERT_FILE") || key.eq_ignore_ascii_case("http.sslCAInfo") {
        if !Path::new(trimmed).exists() {
            return Some(format!("指向不存在的证书路径: {}", trimmed));
        }
        return None;
    }
    if let Some(port) = extract_port_from_proxy_url(trimmed) {
        if !active_ports.contains(&port) && !probe_tcp_port(port) {
            return Some(format!("指向未监听端口 {}: {}", port, trimmed));
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn read_hkcu_environment_values() -> HashMap<String, String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let mut map = HashMap::new();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(env_key) = hkcu.open_subkey("Environment") {
        for name in ENV_AUDIT_KEYS {
            if let Ok(val) = env_key.get_value::<String, _>(name) {
                if !val.trim().is_empty() {
                    map.insert((*name).to_string(), val);
                }
            }
        }
    }
    map
}

#[cfg(not(target_os = "windows"))]
fn read_hkcu_environment_values() -> HashMap<String, String> {
    HashMap::new()
}

pub(crate) fn format_command_failure(
    program: &str,
    args: &[&str],
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> String {
    let err_detail = stderr.trim();
    let out_detail = stdout.trim();
    let body = if !err_detail.is_empty() {
        err_detail.to_string()
    } else if !out_detail.is_empty() {
        out_detail.to_string()
    } else {
        format!("退出码 {}", exit_code.map_or("未知".to_string(), |c| c.to_string()))
    };

    let cmd_str = format!("{} {}", program, args.join(" "));
    if program.eq_ignore_ascii_case("netsh") && args.first() == Some(&"winhttp") {
        format!(
            "命令 {} 执行失败: {}（WinHTTP 为系统级代理配置，请以管理员身份运行 Prismline 后重试）",
            cmd_str, body
        )
    } else {
        format!("命令 {} 执行失败: {}", cmd_str, body)
    }
}

fn run_hidden_command_checked(program: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("启动命令 {} {} 失败: {}", program, args.join(" "), e))?;
    let stdout = decode_console_bytes(&output.stdout);
    if output.status.success() {
        return Ok(stdout);
    }
    let stderr = decode_console_bytes(&output.stderr);
    Err(format_command_failure(
        program,
        args,
        output.status.code(),
        &stdout,
        &stderr,
    ))
}

fn run_hidden_command_stdout(program: &str, args: &[&str]) -> Option<String> {
    run_hidden_command_checked(program, args).ok()
}

pub fn parse_winhttp_proxy_server(output: &str) -> Option<String> {
    for line in output.lines() {
        let t = line.trim();
        let lower = t.to_ascii_lowercase();
        if lower.contains("direct access")
            || t.contains("直接访问")
            || t.contains("没有代理服务器")
        {
            return None;
        }
        if lower.starts_with("proxy server(s)") || t.starts_with("代理服务器") {
            if let Some((_, rhs)) = t.split_once(':') {
                let val = rhs.trim();
                if !val.is_empty() && !val.contains("直接") {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

pub fn audit_dev_toolchain_proxies(active_ports: &[u16]) -> Vec<DevProxyIssue> {
    let mut issues = Vec::new();
    let mut seen = HashSet::new();

    // 1. HKCU\Environment persistent user vars
    for (k, val) in read_hkcu_environment_values() {
        if let Some(reason) = check_proxy_value_issue(&k, &val, active_ports) {
            seen.insert(k.to_ascii_lowercase());
            issues.push(DevProxyIssue {
                source: "reg_env",
                key: k,
                value: val,
                reason,
            });
        }
    }

    // 2. Current process env vars
    for var in ENV_AUDIT_KEYS {
        if let Ok(val) = std::env::var(var) {
            if seen.contains(&var.to_ascii_lowercase()) {
                continue;
            }
            if let Some(reason) = check_proxy_value_issue(var, &val, active_ports) {
                issues.push(DevProxyIssue {
                    source: "env",
                    key: (*var).to_string(),
                    value: val,
                    reason,
                });
            }
        }
    }

    // 3. Git global proxy / SSL CA
    for git_key in ["http.proxy", "https.proxy", "http.sslCAInfo"] {
        if let Some(val) = run_hidden_command_stdout("git", &["config", "--global", "--get", git_key]) {
            let trimmed = val.trim().to_string();
            if let Some(reason) = check_proxy_value_issue(git_key, &trimmed, active_ports) {
                issues.push(DevProxyIssue {
                    source: "git",
                    key: git_key.to_string(),
                    value: trimmed,
                    reason,
                });
            }
        }
    }

    // 4. WinHTTP proxy
    if let Some(winhttp_out) = run_hidden_command_stdout("netsh", &["winhttp", "show", "proxy"]) {
        if let Some(srv) = parse_winhttp_proxy_server(&winhttp_out) {
            if let Some(reason) = check_proxy_value_issue("WinHTTP", &srv, active_ports) {
                issues.push(DevProxyIssue {
                    source: "winhttp",
                    key: "WinHTTP".to_string(),
                    value: srv,
                    reason,
                });
            }
        }
    }

    issues
}

pub fn detect_env_proxy_issues(active_ports: &[u16]) -> Vec<(String, String)> {
    audit_dev_toolchain_proxies(active_ports)
        .into_iter()
        .map(|i| (i.key, i.reason))
        .collect()
}

/// Parses English or Chinese `ipconfig /all` text and returns `(dns_servers, has_fake_ip_198_18)`.
pub fn parse_ipconfig_dns_output(text: &str) -> (Vec<String>, bool) {
    let mut servers = Vec::new();
    let mut seen = HashSet::new();
    let mut capture = false;

    for line in text.lines() {
        let t = line.trim();
        if t.contains("DNS Servers") || t.contains("DNS 服务器") {
            if let Some((_, rhs)) = t.split_once(':') {
                let ip = rhs.trim();
                let clean = ip.split('%').next().unwrap_or(ip).trim();
                if !ip.is_empty() && clean.parse::<IpAddr>().is_ok() && seen.insert(ip.to_string()) {
                    servers.push(ip.to_string());
                }
            }
            capture = true;
            continue;
        }
        if capture {
            if t.is_empty() {
                capture = false;
                continue;
            }
            let clean = t.split('%').next().unwrap_or(t).trim();
            if clean.parse::<IpAddr>().is_ok() {
                if seen.insert(t.to_string()) {
                    servers.push(t.to_string());
                }
            } else {
                capture = false;
            }
        }
    }

    let fake_ip = servers.iter().any(|s| s.starts_with("198.18."));
    (servers, fake_ip)
}

pub fn detect_dns_and_fakeip() -> (Vec<String>, bool) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let out = Command::new("ipconfig")
            .arg("/all")
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        if let Ok(o) = out {
            let text = decode_console_bytes(&o.stdout);
            return parse_ipconfig_dns_output(&text);
        }
    }
    (Vec::new(), false)
}

/// Humanizes any `reqwest::Error` so raw strings like `error sending request for url (...)`
/// never leak into Toolbox UI.
pub fn humanize_http_probe_error(
    err: &reqwest::Error,
    via_proxy: bool,
    proxy_port: Option<u16>,
) -> String {
    if err.is_timeout() {
        return "请求超时".to_string();
    }
    if err.is_connect() {
        if via_proxy {
            return match proxy_port {
                Some(p) => format!("代理端口 :{} 未启动或连接被拒绝", p),
                None => "代理端口未启动或连接被拒绝".to_string(),
            };
        }
        return "连接失败（目标不可达或被拒绝）".to_string();
    }
    let lower = err.to_string().to_ascii_lowercase();
    if lower.contains("certificate") || lower.contains("tls") || lower.contains("ssl") {
        return "TLS 握手失败".to_string();
    }
    if lower.contains("dns") || lower.contains("resolve") {
        return "DNS 解析失败".to_string();
    }
    if via_proxy && lower.contains("refused") {
        return match proxy_port {
            Some(p) => format!("代理端口 :{} 未启动或连接被拒绝", p),
            None => "代理端口未启动或连接被拒绝".to_string(),
        };
    }
    "网络请求失败".to_string()
}

/// Resolves the best active local HTTP proxy port for Toolbox probes:
/// prefers SparkleX's configured `mixed_port` if listening, otherwise falls back to
/// an active loopback Windows System Proxy port (e.g. external `Sparkle.exe` on `:7890`).
pub fn resolve_effective_toolbox_proxy_port(configured_mixed_port: u16) -> u16 {
    if probe_tcp_port(configured_mixed_port) {
        return configured_mixed_port;
    }
    let inet = read_windows_internet_settings();
    if inet.proxy_enable != 0 {
        if let Some(ref srv) = inet.proxy_server {
            if let Some((_, port)) = parse_windows_proxy_server_loopback_http(srv) {
                if probe_tcp_port(port) {
                    return port;
                }
            }
        }
    }
    configured_mixed_port
}

pub fn run_six_layer_audit_in_dir(_base: &Path, settings: &AppSettings) -> SixLayerAuditReport {
    let inet = read_windows_internet_settings();
    let active_ports = scan_local_proxy_ports(&[settings.mixed_port, settings.controller_port]);
    let port_bindings = resolve_port_bindings(&active_ports);
    let (dns_servers, fake_ip_residual) = detect_dns_and_fakeip();
    let env_issues = audit_dev_toolchain_proxies(&active_ports);

    let mut items = Vec::new();

    // Layer 1: Physical / Campus DNS & Fake-IP check
    if fake_ip_residual {
        items.push(AuditCheckItem {
            layer: 1,
            title: "L1 · 网卡 DNS 与 Fake-IP 残留".to_string(),
            status: "warn".to_string(),
            detail: format!(
                "检测到 198.18.x.x Fake-IP 段残留（{}），建议刷新 DNS 缓存并保持 redir-host 真实 IP 模式",
                dns_servers.join(", ")
            ),
            fixable_id: Some("flush_dns".to_string()),
        });
    } else {
        items.push(AuditCheckItem {
            layer: 1,
            title: "L1 · 网卡 DNS 与真实 IP 基线".to_string(),
            status: "ok".to_string(),
            detail: if dns_servers.is_empty() {
                "未发现 Fake-IP 残留".to_string()
            } else {
                format!("当前 DNS: {}（无 Fake-IP 污染）", dns_servers.join(", "))
            },
            fixable_id: None,
        });
    }

    // Layer 2: Windows System Proxy & AutoConfigURL PAC Orphan Check
    let mut sys_orphan_reasons = Vec::new();
    if inet.proxy_enable == 1 {
        if let Some(ref srv) = inet.proxy_server {
            if let Some((_, p)) = parse_windows_proxy_server_loopback_http(srv) {
                if !active_ports.contains(&p) && !probe_tcp_port(p) {
                    sys_orphan_reasons.push(format!(
                        "系统代理已开启并指向 {}，但端口 {} 无人监听（会直接导致全机断网）",
                        srv, p
                    ));
                }
            }
        }
    }
    if let Some(pac_reason) = check_pac_orphan(inet.auto_config_url.as_deref(), &active_ports) {
        sys_orphan_reasons.push(pac_reason);
    }

    if !sys_orphan_reasons.is_empty() {
        items.push(AuditCheckItem {
            layer: 2,
            title: "L2 · 孤儿系统代理 / PAC 检测".to_string(),
            status: "error".to_string(),
            detail: sys_orphan_reasons.join("；"),
            fixable_id: Some("clear_orphan_sysproxy".to_string()),
        });
    } else {
        let mut status_parts = Vec::new();
        if inet.proxy_enable == 1 {
            status_parts.push(format!(
                "系统代理开启（{}）且端口存活",
                inet.proxy_server.clone().unwrap_or_default()
            ));
        } else {
            status_parts.push("系统代理未开启".to_string());
        }
        if let Some(ref pac) = inet.auto_config_url {
            status_parts.push(format!("PAC: {}", pac));
        }
        items.push(AuditCheckItem {
            layer: 2,
            title: "L2 · Windows 系统代理与 PAC 状态".to_string(),
            status: "ok".to_string(),
            detail: status_parts.join(" · "),
            fixable_id: None,
        });
    }

    let (wpad_enabled, wpad_auto_detect) = crate::net_probes::read_wpad_flags();
    if wpad_enabled {
        items.push(AuditCheckItem {
            layer: 2,
            title: "L2 · WPAD 自动代理探测".to_string(),
            status: "warn".to_string(),
            detail: format!(
                "检测到 WPAD 自动检测已开启（AutoDetect={} / DefaultConnectionSettings 位 0x08），可能导致首包卡顿或绕过规则",
                if wpad_auto_detect { 1 } else { 0 }
            ),
            fixable_id: Some("disable_wpad".to_string()),
        });
    } else {
        items.push(AuditCheckItem {
            layer: 2,
            title: "L2 · WPAD 自动代理探测".to_string(),
            status: "ok".to_string(),
            detail: "WPAD 自动检测已关闭".to_string(),
            fixable_id: None,
        });
    }

    // Layer 3: Local Proxy Ports & Owner PIDs
    let conflict_7890 = active_ports.contains(&7890);
    let binding_map: HashMap<u16, &PortOwnerInfo> =
        port_bindings.iter().map(|b| (b.port, b)).collect();
    items.push(AuditCheckItem {
        layer: 3,
        title: "L3 · 本地代理端口与进程占用".to_string(),
        status: "ok".to_string(),
        detail: if active_ports.is_empty() {
            "当前无本地代理端口监听".to_string()
        } else {
            let formatted = active_ports
                .iter()
                .map(|p| match binding_map.get(p) {
                    Some(b) => format!("{} ({} · PID {})", p, b.process_name, b.pid),
                    None => p.to_string(),
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "存活端口: {}（Prismline 隔离端口 {}{}）",
                formatted,
                settings.mixed_port,
                if conflict_7890 { "，已自动避让 7890" } else { "" }
            )
        },
        fixable_id: None,
    });

    // Layer 4: Dev Toolchain Env, Git Proxy & WinHTTP Audit
    if env_issues.is_empty() {
        items.push(AuditCheckItem {
            layer: 4,
            title: "L4 · 开发工具环境变量 / Git / WinHTTP 审计".to_string(),
            status: "ok".to_string(),
            detail: "HKCU 环境变量、Git 全局代理、WinHTTP 与 SSL_CERT_FILE 均正常".to_string(),
            fixable_id: None,
        });
    } else {
        items.push(AuditCheckItem {
            layer: 4,
            title: "L4 · 开发工具 / Git / WinHTTP 代理异常".to_string(),
            status: "warn".to_string(),
            detail: env_issues
                .iter()
                .map(|i| format!("{}: {}", i.key, i.reason))
                .collect::<Vec<_>>()
                .join("；"),
            fixable_id: Some("clean_dev_proxy_env".to_string()),
        });
    }

    // Layer 5: DNS Mode & Override Protection
    items.push(AuditCheckItem {
        layer: 5,
        title: "L5 · 真实 IP 模式与防覆写基线".to_string(),
        status: if settings.dns_enhanced_mode == "redir-host" {
            "ok".to_string()
        } else {
            "warn".to_string()
        },
        detail: format!(
            "当前 DNS 模式: {} · 订阅覆写保护: {}",
            settings.dns_enhanced_mode,
            if settings.dns_override_protection { "已开启" } else { "未开启" }
        ),
        fixable_id: None,
    });

    let overall = if items.iter().any(|i| i.status == "error") {
        "error".to_string()
    } else if items.iter().any(|i| i.status == "warn") {
        "warn".to_string()
    } else {
        "ok".to_string()
    };

    SixLayerAuditReport {
        checked_at: Utc::now().to_rfc3339(),
        overall,
        system_proxy_enabled: inet.proxy_enable == 1,
        system_proxy_server: inet.proxy_server,
        wpad_enabled,
        dns_servers,
        fake_ip_residual,
        active_ports,
        port_bindings,
        items,
    }
}

pub fn run_six_layer_audit(settings: &AppSettings) -> SixLayerAuditReport {
    let base = crate::storage::app_data_dir();
    run_six_layer_audit_in_dir(&base, settings)
}

#[cfg(target_os = "windows")]
fn broadcast_env_changed() {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    };
    let wide: Vec<u16> = "Environment".encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(wide.as_ptr() as isize),
            SMTO_ABORTIFHUNG,
            250,
            None,
        );
    }
}

pub fn execute_safe_repair(base: &Path, action_id: &str) -> Result<RepairSnapshotMeta, String> {
    if !crate::storage::is_live_app_dir(base) {
        return Err("隔离数据目录模式下已禁止修改宿主机系统设置".to_string());
    }
    let before = read_windows_internet_settings();
    let mut env_backups: HashMap<String, Option<String>> = HashMap::new();
    let mut git_proxy_backups: HashMap<String, Option<String>> = HashMap::new();
    let mut winhttp_backup: Option<String> = None;
    let mut auto_detect_backup: Option<u32> = None;
    let mut wpad_blob_backup: Option<Vec<u8>> = None;

    if action_id == "disable_wpad" {
        #[cfg(target_os = "windows")]
        {
            use winreg::enums::HKEY_CURRENT_USER;
            use winreg::RegKey;
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            if let Ok(key) =
                hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            {
                auto_detect_backup = key.get_value::<u32, _>("AutoDetect").ok();
            }
            if let Ok(conn) = hkcu.open_subkey(
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections",
            ) {
                wpad_blob_backup = conn
                    .get_raw_value("DefaultConnectionSettings")
                    .ok()
                    .map(|v| v.bytes);
            }
        }
    }

    if action_id == "clean_dev_proxy_env" {
        let hkcu_env = read_hkcu_environment_values();
        for k in ENV_AUDIT_KEYS {
            env_backups.insert((*k).to_string(), hkcu_env.get(*k).cloned());
        }
        for gk in ["http.proxy", "https.proxy", "http.sslCAInfo"] {
            let val = run_hidden_command_stdout("git", &["config", "--global", "--get", gk])
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            git_proxy_backups.insert(gk.to_string(), val);
        }
        winhttp_backup = run_hidden_command_stdout("netsh", &["winhttp", "show", "proxy"])
            .and_then(|out| parse_winhttp_proxy_server(&out));
    }

    let snap = RepairSnapshotMeta {
        id: Uuid::new_v4().simple().to_string(),
        created_at: Utc::now().to_rfc3339(),
        action: action_id.to_string(),
        description: match action_id {
            "clear_orphan_sysproxy" => "清理孤儿系统代理与 PAC 前自动快照".to_string(),
            "flush_dns" => "刷新本机 DNS 缓存前快照".to_string(),
            "clean_dev_proxy_env" => "清理失效开发代理环境变量 / Git / WinHTTP 前快照".to_string(),
            "disable_wpad" => "关闭 Windows WPAD 自动代理检测前快照".to_string(),
            _ => format!("修复动作 {} 快照", action_id),
        },
        proxy_enable: Some(before.proxy_enable),
        proxy_server: before.proxy_server,
        auto_config_url: before.auto_config_url,
        proxy_override: before.proxy_override,
        env_backups,
        git_proxy_backups,
        winhttp_backup: winhttp_backup.clone(),
        auto_detect_backup,
        wpad_blob_backup,
    };

    let mut list = load_snapshots(base);
    list.insert(0, snap.clone());
    if list.len() > 20 {
        list.truncate(20);
    }
    save_snapshots(base, &list)?;

    match action_id {
        "flush_dns" => {
            #[cfg(target_os = "windows")]
            {
                run_hidden_command_checked("ipconfig", &["/flushdns"])?;
            }
            Ok(snap)
        }
        "clear_orphan_sysproxy" => {
            crate::sysproxy::with_sysproxy_lock(|| {
                #[cfg(target_os = "windows")]
                {
                    use winreg::enums::HKEY_CURRENT_USER;
                    use winreg::RegKey;
                    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
                    let (key, _) = hkcu
                        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
                        .map_err(|e| format!("打开系统代理注册表失败: {}", e))?;
                    key.set_value("ProxyEnable", &0u32)
                        .map_err(|e| format!("重置 ProxyEnable 失败: {}", e))?;
                    delete_reg_value_if_exists(&key, "AutoConfigURL", "Internet Settings")?;
                    notify_wininet_settings_changed();
                }
                let _ = std::fs::remove_file(base.join("system-proxy-lease.json"));
                Ok::<(), String>(())
            })??;
            Ok(snap)
        }
        "clean_dev_proxy_env" => {
            let active_ports = scan_local_proxy_ports(&[]);
            let issues = audit_dev_toolchain_proxies(&active_ports);
            let mut failures: Vec<String> = Vec::new();

            #[cfg(target_os = "windows")]
            {
                let has_reg_env = issues.iter().any(|i| i.source == "reg_env");
                if has_reg_env {
                    use winreg::enums::HKEY_CURRENT_USER;
                    use winreg::RegKey;
                    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
                    match hkcu.create_subkey("Environment") {
                        Ok((env_key, _)) => {
                            for issue in &issues {
                                if issue.source == "reg_env" {
                                    if let Err(e) = delete_reg_value_if_exists(
                                        &env_key,
                                        &issue.key,
                                        "HKCU\\Environment",
                                    ) {
                                        failures.push(e);
                                    }
                                }
                            }
                            broadcast_env_changed();
                        }
                        Err(e) => failures.push(format!("打开 HKCU\\Environment 注册表失败: {}", e)),
                    }
                }
                for issue in &issues {
                    if matches!(issue.source, "reg_env" | "env") {
                        std::env::remove_var(&issue.key);
                    }
                }
            }

            for issue in &issues {
                if issue.source == "git" {
                    if let Err(e) = run_hidden_command_checked(
                        "git",
                        &["config", "--global", "--unset", &issue.key],
                    ) {
                        failures.push(e);
                    }
                } else if issue.source == "winhttp" {
                    if let Err(e) = run_hidden_command_checked("netsh", &["winhttp", "reset", "proxy"]) {
                        failures.push(e);
                    }
                }
            }

            if !failures.is_empty() {
                return Err(format!(
                    "部分清理未能完成（已保留修复前快照）：{}",
                    failures.join("；")
                ));
            }
            Ok(snap)
        }
        "disable_wpad" => {
            #[cfg(target_os = "windows")]
            {
                use winreg::enums::{RegType, HKEY_CURRENT_USER};
                use winreg::{RegKey, RegValue};
                let hkcu = RegKey::predef(HKEY_CURRENT_USER);
                let (key, _) = hkcu
                    .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
                    .map_err(|e| format!("打开系统代理注册表失败: {}", e))?;
                key.set_value("AutoDetect", &0u32)
                    .map_err(|e| format!("关闭 AutoDetect 失败: {}", e))?;
                if let Ok((conn, _)) = hkcu.create_subkey(
                    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections",
                ) {
                    if let Ok(mut raw) = conn.get_raw_value("DefaultConnectionSettings") {
                        if crate::net_probes::clear_wpad_blob_flag(&mut raw.bytes) {
                            let val = RegValue {
                                bytes: raw.bytes,
                                vtype: RegType::REG_BINARY,
                            };
                            conn.set_raw_value("DefaultConnectionSettings", &val)
                                .map_err(|e| format!("更新 DefaultConnectionSettings 失败: {}", e))?;
                        }
                    }
                }
                notify_wininet_settings_changed();
                std::thread::sleep(std::time::Duration::from_millis(180));
                let (still_wpad, _) = crate::net_probes::read_wpad_flags();
                if still_wpad {
                    return Err("已写入关闭 WPAD，但 180ms 后检测到被外部客户端或组策略重新启用".to_string());
                }
            }
            Ok(snap)
        }
        _ => Err(format!("未知修复操作: {}", action_id)),
    }
}

pub fn rollback_repair_snapshot(base: &Path, snapshot_id: &str) -> Result<(), String> {
    if !crate::storage::is_live_app_dir(base) {
        return Err("隔离数据目录模式下已禁止修改宿主机系统设置".to_string());
    }
    let list = load_snapshots(base);
    let snap = list
        .into_iter()
        .find(|s| s.id == snapshot_id)
        .ok_or_else(|| format!("未找到快照 {}", snapshot_id))?;

    let mut failures: Vec<String> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            .map_err(|e| format!("打开注册表失败: {}", e))?;
        apply_internet_settings_snapshot_to_key(&key, &snap)?;
        if snap.action == "disable_wpad" {
            match snap.auto_detect_backup {
                Some(v) => {
                    if let Err(e) = key.set_value("AutoDetect", &v) {
                        failures.push(format!("恢复 AutoDetect 失败: {}", e));
                    }
                }
                None => {
                    if let Err(e) = delete_reg_value_if_exists(&key, "AutoDetect", "Internet Settings") {
                        failures.push(e);
                    }
                }
            }
            if let Some(ref bytes) = snap.wpad_blob_backup {
                use winreg::enums::RegType;
                use winreg::RegValue;
                match hkcu.create_subkey(
                    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections",
                ) {
                    Ok((conn, _)) => {
                        let val = RegValue {
                            bytes: bytes.clone(),
                            vtype: RegType::REG_BINARY,
                        };
                        if let Err(e) = conn.set_raw_value("DefaultConnectionSettings", &val) {
                            failures.push(format!("恢复 DefaultConnectionSettings 失败: {}", e));
                        }
                    }
                    Err(e) => failures.push(format!("打开 Connections 注册表失败: {}", e)),
                }
            }
        }
        notify_wininet_settings_changed();

        if !snap.env_backups.is_empty() {
            match hkcu.create_subkey("Environment") {
                Ok((env_key, _)) => {
                    for (k, orig) in &snap.env_backups {
                        match orig {
                            Some(v) => {
                                if let Err(e) = env_key.set_value(k, v) {
                                    failures.push(format!("恢复 HKCU\\Environment {} 失败: {}", k, e));
                                } else {
                                    std::env::set_var(k, v);
                                }
                            }
                            None => {
                                if let Err(e) = delete_reg_value_if_exists(
                                    &env_key,
                                    k,
                                    "HKCU\\Environment",
                                ) {
                                    failures.push(e);
                                } else {
                                    std::env::remove_var(k);
                                }
                            }
                        }
                    }
                    broadcast_env_changed();
                }
                Err(e) => failures.push(format!("打开 HKCU\\Environment 注册表失败: {}", e)),
            }
        }
    }

    for (gk, orig) in &snap.git_proxy_backups {
        match orig {
            Some(v) => {
                if let Err(e) = run_hidden_command_checked("git", &["config", "--global", gk, v]) {
                    failures.push(e);
                }
            }
            None => {
                if run_hidden_command_stdout("git", &["config", "--global", "--get", gk]).is_some() {
                    if let Err(e) =
                        run_hidden_command_checked("git", &["config", "--global", "--unset", gk])
                    {
                        failures.push(e);
                    }
                }
            }
        }
    }
    if snap.action == "clean_dev_proxy_env" {
        match snap.winhttp_backup.as_deref() {
            Some(srv) => {
                if let Err(e) = run_hidden_command_checked(
                    "netsh",
                    &["winhttp", "set", "proxy", &format!("proxy-server={}", srv)],
                ) {
                    failures.push(e);
                }
            }
            None => {
                let has_winhttp_proxy = run_hidden_command_stdout("netsh", &["winhttp", "show", "proxy"])
                    .and_then(|out| parse_winhttp_proxy_server(&out))
                    .is_some();
                if has_winhttp_proxy {
                    if let Err(e) =
                        run_hidden_command_checked("netsh", &["winhttp", "reset", "proxy"])
                    {
                        failures.push(e);
                    }
                }
            }
        }
    }

    if !failures.is_empty() {
        return Err(format!("快照回滚未能完整完成：{}", failures.join("；")));
    }
    Ok(())
}

pub async fn run_connectivity_matrix(
    mixed_port: u16,
    via_proxy: bool,
) -> Vec<ConnectivityTargetResult> {
    let defaults = crate::models::default_toolbox_probe_ids();
    run_connectivity_matrix_with_targets(mixed_port, via_proxy, &defaults, &[]).await
}

pub async fn run_connectivity_matrix_with_targets(
    mixed_port: u16,
    via_proxy: bool,
    target_ids: &[String],
    custom_probes: &[crate::models::CustomServiceProbe],
) -> Vec<ConnectivityTargetResult> {
    let custom_map: std::collections::HashMap<String, &crate::models::CustomServiceProbe> =
        custom_probes
            .iter()
            .map(|p| (p.id.trim().to_string(), p))
            .collect();

    let mut targets: Vec<(String, String, String, Option<String>, bool)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let source_ids: Vec<String> = if target_ids.is_empty() {
        crate::models::default_toolbox_probe_ids()
    } else {
        target_ids.to_vec()
    };
    for raw_id in source_ids {
        let id = raw_id.trim().to_string();
        if id.is_empty() {
            continue;
        }
        if let Some(spec) = crate::egress_probe::find_builtin_service(&id) {
            if seen.insert(spec.id.to_string()) {
                targets.push((
                    spec.id.to_string(),
                    spec.toolbox_label.to_string(),
                    spec.url.to_string(),
                    None,
                    false,
                ));
            }
        } else if let Some(custom) = custom_map.get(&id) {
            if seen.insert(custom.id.clone()) {
                targets.push((
                    custom.id.clone(),
                    custom.name.clone(),
                    custom.url.clone(),
                    custom.icon_url.clone(),
                    true,
                ));
            }
        }
        if targets.len() >= 24 {
            break;
        }
    }

    let proxy_url_owned = if via_proxy {
        Some(format!("http://127.0.0.1:{}", mixed_port))
    } else {
        None
    };

    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(crate::egress_probe::safe_public_redirect_policy(5));
    if let Some(ref p_url) = proxy_url_owned {
        if let Ok(p) = reqwest::Proxy::all(p_url) {
            builder = builder.proxy(p);
        }
    } else {
        builder = builder.no_proxy();
    }

    let client = match builder.build() {
        Ok(c) => c,
        Err(e) => {
            return vec![ConnectivityTargetResult {
                service_id: Some("client_init".into()),
                name: "Client Init".into(),
                url: String::new(),
                ok: false,
                status_code: None,
                latency_ms: None,
                via_proxy,
                error: Some(humanize_http_probe_error(&e, via_proxy, Some(mixed_port))),
                icon_url: None,
            }];
        }
    };

    let target_count = targets.len();
    let mut join_set = JoinSet::new();
    for (idx, (service_id, name, url, icon_url, is_custom)) in targets.into_iter().enumerate() {
        let c = client.clone();
        let proxy_url_c = proxy_url_owned.clone();
        join_set.spawn(async move {
            let valid_url = match crate::egress_probe::validate_custom_probe_url(&url) {
                Ok(u) => u,
                Err(err) => {
                    return (
                        idx,
                        ConnectivityTargetResult {
                            service_id: Some(service_id),
                            name,
                            url,
                            ok: false,
                            status_code: None,
                            latency_ms: None,
                            via_proxy,
                            error: Some(err),
                            icon_url,
                        },
                    );
                }
            };
            // Only user-supplied custom URLs enforce local DNS pinning + Policy::none()
            // so built-in hardcoded public URLs keep redirect support & Mihomo TUN Fake-IP compatibility.
            let pinned = if is_custom {
                match tokio::time::timeout(
                    Duration::from_secs(5),
                    crate::egress_probe::build_pinned_custom_probe_client(
                        &valid_url,
                        proxy_url_c.as_deref(),
                        Duration::from_secs(6),
                    ),
                )
                .await
                {
                    Ok(Ok(pair)) => Some(pair),
                    Ok(Err(err)) => {
                        return (
                            idx,
                            ConnectivityTargetResult {
                                service_id: Some(service_id),
                                name,
                                url: valid_url,
                                ok: false,
                                status_code: None,
                                latency_ms: None,
                                via_proxy,
                                error: Some(err),
                                icon_url,
                            },
                        );
                    }
                    Err(_) => {
                        return (
                            idx,
                            ConnectivityTargetResult {
                                service_id: Some(service_id),
                                name,
                                url: valid_url,
                                ok: false,
                                status_code: None,
                                latency_ms: None,
                                via_proxy,
                                error: Some("DNS 解析超时".to_string()),
                                icon_url,
                            },
                        );
                    }
                }
            } else {
                None
            };
            let (active_client, active_url) = match pinned.as_ref() {
                Some((pc, pu)) => (pc, pu.as_str()),
                None => (&c, valid_url.as_str()),
            };
            let start = Instant::now();
            let res = match active_client.get(active_url).send().await {
                Ok(resp) => {
                    let ms = start.elapsed().as_millis() as u64;
                    let code = resp.status().as_u16();
                    ConnectivityTargetResult {
                        service_id: Some(service_id),
                        name,
                        url: valid_url,
                        ok: code < 500,
                        status_code: Some(code),
                        latency_ms: Some(ms),
                        via_proxy,
                        error: None,
                        icon_url,
                    }
                }
                Err(e) => ConnectivityTargetResult {
                    service_id: Some(service_id),
                    name,
                    url: valid_url,
                    ok: false,
                    status_code: None,
                    latency_ms: None,
                    via_proxy,
                    error: Some(humanize_http_probe_error(&e, via_proxy, Some(mixed_port))),
                    icon_url,
                },
            };
            (idx, res)
        });
    }

    let mut indexed = Vec::with_capacity(target_count);
    while let Some(joined) = join_set.join_next().await {
        if let Ok(pair) = joined {
            indexed.push(pair);
        }
    }
    indexed.sort_by_key(|(idx, _)| *idx);
    indexed.into_iter().map(|(_, res)| res).collect()
}

pub fn parse_cloudflare_trace(body: &str, via_proxy: bool) -> Option<ExitIpInfo> {
    let mut ip = None;
    let mut loc = None;
    for line in body.lines() {
        if let Some((k, v)) = line.split_once('=') {
            match k.trim() {
                "ip" => {
                    let val = v.trim();
                    if !val.is_empty() {
                        ip = Some(val.to_string());
                    }
                }
                "loc" => {
                    let val = v.trim();
                    if !val.is_empty() {
                        loc = Some(val.to_string());
                    }
                }
                _ => {}
            }
        }
    }
    ip.map(|ip_str| ExitIpInfo {
        ip: ip_str,
        country: loc,
        city: None,
        isp: Some("Cloudflare Trace".to_string()),
        via_proxy,
        error: None,
        ..Default::default()
    })
}

pub async fn check_exit_ip(mixed_port: u16, via_proxy: bool) -> ExitIpInfo {
    crate::egress_probe::probe_exit_ip_rich(mixed_port, via_proxy).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn extract_port_parses_standard_proxy_urls() {
        assert_eq!(extract_port_from_proxy_url("127.0.0.1:7890"), Some(7890));
        assert_eq!(extract_port_from_proxy_url("http://127.0.0.1:17890/"), Some(17890));
        assert_eq!(extract_port_from_proxy_url("invalid"), None);
    }

    #[test]
    fn snapshot_save_and_lookup_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("sparklex-snap-test-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let err = execute_safe_repair(&tmp, "flush_dns").unwrap_err();
        assert!(err.contains("隔离数据目录模式"));
        let snap = RepairSnapshotMeta {
            id: Uuid::new_v4().simple().to_string(),
            created_at: Utc::now().to_rfc3339(),
            action: "flush_dns".to_string(),
            description: "测试快照".to_string(),
            ..Default::default()
        };
        save_snapshots(&tmp, &[snap.clone()]).unwrap();
        let list = load_snapshots(&tmp);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, snap.id);
        let rb_err = rollback_repair_snapshot(&tmp, &snap.id).unwrap_err();
        assert!(rb_err.contains("隔离数据目录模式"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_chinese_gbk_ipconfig_and_detects_fake_ip() {
        // Raw GBK bytes for "   DNS 服务器  . . . . . . . . . . . : 223.5.5.5\r\n                                       198.18.0.2\r\n"
        let mut gbk_bytes: Vec<u8> = Vec::new();
        gbk_bytes.extend_from_slice(b"   DNS ");
        gbk_bytes.extend_from_slice(&[0xB7, 0xFE, 0xCE, 0xF1, 0xC6, 0xF7]); // "服务器" in GBK (CP936)
        gbk_bytes.extend_from_slice(b"  . . . . . . . . . . . : 223.5.5.5\r\n");
        gbk_bytes.extend_from_slice(b"                                       198.18.0.2\r\n");
        gbk_bytes.extend_from_slice(b"   NetBIOS over Tcpip . . . . . . . . : Enabled\r\n");

        #[cfg(target_os = "windows")]
        let decoded = decode_with_codepage(&gbk_bytes, 936).unwrap();
        #[cfg(not(target_os = "windows"))]
        let decoded = "   DNS 服务器  . . . . . . . . . . . : 223.5.5.5\r\n                                       198.18.0.2\r\n".to_string();

        assert!(decoded.contains("DNS 服务器"), "decoded={}", decoded);
        let (servers, fake_ip) = parse_ipconfig_dns_output(&decoded);
        assert_eq!(servers, vec!["223.5.5.5".to_string(), "198.18.0.2".to_string()]);
        assert!(fake_ip);

        // Clean DNS without 198.18.x.x
        let clean_en = "   DNS Servers . . . . . . . . . . . : 223.5.5.5\r\n                                       fe80::1%12\r\n";
        let (s2, f2) = parse_ipconfig_dns_output(clean_en);
        assert_eq!(s2, vec!["223.5.5.5".to_string(), "fe80::1%12".to_string()]);
        assert!(!f2);
    }

    #[test]
    fn detects_pac_orphan_urls_and_missing_files() {
        let orphan = check_pac_orphan_with_probe(
            Some("http://127.0.0.1:7899/proxy.pac"),
            &[17890],
            |_| false,
        );
        assert!(orphan.is_some());
        assert!(orphan.unwrap().contains("7899"));

        let alive = check_pac_orphan_with_probe(
            Some("http://127.0.0.1:17890/proxy.pac"),
            &[17890],
            |_| false,
        );
        assert!(alive.is_none());

        let missing_file = check_pac_orphan_with_probe(
            Some("file:///C:/nonexistent-sparklex-pac-dir/proxy.pac"),
            &[],
            |_| false,
        );
        assert!(missing_file.is_some());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn snapshot_reverse_rollback_restores_values_and_deletes_originally_none_keys() {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;

        let test_subkey = format!(r"Software\SparkleXTest\Snap-{}", Uuid::new_v4().simple());
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        struct RegCleanup(String);
        impl Drop for RegCleanup {
            fn drop(&mut self) {
                let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&self.0);
            }
        }
        let _guard = RegCleanup(test_subkey.clone());

        let (key, _) = hkcu.create_subkey(&test_subkey).unwrap();
        // Post-repair dirty state: AutoConfigURL & ProxyOverride exist even though original snapshot had them as None
        key.set_value("ProxyEnable", &0u32).unwrap();
        key.set_value("ProxyServer", &"127.0.0.1:9999").unwrap();
        key.set_value("AutoConfigURL", &"http://127.0.0.1:7890/pac").unwrap();
        key.set_value("ProxyOverride", &"*.local").unwrap();

        let snap = RepairSnapshotMeta {
            id: "s1".into(),
            created_at: "2026-12-17".into(),
            action: "clear_orphan_sysproxy".into(),
            description: "test".into(),
            proxy_enable: Some(1),
            proxy_server: Some("127.0.0.1:17890".into()),
            auto_config_url: None,
            proxy_override: None,
            env_backups: HashMap::new(),
            git_proxy_backups: HashMap::new(),
            winhttp_backup: None,
            ..Default::default()
        };

        apply_internet_settings_snapshot_to_key(&key, &snap).unwrap();

        assert_eq!(key.get_value::<u32, _>("ProxyEnable").unwrap(), 1);
        assert_eq!(key.get_value::<String, _>("ProxyServer").unwrap(), "127.0.0.1:17890");
        assert!(key.get_value::<String, _>("AutoConfigURL").is_err(), "AutoConfigURL originally None must be deleted");
        assert!(key.get_value::<String, _>("ProxyOverride").is_err(), "ProxyOverride originally None must be deleted");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn parse_tcp_listener_rows_handles_zero_entries_and_bounds_safely() {
        use windows::Win32::NetworkManagement::IpHelper::{
            MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE_LISTEN,
        };

        // Case 1: 4-byte buffer with dwNumEntries == 0 (smallest possible Win32 table) must not read OOB
        let zero_words = vec![0u32; 1];
        let mut collected = Vec::new();
        parse_tcp_listener_rows::<MIB_TCPROW_OWNER_PID>(
            &zero_words,
            std::mem::size_of::<u32>(),
            std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table),
            |row| collected.push(row.dwOwningPid),
        );
        assert!(collected.is_empty());

        // Case 2: inflated dwNumEntries (999) in 1-row buffer is clamped safely to buffer capacity
        let row_offset = std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table);
        let row_size = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
        let total_bytes = row_offset + row_size;
        let mut words = vec![0u32; total_bytes.div_ceil(4)];
        words[0] = 999; // exaggerated entry count
        let sample_row = MIB_TCPROW_OWNER_PID {
            dwState: MIB_TCP_STATE_LISTEN.0 as u32,
            dwLocalAddr: 0,
            dwLocalPort: u32::from(7890u16.to_be()),
            dwRemoteAddr: 0,
            dwRemotePort: 0,
            dwOwningPid: 4321,
        };
        unsafe {
            let dst = (words.as_mut_ptr() as *mut u8).add(row_offset) as *mut MIB_TCPROW_OWNER_PID;
            std::ptr::write_unaligned(dst, sample_row);
        }

        let mut rows = Vec::new();
        parse_tcp_listener_rows::<MIB_TCPROW_OWNER_PID>(
            &words,
            total_bytes,
            row_offset,
            |row| rows.push((u16::from_be(row.dwLocalPort as u16), row.dwOwningPid)),
        );
        assert_eq!(rows, vec![(7890, 4321)]);
    }

    #[test]
    fn format_command_failure_adds_elevation_hint_for_winhttp() {
        let winhttp_err = format_command_failure(
            "netsh",
            &["winhttp", "reset", "proxy"],
            Some(1),
            "",
            "拒绝访问。",
        );
        assert!(winhttp_err.contains("拒绝访问"));
        assert!(winhttp_err.contains("管理员"));

        let git_err = format_command_failure(
            "git",
            &["config", "--global", "--unset", "http.proxy"],
            Some(2),
            "",
            "permission denied",
        );
        assert!(git_err.contains("permission denied"));
        assert!(!git_err.contains("WinHTTP"));
    }

    #[test]
    fn audit_omits_layer6_campus_and_humanizes_dead_proxy_errors() {
        let tmp = std::env::temp_dir().join(format!("sparklex-audit-{}", Uuid::new_v4().simple()));
        let settings = AppSettings::default();
        let report = run_six_layer_audit_in_dir(&tmp, &settings);
        assert!(report.items.iter().all(|item| item.layer <= 5));
        assert!(report
            .items
            .iter()
            .all(|item| !item.title.contains("校园网") && !item.detail.contains("反作弊")));

        let rt = tokio::runtime::Runtime::new().unwrap();
        let matrix = rt.block_on(run_connectivity_matrix(59997, true));
        assert!(!matrix.is_empty());
        for item in matrix {
            if let Some(err) = item.error {
                assert!(!err.contains("error sending request for url"), "leaked raw error: {}", err);
            }
        }
    }
}
