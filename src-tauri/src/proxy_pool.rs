use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::time::Duration;

use serde_yaml::{Mapping, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::models::{AppSettings, ProxyPoolConfig, ProxyPoolEntry};
use crate::storage::{atomic_write_str, read_json_or_default};

pub const PROXY_POOL_FILE: &str = "proxy-pool.json";

pub fn load_proxy_pool(base: &Path) -> ProxyPoolConfig {
    let path = base.join(PROXY_POOL_FILE);
    read_json_or_default(&path)
}

pub fn save_proxy_pool(base: &Path, cfg: &ProxyPoolConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("序列化代理池配置失败: {}", e))?;
    atomic_write_str(&base.join(PROXY_POOL_FILE), &json)
}

pub fn validate_proxy_pool_config(
    cfg: &ProxyPoolConfig,
    settings: &AppSettings,
    reserved_extra: &[u16],
) -> Result<(), String> {
    if cfg.start_port < 1024 {
        return Err("代理池起始端口必须在 1024 - 65535 之间".to_string());
    }
    if !matches!(cfg.protocol.as_str(), "mixed" | "socks5" | "http") {
        return Err("代理池协议仅支持 mixed / socks5 / http".to_string());
    }
    if !matches!(cfg.listen_host.as_str(), "127.0.0.1" | "0.0.0.0") {
        return Err("监听地址仅支持 127.0.0.1 或 0.0.0.0".to_string());
    }
    if cfg.auth_user.chars().any(|c| c.is_control())
        || cfg.auth_pass.chars().any(|c| c.is_control())
    {
        return Err("代理池鉴权账号或密码不允许包含控制字符".to_string());
    }
    if cfg.listen_host == "0.0.0.0"
        && (cfg.auth_user.trim().is_empty() || cfg.auth_pass.is_empty())
    {
        return Err("开启局域网监听 (0.0.0.0) 时必须设置代理池鉴权账号与密码".to_string());
    }
    let mut reserved: HashSet<u16> =
        HashSet::from([settings.mixed_port, settings.controller_port, 7890, 7891, 7897]);
    if settings.effective_system_proxy_mode() == "pac" && settings.pac_port >= 1024 {
        reserved.insert(settings.pac_port);
    }
    for &p in reserved_extra {
        reserved.insert(p);
    }
    let mut seen_ports = HashSet::new();
    for entry in &cfg.entries {
        crate::storage::validate_safe_id(&entry.id)?;
        if entry.port < 1024 {
            return Err(format!("端口 {} 非法，必须在 1024 - 65535 之间", entry.port));
        }
        if entry.proxy_name.trim().is_empty() {
            return Err(format!("端口 {} 未绑定节点名称", entry.port));
        }
        if entry.proxy_name.chars().any(|c| c.is_control())
            || entry.remark.chars().any(|c| c.is_control())
        {
            return Err(format!("端口 {} 的节点名称或备注不允许包含控制字符", entry.port));
        }
        if reserved.contains(&entry.port) {
            return Err(format!(
                "代理池端口 :{} 与主核心/外部代理或限速端口冲突，请更换起始端口",
                entry.port
            ));
        }
        if !seen_ports.insert(entry.port) {
            return Err(format!("代理池存在重复端口 :{}", entry.port));
        }
    }
    Ok(())
}

pub fn build_batch_pool_entries(
    existing: &[ProxyPoolEntry],
    proxy_names: &[String],
    start_port: u16,
    reserved_ports: &HashSet<u16>,
) -> Result<Vec<ProxyPoolEntry>, String> {
    let mut used_ports: HashSet<u16> = reserved_ports.clone();
    let mut used_nodes: HashSet<String> = HashSet::new();
    for e in existing {
        used_ports.insert(e.port);
        used_nodes.insert(e.proxy_name.clone());
    }
    let mut out = existing.to_vec();
    let mut next_port = start_port.max(1024);

    for raw_name in proxy_names {
        let name = raw_name.trim();
        if name.is_empty()
            || matches!(
                name.to_ascii_uppercase().as_str(),
                "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
            )
        {
            continue;
        }
        if !used_nodes.insert(name.to_string()) {
            continue;
        }
        while used_ports.contains(&next_port) {
            next_port = next_port
                .checked_add(1)
                .ok_or_else(|| "代理池可用端口已耗尽".to_string())?;
        }
        used_ports.insert(next_port);
        out.push(ProxyPoolEntry {
            id: Uuid::new_v4().simple().to_string(),
            port: next_port,
            proxy_name: name.to_string(),
            enabled: true,
            remark: String::new(),
            last_delay_ms: None,
            last_exit_ip: None,
            checked_at: None,
        });
        next_port = next_port.saturating_add(1);
    }
    Ok(out)
}

pub fn build_pool_listener_values(cfg: &ProxyPoolConfig) -> Vec<Value> {
    if !cfg.enabled {
        return Vec::new();
    }
    let mihomo_type = match cfg.protocol.as_str() {
        "socks5" => "socks",
        "http" => "http",
        _ => "mixed",
    };
    let has_auth = !cfg.auth_user.trim().is_empty() && !cfg.auth_pass.is_empty();

    let mut out = Vec::new();
    for entry in &cfg.entries {
        if !entry.enabled || entry.port < 1024 || entry.proxy_name.trim().is_empty() {
            continue;
        }
        let mut m = Mapping::new();
        m.insert(
            Value::String("name".into()),
            Value::String(format!("_sx_pool_{}", entry.port)),
        );
        m.insert(
            Value::String("type".into()),
            Value::String(mihomo_type.into()),
        );
        m.insert(
            Value::String("port".into()),
            Value::Number(entry.port.into()),
        );
        m.insert(
            Value::String("listen".into()),
            Value::String(cfg.listen_host.clone()),
        );
        m.insert(
            Value::String("proxy".into()),
            Value::String(entry.proxy_name.clone()),
        );
        if has_auth {
            let mut u = Mapping::new();
            u.insert(
                Value::String("username".into()),
                Value::String(cfg.auth_user.trim().to_string()),
            );
            u.insert(
                Value::String("password".into()),
                Value::String(cfg.auth_pass.clone()),
            );
            m.insert(
                Value::String("users".into()),
                Value::Sequence(vec![Value::Mapping(u)]),
            );
        }
        out.push(Value::Mapping(m));
    }
    out
}

fn parse_connect_authority(raw: &str) -> Option<(String, u16)> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = after.strip_prefix(':')?.parse::<u16>().ok()?;
        if host.is_empty() || port == 0 || host.parse::<Ipv6Addr>().is_err() {
            return None;
        }
        return Some((host.to_string(), port));
    }
    let (host, port_str) = trimmed.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    if host.is_empty() || port == 0 || host.contains(':') {
        return None;
    }
    Some((host.to_string(), port))
}

async fn dial_socks5_with_optional_auth(
    socks_port: u16,
    target_host: &str,
    target_port: u16,
    auth_user: &str,
    auth_pass: &str,
) -> Result<TcpStream, String> {
    let auth_user = auth_user.trim();
    let mut s = TcpStream::connect(("127.0.0.1", socks_port))
        .await
        .map_err(|e| format!("连接 SOCKS5 端口 :{} 失败: {}", socks_port, e))?;
    let has_auth = !auth_user.is_empty() && !auth_pass.is_empty();
    if has_auth {
        s.write_all(&[0x05, 0x02, 0x00, 0x02])
            .await
            .map_err(|e| format!("SOCKS5 握手发送失败: {}", e))?;
    } else {
        s.write_all(&[0x05, 0x01, 0x00])
            .await
            .map_err(|e| format!("SOCKS5 握手发送失败: {}", e))?;
    }
    let mut method_resp = [0u8; 2];
    s.read_exact(&mut method_resp)
        .await
        .map_err(|e| format!("SOCKS5 握手响应失败: {}", e))?;
    if method_resp[0] != 0x05 {
        return Err("目标端口不是有效 SOCKS5 服务".to_string());
    }
    match method_resp[1] {
        0x00 => {}
        0x02 => {
            if !has_auth {
                return Err("SOCKS5 服务要求账号密码鉴权".to_string());
            }
            let u = auth_user.as_bytes();
            let p = auth_pass.as_bytes();
            if u.len() > 255 || p.len() > 255 {
                return Err("SOCKS5 账号或密码过长".to_string());
            }
            let mut auth_req = Vec::with_capacity(3 + u.len() + p.len());
            auth_req.push(0x01);
            auth_req.push(u.len() as u8);
            auth_req.extend_from_slice(u);
            auth_req.push(p.len() as u8);
            auth_req.extend_from_slice(p);
            s.write_all(&auth_req)
                .await
                .map_err(|e| format!("SOCKS5 鉴权发送失败: {}", e))?;
            let mut auth_resp = [0u8; 2];
            s.read_exact(&mut auth_resp)
                .await
                .map_err(|e| format!("SOCKS5 鉴权响应失败: {}", e))?;
            if auth_resp[0] != 0x01 || auth_resp[1] != 0x00 {
                return Err("SOCKS5 鉴权失败".to_string());
            }
        }
        _ => return Err("SOCKS5 服务不支持当前认证方式".to_string()),
    }

    let host_bytes = target_host.as_bytes();
    if host_bytes.len() > 255 {
        return Err("目标域名过长".to_string());
    }
    let mut req = Vec::with_capacity(7 + host_bytes.len());
    req.extend_from_slice(&[0x05, 0x01, 0x00]);
    if let Ok(v4) = target_host.parse::<Ipv4Addr>() {
        req.push(0x01);
        req.extend_from_slice(&v4.octets());
    } else if let Ok(v6) = target_host.parse::<Ipv6Addr>() {
        req.push(0x04);
        req.extend_from_slice(&v6.octets());
    } else {
        req.push(0x03);
        req.push(host_bytes.len() as u8);
        req.extend_from_slice(host_bytes);
    }
    req.extend_from_slice(&target_port.to_be_bytes());
    s.write_all(&req)
        .await
        .map_err(|e| format!("SOCKS5 CONNECT 发送失败: {}", e))?;

    let mut hdr = [0u8; 4];
    s.read_exact(&mut hdr)
        .await
        .map_err(|e| format!("SOCKS5 CONNECT 响应失败: {}", e))?;
    if hdr[0] != 0x05 {
        return Err("SOCKS5 CONNECT 响应协议版本无效".to_string());
    }
    if hdr[1] != 0x00 {
        return Err(format!("SOCKS5 CONNECT 拒绝 (code={})", hdr[1]));
    }
    match hdr[3] {
        0x01 => {
            let mut d = [0u8; 6];
            s.read_exact(&mut d)
                .await
                .map_err(|e| format!("SOCKS5 绑定地址读取失败: {}", e))?;
        }
        0x04 => {
            let mut d = [0u8; 18];
            s.read_exact(&mut d)
                .await
                .map_err(|e| format!("SOCKS5 绑定地址读取失败: {}", e))?;
        }
        0x03 => {
            let mut l = [0u8; 1];
            s.read_exact(&mut l)
                .await
                .map_err(|e| format!("SOCKS5 绑定地址长度读取失败: {}", e))?;
            let mut d = vec![0u8; l[0] as usize + 2];
            s.read_exact(&mut d)
                .await
                .map_err(|e| format!("SOCKS5 绑定地址读取失败: {}", e))?;
        }
        _ => return Err("SOCKS5 响应地址类型无效".to_string()),
    }
    Ok(s)
}

async fn handle_http_connect_bridge(
    mut client: TcpStream,
    socks_port: u16,
    auth_user: String,
    auth_pass: String,
) {
    let read_res = tokio::time::timeout(Duration::from_secs(5), async {
        let mut buf = Vec::with_capacity(1024);
        let mut tmp = [0u8; 1024];
        loop {
            let n = client.read(&mut tmp).await?;
            if n == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "eof",
                ));
            }
            buf.extend_from_slice(&tmp[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
            if buf.len() >= 8192 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "header too large",
                ));
            }
        }
        Ok::<Vec<u8>, std::io::Error>(buf)
    })
    .await;

    let Ok(Ok(raw)) = read_res else {
        return;
    };
    let head = String::from_utf8_lossy(&raw);
    let Some(first_line) = head.lines().next() else {
        return;
    };
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let authority = parts.next().unwrap_or("");
    if !method.eq_ignore_ascii_case("CONNECT") {
        let _ = client
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }
    let Some((host, port)) = parse_connect_authority(authority) else {
        let _ = client
            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };

    let upstream = tokio::time::timeout(
        Duration::from_secs(10),
        dial_socks5_with_optional_auth(socks_port, &host, port, &auth_user, &auth_pass),
    )
    .await;
    let Ok(Ok(mut remote)) = upstream else {
        let _ = client
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };

    if client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .is_err()
    {
        return;
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::io::copy_bidirectional(&mut client, &mut remote),
    )
    .await;
}

/// Starts a short-lived loopback HTTP CONNECT -> SOCKS5 bridge so `reqwest` (without the `socks`
/// crate feature) can probe SOCKS5 proxy-pool entries with optional RFC 1929 authentication.
pub async fn start_ephemeral_socks5_http_bridge(
    socks_port: u16,
    auth_user: String,
    auth_pass: String,
) -> Result<(u16, oneshot::Sender<()>), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("启动 SOCKS5 探测桥接失败: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取 SOCKS5 探测桥接端口失败: {}", e))?
        .port();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let expires = tokio::time::sleep(Duration::from_secs(30));
        tokio::pin!(expires);
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                _ = &mut expires => break,
                res = listener.accept() => {
                    let Ok((stream, _)) = res else {
                        break;
                    };
                    let u = auth_user.clone();
                    let p = auth_pass.clone();
                    tokio::spawn(handle_http_connect_bridge(stream, socks_port, u, p));
                }
            }
        }
    });
    Ok((port, shutdown_tx))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_port_collisions_and_builds_listeners() {
        let settings = AppSettings::default();
        let mut cfg = ProxyPoolConfig::default();
        cfg.enabled = true;
        cfg.protocol = "socks5".into();
        cfg.auth_user = "u1".into();
        cfg.auth_pass = "p1".into();

        // Collision with 7890 must fail
        cfg.entries.push(ProxyPoolEntry {
            id: "a".into(),
            port: 7890,
            proxy_name: "SG-1".into(),
            enabled: true,
            remark: String::new(),
            last_delay_ms: None,
            last_exit_ip: None,
            checked_at: None,
        });
        assert!(validate_proxy_pool_config(&cfg, &settings, &[]).is_err());

        // Safe consecutive ports build listeners cleanly
        cfg.entries.clear();
        let reserved = HashSet::from([7890u16, 7891, settings.mixed_port, settings.controller_port]);
        cfg.entries = build_batch_pool_entries(
            &[],
            &["SG-1".into(), "JP-2".into(), "DIRECT".into()],
            20101,
            &reserved,
        )
        .unwrap();
        assert_eq!(cfg.entries.len(), 2);
        assert_eq!(cfg.entries[0].port, 20101);
        assert_eq!(cfg.entries[1].port, 20102);
        assert!(validate_proxy_pool_config(&cfg, &settings, &[]).is_ok());

        let listeners = build_pool_listener_values(&cfg);
        assert_eq!(listeners.len(), 2);
        assert_eq!(listeners[0]["type"].as_str(), Some("socks"));
        assert_eq!(listeners[0]["users"][0]["username"].as_str(), Some("u1"));
    }

    #[tokio::test]
    async fn socks5_http_bridge_supports_rfc1929_auth_and_tunnels_bytes() {
        // Echo target server
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = echo_listener.accept().await {
                let mut b = [0u8; 4];
                if s.read_exact(&mut b).await.is_ok() {
                    let _ = s.write_all(&b).await;
                }
            }
        });

        // Mock SOCKS5 server requiring RFC 1929 auth ("u1" / "p1")
        let socks_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socks_port = socks_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut c, _) = socks_listener.accept().await.unwrap();
            let mut g = [0u8; 2];
            c.read_exact(&mut g).await.unwrap();
            let mut methods = vec![0u8; g[1] as usize];
            c.read_exact(&mut methods).await.unwrap();
            assert!(methods.contains(&0x02));
            c.write_all(&[0x05, 0x02]).await.unwrap();

            let mut ah = [0u8; 2];
            c.read_exact(&mut ah).await.unwrap();
            let mut u = vec![0u8; ah[1] as usize];
            c.read_exact(&mut u).await.unwrap();
            let mut pl = [0u8; 1];
            c.read_exact(&mut pl).await.unwrap();
            let mut p = vec![0u8; pl[0] as usize];
            c.read_exact(&mut p).await.unwrap();
            assert_eq!(u, b"u1");
            assert_eq!(p, b"p1");
            c.write_all(&[0x01, 0x00]).await.unwrap();

            let mut req = [0u8; 4];
            c.read_exact(&mut req).await.unwrap();
            assert_eq!(req[3], 0x01);
            let mut ip = [0u8; 4];
            c.read_exact(&mut ip).await.unwrap();
            let mut pb = [0u8; 2];
            c.read_exact(&mut pb).await.unwrap();
            let target_port = u16::from_be_bytes(pb);
            assert_eq!(target_port, echo_port);
            let mut remote = TcpStream::connect(("127.0.0.1", target_port)).await.unwrap();
            c.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            let _ = tokio::io::copy_bidirectional(&mut c, &mut remote).await;
        });

        let (bridge_port, _stop) =
            start_ephemeral_socks5_http_bridge(socks_port, "u1".into(), "p1".into())
                .await
                .unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", bridge_port)).await.unwrap();
        client
            .write_all(format!("CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: x\r\n\r\n", echo_port).as_bytes())
            .await
            .unwrap();
        let mut resp = [0u8; 39];
        client.read_exact(&mut resp).await.unwrap();
        assert!(String::from_utf8_lossy(&resp).starts_with("HTTP/1.1 200"));
        client.write_all(b"ping").await.unwrap();
        let mut echoed = [0u8; 4];
        client.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"ping");
    }
}
