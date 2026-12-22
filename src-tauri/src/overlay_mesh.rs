use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio::net::TcpStream;

use crate::models::{
    AppSettings, LinkAggregationConfig, OverlayMeshConfig, OverlayMeshSnapshot, OverlayPeerItem,
    ProxyPoolConfig,
};
use crate::net_monitor::collect_physical_nic_counters;
use crate::startup::assign_child_to_kill_on_close_job;
use crate::storage::atomic_write_str;

pub const OVERLAY_MESH_FILE: &str = "overlay-mesh.json";
pub const OVERLAY_OUTBOUND_NAME: &str = "_sx_overlay_easytier";
pub const DEFAULT_OVERLAY_SOCKS5_PORT: u16 = 17902;

pub const SOCKS5_BIND_WARNING: &str =
    "注意：easytier-core --socks5 <port> 仅接受纯端口号（不支持 ip:port），默认无鉴权监听全网卡 0.0.0.0:<port>；在公共或不可信局域网请通过 Windows 防火墙仅放行本机回环或受信任来源。";

const TAILSCALE_PROCESSES: &[&str] = &["tailscaled.exe", "tailscale-ipn.exe"];
const EASYTIER_PROCESSES: &[&str] = &["easytier-core.exe", "easytier-gui.exe"];
const PING_TIMEOUT: Duration = Duration::from_secs(3);
const TAILSCALE_STATUS_TIMEOUT: Duration = Duration::from_secs(3);

pub fn build_mode_a_firewall_command(port: u16) -> String {
    let safe_port = if (1024..=65534).contains(&port) {
        port
    } else {
        DEFAULT_OVERLAY_SOCKS5_PORT
    };
    format!(
        "netsh advfirewall firewall delete rule name=\"Prismline EasyTier SOCKS5 Block Non-Loopback\"\n\
         netsh advfirewall firewall add rule name=\"Prismline EasyTier SOCKS5 Block Non-Loopback\" dir=in action=block protocol=TCP localport={0} remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255\n\
         netsh advfirewall firewall add rule name=\"Prismline EasyTier SOCKS5 Block Non-Loopback\" dir=in action=block protocol=TCP localport={0} remoteip=::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff\n\
         netsh advfirewall firewall add rule name=\"Prismline EasyTier SOCKS5 Block Non-Loopback\" dir=in action=block protocol=UDP localport={0} remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255\n\
         netsh advfirewall firewall add rule name=\"Prismline EasyTier SOCKS5 Block Non-Loopback\" dir=in action=block protocol=UDP localport={0} remoteip=::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        safe_port
    )
}

#[cfg(target_os = "windows")]
pub fn detect_windows_network_profile() -> String {
    use windows::Win32::Networking::NetworkListManager::{
        INetworkListManager, NetworkListManager, NLM_ENUM_NETWORK_CONNECTED,
        NLM_NETWORK_CATEGORY_DOMAIN_AUTHENTICATED, NLM_NETWORK_CATEGORY_PRIVATE,
        NLM_NETWORK_CATEGORY_PUBLIC,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    unsafe {
        let init_hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = init_hr.is_ok();
        let result = (|| -> Option<String> {
            let mgr: INetworkListManager =
                CoCreateInstance(&NetworkListManager, None, CLSCTX_ALL).ok()?;
            let enum_nets = mgr.GetNetworks(NLM_ENUM_NETWORK_CONNECTED).ok()?;
            let mut saw_public = false;
            let mut saw_domain = false;
            let mut saw_private = false;
            let mut buf = [const { None }; 8];
            loop {
                let mut fetched = 0u32;
                let hr = enum_nets.Next(&mut buf, Some(&mut fetched));
                let count = fetched as usize;
                if count == 0 {
                    if hr.is_err() {
                        break;
                    }
                    break;
                }
                for slot in buf.iter_mut().take(count) {
                    if let Some(net) = slot.take() {
                        if let Ok(cat) = net.GetCategory() {
                            if cat == NLM_NETWORK_CATEGORY_PUBLIC {
                                saw_public = true;
                            } else if cat == NLM_NETWORK_CATEGORY_DOMAIN_AUTHENTICATED {
                                saw_domain = true;
                            } else if cat == NLM_NETWORK_CATEGORY_PRIVATE {
                                saw_private = true;
                            }
                        }
                    }
                }
                if count < buf.len() || hr.is_err() {
                    break;
                }
            }
            if saw_public {
                Some("public".to_string())
            } else if saw_domain {
                Some("domain".to_string())
            } else if saw_private {
                Some("private".to_string())
            } else {
                Some("unknown".to_string())
            }
        })();
        if should_uninit {
            CoUninitialize();
        }
        result.unwrap_or_else(|| "unknown".to_string())
    }
}

#[cfg(not(target_os = "windows"))]
pub fn detect_windows_network_profile() -> String {
    "unknown".to_string()
}

pub fn load_overlay_mesh_config(base: &Path) -> OverlayMeshConfig {
    let p = base.join(OVERLAY_MESH_FILE);
    let mut cfg = fs::read_to_string(&p)
        .ok()
        .and_then(|raw| serde_json::from_str::<OverlayMeshConfig>(&raw).ok())
        .unwrap_or_default();
    cfg.normalize();
    cfg
}

pub fn save_overlay_mesh_config(
    base: &Path,
    mut cfg: OverlayMeshConfig,
) -> Result<OverlayMeshConfig, String> {
    cfg.normalize();
    let json = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("序列化异地组网配置失败: {}", e))?;
    atomic_write_str(&base.join(OVERLAY_MESH_FILE), &json)?;
    Ok(cfg)
}

fn has_bad_token_chars(s: &str) -> bool {
    s.chars()
        .any(|c| matches!(c, ',' | '\r' | '\n' | '\0' | ' ' | '\t') || c.is_control())
}

pub fn parse_strict_cidr(raw: &str) -> Result<(IpAddr, u8, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || has_bad_token_chars(trimmed) {
        return Err(format!("无效 CIDR 格式: {}", raw));
    }
    let Some((ip_str, prefix_str)) = trimmed.split_once('/') else {
        return Err(format!("CIDR 必须包含掩码长度 (/prefix): {}", trimmed));
    };
    if prefix_str.contains('/') {
        return Err(format!("CIDR 格式非法: {}", trimmed));
    }
    let ip: IpAddr = ip_str
        .parse()
        .map_err(|_| format!("CIDR IP 地址非法: {}", trimmed))?;
    let prefix: u8 = prefix_str
        .parse()
        .map_err(|_| format!("CIDR 掩码长度非法: {}", trimmed))?;
    match ip {
        IpAddr::V4(v4) => {
            if !(8..=32).contains(&prefix) {
                return Err(format!("IPv4 CIDR 掩码需在 8–32 之间: {}", trimmed));
            }
            let o = v4.octets();
            if o[0] == 0 || o[0] == 127 || o[0] >= 224 || (o[0] == 169 && o[1] == 254) {
                return Err(format!("不允许将回环/未指定/组播/链路本地段加入组网分流: {}", trimmed));
            }
            Ok((IpAddr::V4(v4), prefix, format!("{}/{}", v4, prefix)))
        }
        IpAddr::V6(v6) => {
            if !(16..=128).contains(&prefix) {
                return Err(format!("IPv6 CIDR 掩码需在 16–128 之间: {}", trimmed));
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                let o = mapped.octets();
                if o[0] == 0 || o[0] == 127 || o[0] >= 224 || (o[0] == 169 && o[1] == 254) {
                    return Err(format!("不允许将映射回环/组播/链路本地段加入组网分流: {}", trimmed));
                }
            }
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unicast_link_local()
                || v6.segments()[0] == 0
            {
                return Err(format!("不允许将回环/未指定/兼容/组播/链路本地 IPv6 段加入组网分流: {}", trimmed));
            }
            Ok((IpAddr::V6(v6), prefix, format!("{}/{}", v6, prefix)))
        }
    }
}

pub fn validate_mesh_domain(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || has_bad_token_chars(&trimmed) {
        return Err(format!("组网域名格式非法: {}", raw));
    }
    let bare = trimmed
        .strip_prefix("+.")
        .or_else(|| trimmed.strip_prefix('.'))
        .unwrap_or(&trimmed);
    if bare.is_empty() || !bare.contains('.') || bare.starts_with('.') || bare.ends_with('.') {
        return Err(format!("组网域名需包含有效二级域名（例如 +.ts.net）: {}", raw));
    }
    for label in bare.split('.') {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(format!("组网域名包含非法字符: {}", raw));
        }
    }
    Ok(trimmed)
}

pub fn mesh_domain_to_suffix(raw: &str) -> Option<String> {
    let valid = validate_mesh_domain(raw).ok()?;
    let bare = valid
        .strip_prefix("+.")
        .or_else(|| valid.strip_prefix('.'))
        .unwrap_or(&valid);
    Some(bare.to_string())
}

pub fn is_tailscale_cidr(cidr: &str) -> bool {
    let Ok((ip, prefix, _)) = parse_strict_cidr(cidr) else {
        return false;
    };
    let cgnat_v4 = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 0));
    let ts_v6: IpAddr = "fd7a:115c:a1e0::".parse().unwrap();
    (ip.is_ipv4() && prefix >= 10 && ip_in_cidr(ip, cgnat_v4, 10))
        || (ip.is_ipv6() && prefix >= 48 && ip_in_cidr(ip, ts_v6, 48))
}

fn validate_easytier_cli_fields(cfg: &OverlayMeshConfig) -> Result<(), String> {
    if cfg.easytier_socks5_port < 1024 || cfg.easytier_socks5_port == 65535 {
        return Err("EasyTier SOCKS5 监听端口必须位于 1024–65534 之间".to_string());
    }
    if !cfg.easytier_ipv4.trim().is_empty() {
        let raw_ip = cfg.easytier_ipv4.trim();
        let ip_part = raw_ip.split('/').next().unwrap_or(raw_ip);
        let parsed: Ipv4Addr = ip_part
            .parse()
            .map_err(|_| format!("EasyTier 虚拟 IPv4 格式非法: {}", raw_ip))?;
        let o = parsed.octets();
        if o[0] == 0 || o[0] == 127 || o[0] >= 224 || (o[0] == 169 && o[1] == 254) {
            return Err(format!("EasyTier 虚拟 IPv4 不允许使用回环/组播/链路本地地址: {}", raw_ip));
        }
        if let Some((_, pfx)) = raw_ip.split_once('/') {
            let n: u8 = pfx
                .parse()
                .map_err(|_| format!("EasyTier 虚拟 IPv4 掩码非法: {}", raw_ip))?;
            if !(8..=32).contains(&n) {
                return Err(format!("EasyTier 虚拟 IPv4 掩码需在 8–32 之间: {}", raw_ip));
            }
        }
    }
    if !cfg.easytier_network_name.is_empty()
        && (cfg.easytier_network_name.starts_with('-')
            || has_bad_token_chars(&cfg.easytier_network_name))
    {
        return Err("EasyTier 网络名不能以 '-' 开头或包含空格/逗号/控制字符".to_string());
    }
    if cfg
        .easytier_network_secret
        .chars()
        .any(|c| matches!(c, '\r' | '\n' | '\0') || c.is_control())
        || cfg.easytier_network_secret.trim().starts_with('-')
    {
        return Err("EasyTier 网络密钥包含非法字符或不能以 '-' 开头".to_string());
    }
    for peer in &cfg.easytier_peers {
        if peer.starts_with('-') || has_bad_token_chars(peer) {
            return Err(format!("EasyTier 对等节点 URL 非法: {}", peer));
        }
        let parsed = url::Url::parse(peer)
            .map_err(|_| format!("EasyTier 对等节点 URL 无法解析: {}", peer))?;
        if !matches!(parsed.scheme(), "tcp" | "udp" | "ws" | "wss" | "wg")
            || parsed.host_str().is_none()
        {
            return Err(format!(
                "EasyTier 对等节点仅支持 tcp/udp/ws/wss/wg 协议: {}",
                peer
            ));
        }
    }
    Ok(())
}

pub fn validate_overlay_mesh_config(
    cfg: &OverlayMeshConfig,
    settings: &AppSettings,
    pool_cfg: Option<&ProxyPoolConfig>,
    mux_cfg: Option<&LinkAggregationConfig>,
    extra_blocked_ports: &[u16],
) -> Result<(), String> {
    if !matches!(cfg.mode.as_str(), "external_coexist" | "single_tun_userspace") {
        return Err(format!("未知异地组网模式: {}", cfg.mode));
    }
    for cidr in &cfg.virtual_cidrs {
        parse_strict_cidr(cidr)?;
    }
    for dom in &cfg.mesh_domains {
        validate_mesh_domain(dom)?;
    }
    if !cfg.tailscale_dns_server.trim().is_empty() {
        let dns_ip: IpAddr = cfg
            .tailscale_dns_server
            .trim()
            .parse()
            .map_err(|_| "Tailscale DNS 服务器必须是有效 IP 地址".to_string())?;
        if dns_ip.is_unspecified() || dns_ip.is_multicast() {
            return Err("Tailscale DNS 服务器 IP 非法".to_string());
        }
    }
    if cfg.easytier_socks5_port < 1024 || cfg.easytier_socks5_port == 65535 {
        return Err("EasyTier SOCKS5 监听端口必须位于 1024–65534 之间".to_string());
    }
    let port = cfg.easytier_socks5_port;
    if cfg.enabled
        && cfg.mode == "single_tun_userspace"
        && (port == settings.mixed_port
            || port == settings.controller_port
            || (settings.effective_system_proxy_mode() == "pac"
                && settings.pac_port >= 1024
                && port == settings.pac_port)
            || port == 7890
            || port == 7891
            || port == 7897
            || extra_blocked_ports.contains(&port)
            || pool_cfg
                .filter(|p| p.enabled)
                .is_some_and(|p| p.entries.iter().any(|e| e.enabled && e.port == port))
            || mux_cfg
                .filter(|m| m.enabled)
                .is_some_and(|m| m.listen_port == port))
    {
        return Err(format!("EasyTier SOCKS5 端口 {} 与现有代理或服务端口冲突", port));
    }
    validate_easytier_cli_fields(cfg)?;
    if cfg
        .easytier_binary_path
        .chars()
        .any(|c| matches!(c, '\r' | '\n' | '\0') || c.is_control())
    {
        return Err("EasyTier 可执行文件路径包含非法控制字符".to_string());
    }
    Ok(())
}

/// Builds exact CLI args for `easytier-core --no-tun --socks5 <port>` (port-only!) and a redacted preview string.
pub fn build_easytier_cli_args(cfg: &OverlayMeshConfig) -> Result<(Vec<String>, String), String> {
    validate_easytier_cli_fields(cfg)?;
    let port_str = cfg.easytier_socks5_port.to_string();
    let mut args = vec![
        "--no-tun".to_string(),
        "--socks5".to_string(),
        port_str.clone(),
    ];
    let mut preview = vec![
        "easytier-core".to_string(),
        "--no-tun".to_string(),
        "--socks5".to_string(),
        port_str,
    ];
    if !cfg.easytier_ipv4.trim().is_empty() {
        let v = cfg.easytier_ipv4.trim().to_string();
        args.push("-i".to_string());
        args.push(v.clone());
        preview.push("-i".to_string());
        preview.push(v);
    }
    if !cfg.easytier_network_name.trim().is_empty() {
        let n = cfg.easytier_network_name.trim().to_string();
        args.push("--network-name".to_string());
        args.push(n.clone());
        preview.push("--network-name".to_string());
        preview.push(n);
    }
    if !cfg.easytier_network_secret.trim().is_empty() {
        args.push("--network-secret".to_string());
        args.push(cfg.easytier_network_secret.trim().to_string());
        preview.push("--network-secret".to_string());
        preview.push("***".to_string());
    }
    for peer in &cfg.easytier_peers {
        let p = peer.trim();
        if !p.is_empty() {
            args.push("-p".to_string());
            args.push(p.to_string());
            preview.push("-p".to_string());
            preview.push(p.to_string());
        }
    }
    Ok((args, preview.join(" ")))
}

pub fn preview_overlay_yaml_rules(cfg: &OverlayMeshConfig) -> Vec<String> {
    if !cfg.enabled {
        return Vec::new();
    }
    let mut rules = Vec::new();
    if cfg.mode == "single_tun_userspace" {
        for proc_name in ["easytier-core.exe", "tailscaled.exe", "tailscale-ipn.exe"] {
            rules.push(format!("PROCESS-NAME,{},DIRECT", proc_name));
        }
        for cidr in &cfg.virtual_cidrs {
            if let Ok((ip, _, norm)) = parse_strict_cidr(cidr) {
                let kind = if ip.is_ipv6() { "IP-CIDR6" } else { "IP-CIDR" };
                let target = if is_tailscale_cidr(&norm) {
                    "DIRECT"
                } else {
                    OVERLAY_OUTBOUND_NAME
                };
                rules.push(format!("{},{},{},no-resolve", kind, norm, target));
            }
        }
        for dom in &cfg.mesh_domains {
            if let Some(suf) = mesh_domain_to_suffix(dom) {
                let target = if suf == "et.net" || suf.ends_with(".et.net") {
                    OVERLAY_OUTBOUND_NAME
                } else {
                    "DIRECT"
                };
                rules.push(format!("DOMAIN-SUFFIX,{},{}", suf, target));
            }
        }
    } else {
        for proc_name in [
            "easytier-core.exe",
            "easytier-gui.exe",
            "tailscaled.exe",
            "tailscale-ipn.exe",
        ] {
            rules.push(format!("PROCESS-NAME,{},DIRECT", proc_name));
        }
        for cidr in &cfg.virtual_cidrs {
            if let Ok((ip, _, norm)) = parse_strict_cidr(cidr) {
                let kind = if ip.is_ipv6() { "IP-CIDR6" } else { "IP-CIDR" };
                rules.push(format!("{},{},DIRECT,no-resolve", kind, norm));
            }
        }
        for dom in &cfg.mesh_domains {
            if let Some(suf) = mesh_domain_to_suffix(dom) {
                rules.push(format!("DOMAIN-SUFFIX,{},DIRECT", suf));
            }
        }
    }
    rules
}

fn ip_in_cidr(ip: IpAddr, net: IpAddr, prefix: u8) -> bool {
    match (ip, net) {
        (IpAddr::V4(a), IpAddr::V4(b)) => {
            if prefix == 0 {
                return true;
            }
            if prefix > 32 {
                return false;
            }
            let mask = u32::MAX << (32 - prefix);
            (u32::from(a) & mask) == (u32::from(b) & mask)
        }
        (IpAddr::V6(a), IpAddr::V6(b)) => {
            if prefix == 0 {
                return true;
            }
            if prefix > 128 {
                return false;
            }
            let mask = u128::MAX << (128 - prefix);
            (u128::from(a) & mask) == (u128::from(b) & mask)
        }
        _ => false,
    }
}

pub fn is_allowed_overlay_ping_ip(ip: IpAddr, cfg: &OverlayMeshConfig) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if o[0] == 127 || o[0] == 0 || o[0] >= 224 || (o[0] == 169 && o[1] == 254) {
                return false;
            }
            if (o[0] == 100 && (64..=127).contains(&o[1]))
                || o[0] == 10
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
            {
                return true;
            }
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_allowed_overlay_ping_ip(IpAddr::V4(mapped), cfg);
            }
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unicast_link_local()
            {
                return false;
            }
            let seg = v6.segments();
            if seg[0] == 0xfd7a && seg[1] == 0x115c && seg[2] == 0xa1e0 {
                return true;
            }
        }
    }
    cfg.virtual_cidrs.iter().any(|c| {
        parse_strict_cidr(c)
            .map(|(net, pfx, _)| ip_in_cidr(ip, net, pfx))
            .unwrap_or(false)
    })
}

pub async fn ping_overlay_peer(host: &str, port: u16, cfg: &OverlayMeshConfig) -> Result<u64, String> {
    if port == 0 {
        return Err("探测端口必须为 1–65535".to_string());
    }
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    let ip: IpAddr = trimmed
        .parse()
        .map_err(|_| format!("组网测速仅支持 IPv4/IPv6 字面量地址: {}", host))?;
    if !is_allowed_overlay_ping_ip(ip, cfg) {
        return Err(format!(
            "安全限制：仅允许探测 CGNAT / RFC1918 / Tailscale ULA 或已配置虚拟网段内的 IP（已拒绝 {}）",
            ip
        ));
    }
    let addr = SocketAddr::new(ip, port);
    let start = Instant::now();
    match tokio::time::timeout(PING_TIMEOUT, TcpStream::connect(addr)).await {
        Ok(Ok(_stream)) => Ok(start.elapsed().as_millis().max(1) as u64),
        Ok(Err(e)) => Err(format!("连接 {} 失败: {}", addr, e)),
        Err(_) => Err(format!("连接 {} 超时（{}s）", addr, PING_TIMEOUT.as_secs())),
    }
}

fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn discover_easytier_binary(base: &Path, configured: &str) -> Option<PathBuf> {
    let cfg_trim = configured.trim();
    if !cfg_trim.is_empty() {
        let p = PathBuf::from(cfg_trim);
        return if p.is_file() { Some(p) } else { None };
    }
    let managed = base.join("bin").join("easytier-core.exe");
    if managed.is_file() {
        return Some(managed);
    }
    if let Some(p) = find_in_path("easytier-core.exe") {
        return Some(p);
    }
    if let Some(pf) = std::env::var_os("ProgramFiles") {
        let p = PathBuf::from(pf).join("EasyTier").join("easytier-core.exe");
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let p = PathBuf::from(local)
            .join("Programs")
            .join("EasyTier")
            .join("easytier-core.exe");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn discover_tailscale_binary() -> Option<PathBuf> {
    if let Some(p) = find_in_path("tailscale.exe") {
        return Some(p);
    }
    if let Some(pf) = std::env::var_os("ProgramFiles") {
        let candidate = PathBuf::from(pf).join("Tailscale").join("tailscale.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn read_tailscale_peers(tailscale_bin: &Path) -> Vec<OverlayPeerItem> {
    let mut cmd = Command::new(tailscale_bin);
    cmd.args(["status", "--json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else {
        return Vec::new();
    };
    assign_child_to_kill_on_close_job(&child);
    let stdout_pipe = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout_pipe {
            let _ = r.by_ref().take(1024 * 1024).read_to_end(&mut buf);
            let mut sink = [0u8; 4096];
            while r.read(&mut sink).unwrap_or(0) > 0 {}
        }
        buf
    });
    let deadline = Instant::now() + TAILSCALE_STATUS_TIMEOUT;
    let ok = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let bytes = reader.join().unwrap_or_default();
    if !ok || bytes.is_empty() {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Some(peers_map) = val.get("Peer").and_then(|v| v.as_object()) {
        for (id, p) in peers_map.iter().take(64) {
            let hostname = p
                .get("HostName")
                .and_then(|v| v.as_str())
                .unwrap_or("tailscale-peer")
                .to_string();
            let virtual_ip = p
                .get("TailscaleIPs")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let online = p.get("Online").and_then(|v| v.as_bool()).unwrap_or(false);
            let relay = p
                .get("Relay")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|r| format!("DERP {}", r))
                .unwrap_or_else(|| "直连 P2P".to_string());
            if !virtual_ip.is_empty() {
                out.push(OverlayPeerItem {
                    id: id.chars().take(24).collect(),
                    hostname,
                    virtual_ip,
                    provider: "tailscale".to_string(),
                    online,
                    relay_or_direct: relay,
                    last_ping_ms: None,
                });
            }
        }
    }
    out
}

pub struct OverlayMeshManager {
    lifecycle_lock: tokio::sync::Mutex<()>,
    stop_gen: std::sync::atomic::AtomicU64,
    child: Mutex<Option<Child>>,
    active_spec: Mutex<Option<(PathBuf, Vec<String>)>>,
    last_error: Mutex<Option<String>>,
}

impl Default for OverlayMeshManager {
    fn default() -> Self {
        Self {
            lifecycle_lock: tokio::sync::Mutex::new(()),
            stop_gen: std::sync::atomic::AtomicU64::new(0),
            child: Mutex::new(None),
            active_spec: Mutex::new(None),
            last_error: Mutex::new(None),
        }
    }
}

impl Drop for OverlayMeshManager {
    fn drop(&mut self) {
        self.stop();
    }
}

impl OverlayMeshManager {
    fn reap_and_pid(&self) -> (bool, Option<u32>) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(ch) = guard.as_mut() {
                match ch.try_wait() {
                    Ok(None) => return (true, Some(ch.id())),
                    _ => {
                        *guard = None;
                    }
                }
            }
        }
        (false, None)
    }

    fn kill_and_wait_bounded(mut ch: Child, timeout: Duration) {
        let _ = ch.kill();
        let deadline = Instant::now() + timeout;
        loop {
            match ch.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Ok(None) => break,
            }
        }
    }

    pub fn stop(&self) {
        self.stop_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let taken = self.child.lock().ok().and_then(|mut g| g.take());
        if let Some(ch) = taken {
            Self::kill_and_wait_bounded(ch, Duration::from_secs(5));
        }
        if let Ok(mut spec) = self.active_spec.lock() {
            *spec = None;
        }
    }

    pub async fn reconcile(&self, base: &Path, cfg: &OverlayMeshConfig) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;
        let should_run = cfg.enabled
            && cfg.mode == "single_tun_userspace"
            && cfg.managed_easytier_enabled;
        if !should_run {
            self.stop();
            if let Ok(mut e) = self.last_error.lock() {
                *e = None;
            }
            return Ok(());
        }

        // Validate binary and CLI arguments BEFORE stopping an already-running managed child.
        let Some(bin) = discover_easytier_binary(base, &cfg.easytier_binary_path) else {
            let msg = if !cfg.easytier_binary_path.trim().is_empty() {
                format!("指定的 easytier-core.exe 不存在: {}", cfg.easytier_binary_path.trim())
            } else {
                "未找到 easytier-core.exe，请先在配置中指定路径或放置到数据目录 bin/easytier-core.exe".to_string()
            };
            if let Ok(mut e) = self.last_error.lock() {
                *e = Some(msg.clone());
            }
            return Err(msg);
        };
        if crate::service_ipc::has_reparse_point_in_ancestry(&bin) {
            let msg = format!("拒绝启动包含符号链接或重解析点的组网程序: {}", bin.display());
            if let Ok(mut e) = self.last_error.lock() {
                *e = Some(msg.clone());
            }
            return Err(msg);
        }

        let (args, _preview) = build_easytier_cli_args(cfg).map_err(|msg| {
            if let Ok(mut e) = self.last_error.lock() {
                *e = Some(msg.clone());
            }
            msg
        })?;

        let (running, _) = self.reap_and_pid();
        let spec_matches = self
            .active_spec
            .lock()
            .ok()
            .and_then(|s| s.clone())
            .is_some_and(|(cur_bin, cur_args)| cur_bin == bin && cur_args == args);
        if running && spec_matches {
            if let Ok(mut err) = self.last_error.lock() {
                *err = None;
            }
            return Ok(());
        }

        self.stop();
        let expected_gen = self.stop_gen.load(std::sync::atomic::Ordering::SeqCst);

        let mut cmd = Command::new(&bin);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| {
            let msg = format!("启动托管 easytier-core 失败 ({}): {}", bin.display(), e);
            if let Ok(mut err) = self.last_error.lock() {
                *err = Some(msg.clone());
            }
            msg
        })?;
        assign_child_to_kill_on_close_job(&child);
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Ok(Some(exit_status)) = child.try_wait() {
            let msg = format!(
                "托管 easytier-core 启动后立即退出（状态码: {}）",
                exit_status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "未知".to_string())
            );
            if let Ok(mut err) = self.last_error.lock() {
                *err = Some(msg.clone());
            }
            return Err(msg);
        }
        let stale = match self.child.lock() {
            Ok(mut guard) => {
                if self.stop_gen.load(std::sync::atomic::Ordering::SeqCst) != expected_gen {
                    true
                } else {
                    *guard = Some(child);
                    return {
                        if let Ok(mut spec) = self.active_spec.lock() {
                            *spec = Some((bin, args));
                        }
                        if let Ok(mut err) = self.last_error.lock() {
                            *err = None;
                        }
                        Ok(())
                    };
                }
            }
            Err(_) => true,
        };
        if stale {
            Self::kill_and_wait_bounded(child, Duration::from_secs(5));
        }
        Ok(())
    }

    pub fn snapshot(&self, base: &Path) -> OverlayMeshSnapshot {
        let cfg = load_overlay_mesh_config(base);
        let nics = collect_physical_nic_counters();
        let mut detected_easytier_nics = Vec::new();
        let mut detected_tailscale_nics = Vec::new();
        for n in &nics {
            let lower = n.alias.to_ascii_lowercase();
            let desc_lower = n.description.to_ascii_lowercase();
            if lower.starts_with("et_") || lower.contains("easytier") || desc_lower.contains("easytier") {
                detected_easytier_nics.push(n.alias.clone());
            } else if lower.contains("tailscale") || desc_lower.contains("tailscale") {
                detected_tailscale_nics.push(n.alias.clone());
            }
        }

        let mut sys = sysinfo::System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        let mut external_easytier_running = false;
        let mut external_tailscale_running = false;
        let (managed_running, managed_pid) = self.reap_and_pid();
        for (pid, proc_info) in sys.processes() {
            let pname = proc_info.name().to_string_lossy().to_ascii_lowercase();
            if EASYTIER_PROCESSES.iter().any(|k| *k == pname) {
                if managed_pid != Some(pid.as_u32()) {
                    external_easytier_running = true;
                }
            }
            if TAILSCALE_PROCESSES.iter().any(|k| *k == pname) {
                external_tailscale_running = true;
            }
        }

        let et_bin = discover_easytier_binary(base, &cfg.easytier_binary_path);
        let ts_bin = discover_tailscale_binary();
        let mut peers = Vec::new();
        if let Some(ref ts) = ts_bin {
            if external_tailscale_running {
                peers.extend(read_tailscale_peers(ts));
            }
        }
        for nic_alias in &detected_easytier_nics {
            peers.push(OverlayPeerItem {
                id: format!("et-nic-{}", nic_alias),
                hostname: format!("EasyTier 适配器 ({})", nic_alias),
                virtual_ip: cfg
                    .easytier_ipv4
                    .split('/')
                    .next()
                    .unwrap_or("")
                    .to_string(),
                provider: "easytier".to_string(),
                online: true,
                relay_or_direct: "外部网卡共存".to_string(),
                last_ping_ms: None,
            });
        }

        let cli_preview = build_easytier_cli_args(&cfg)
            .map(|(_, p)| p)
            .unwrap_or_default();
        let firewall_loopback_command = build_mode_a_firewall_command(cfg.easytier_socks5_port);
        let windows_network_profile = detect_windows_network_profile();
        let last_error = self.last_error.lock().ok().and_then(|g| g.clone());

        OverlayMeshSnapshot {
            injected_rules_preview: preview_overlay_yaml_rules(&cfg),
            config: cfg,
            detected_easytier_nics,
            detected_tailscale_nics,
            external_easytier_running,
            external_tailscale_running,
            detected_easytier_bin: et_bin.map(|p| p.display().to_string()),
            detected_tailscale_bin: ts_bin.map(|p| p.display().to_string()),
            managed_easytier_running: managed_running,
            managed_easytier_pid: managed_pid,
            cli_preview,
            socks5_bind_warning: SOCKS5_BIND_WARNING.to_string(),
            windows_network_profile,
            firewall_loopback_command,
            peers,
            last_error,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_builder_uses_port_only_socks5_and_redacts_secret() {
        let cfg = OverlayMeshConfig {
            enabled: true,
            mode: "single_tun_userspace".to_string(),
            easytier_socks5_port: 17902,
            easytier_ipv4: "10.144.144.2".to_string(),
            easytier_network_name: "my-mesh".to_string(),
            easytier_network_secret: "super-secret-value".to_string(),
            easytier_peers: vec!["tcp://public.example.com:11010".to_string()],
            ..Default::default()
        };
        let (args, preview) = build_easytier_cli_args(&cfg).unwrap();
        let socks_idx = args.iter().position(|a| a == "--socks5").unwrap();
        assert_eq!(args[socks_idx + 1], "17902");
        assert!(!args[socks_idx + 1].contains(':'));
        assert!(args.contains(&"--no-tun".to_string()));
        assert!(preview.contains("--network-secret ***"));
        assert!(!preview.contains("super-secret-value"));
    }

    #[test]
    fn validators_block_rule_injection_flag_injection_and_loopback() {
        assert!(parse_strict_cidr("100.64.0.0/10").is_ok());
        assert!(parse_strict_cidr("fd7a:115c:a1e0::/48").is_ok());
        assert!(parse_strict_cidr("10.0.0.0/8,DIRECT\nMATCH,DIRECT").is_err());
        assert!(parse_strict_cidr("127.0.0.0/8").is_err());
        assert!(parse_strict_cidr("0.0.0.0/0").is_err());
        assert!(validate_mesh_domain("+.ts.net").is_ok());
        assert!(validate_mesh_domain("+.ts.net,DIRECT").is_err());

        let mut cfg = OverlayMeshConfig::default();
        cfg.easytier_network_name = "--evil-flag".to_string();
        assert!(validate_overlay_mesh_config(&cfg, &AppSettings::default(), None, None, &[]).is_err());

        cfg.easytier_network_name = "ok".to_string();
        cfg.easytier_peers = vec!["file:///C:/Windows/System32".to_string()];
        assert!(validate_overlay_mesh_config(&cfg, &AppSettings::default(), None, None, &[]).is_err());
    }

    #[test]
    fn peer_ping_guard_allows_mesh_and_blocks_loopback_and_public() {
        let cfg = OverlayMeshConfig::default();
        assert!(is_allowed_overlay_ping_ip("100.64.1.2".parse().unwrap(), &cfg));
        assert!(is_allowed_overlay_ping_ip("10.144.144.5".parse().unwrap(), &cfg));
        assert!(is_allowed_overlay_ping_ip("fd7a:115c:a1e0::1".parse().unwrap(), &cfg));
        assert!(!is_allowed_overlay_ping_ip("fe80::1".parse().unwrap(), &cfg));
        assert!(!is_allowed_overlay_ping_ip("127.0.0.1".parse().unwrap(), &cfg));
        assert!(!is_allowed_overlay_ping_ip("::1".parse().unwrap(), &cfg));
        assert!(!is_allowed_overlay_ping_ip("169.254.169.254".parse().unwrap(), &cfg));
        assert!(!is_allowed_overlay_ping_ip("8.8.8.8".parse().unwrap(), &cfg));

        assert!(is_tailscale_cidr("100.100.100.100/32"));
        assert!(is_tailscale_cidr("100.88.1.2/32"));
        assert!(!is_tailscale_cidr("100.64.0.0/8"));
        assert!(is_tailscale_cidr("fd7a:115c:a1e0::/48"));
        assert!(!is_tailscale_cidr("fd7a::/32"));
        assert!(parse_strict_cidr("fe80::1/64").is_err());
        let mut bad_cli = OverlayMeshConfig::default();
        bad_cli.easytier_network_name = "--inject".to_string();
        assert!(build_easytier_cli_args(&bad_cli).is_err());
        let mut bad_secret = OverlayMeshConfig::default();
        bad_secret.easytier_network_secret = " --evil".to_string();
        assert!(build_easytier_cli_args(&bad_secret).is_err());
    }

    #[test]
    fn firewall_command_sanitizes_port_and_network_profile_is_known_enum() {
        let cmd = build_mode_a_firewall_command(18902);
        assert!(cmd.contains("delete rule"));
        assert!(!cmd.contains(" & "));
        assert!(!cmd.contains(">nul"));
        assert!(cmd.contains("localport=18902"));
        assert!(cmd.contains("protocol=TCP"));
        assert!(cmd.contains("protocol=UDP"));
        assert!(cmd.contains("remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255"));
        assert!(cmd.contains("remoteip=::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"));
        assert!(build_mode_a_firewall_command(80).contains(&format!("localport={}", DEFAULT_OVERLAY_SOCKS5_PORT)));
        let profile = detect_windows_network_profile();
        assert!(matches!(profile.as_str(), "public" | "private" | "domain" | "unknown"));
    }
}
