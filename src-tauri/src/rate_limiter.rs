use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener as StdTcpListener};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::models::{AppProxyRule, RouteTarget};
use crate::socks5_udp::{
    bind_loopback_udp_matching, encode_socks5_udp_datagram, is_transient_udp_recv_err,
    parse_socks5_udp_datagram, resolve_safe_udp_target_cached, socks5_upstream_udp_associate,
    Socks5UdpAddr, MAX_SOCKS5_UDP_DATAGRAM_BYTES,
};

const MIN_BURST_BYTES: f64 = 16_384.0;
const MAX_SLEEP_SLICE: Duration = Duration::from_millis(25);
const COPY_BUF_SIZE: usize = 8192;
const UDP_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimitPorts {
    pub short_id: String,
    pub relay_port: u16,
    pub upstream_port: Option<u16>,
    pub target_outbound: String,
    pub upload_limit_kbps: u64,
    pub download_limit_kbps: u64,
}

#[derive(Debug)]
struct BucketState {
    tokens: f64,
    last_refill: Instant,
}

/// Shared async token bucket limiting aggregate bandwidth across all concurrent streams of a rule.
#[derive(Debug)]
pub struct AsyncTokenBucket {
    rate_bytes_per_sec: f64,
    capacity: f64,
    state: Mutex<BucketState>,
}

impl AsyncTokenBucket {
    pub fn new(limit_kbps: u64) -> Option<Self> {
        if limit_kbps == 0 {
            return None;
        }
        let rate = (limit_kbps as f64) * 1024.0;
        let capacity = (rate * 0.5).max(MIN_BURST_BYTES);
        Some(Self {
            rate_bytes_per_sec: rate,
            capacity,
            state: Mutex::new(BucketState {
                tokens: capacity,
                last_refill: Instant::now(),
            }),
        })
    }

    pub async fn acquire(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let mut remaining = bytes as f64;
        while remaining > 0.0 {
            let chunk = remaining.min(self.capacity);
            let wait_opt = {
                let Ok(mut st) = self.state.lock() else {
                    return;
                };
                let now = Instant::now();
                let elapsed = now.duration_since(st.last_refill).as_secs_f64();
                st.last_refill = now;
                st.tokens = (st.tokens + elapsed * self.rate_bytes_per_sec).min(self.capacity);
                if st.tokens >= chunk {
                    st.tokens -= chunk;
                    remaining -= chunk;
                    None
                } else {
                    let deficit = chunk - st.tokens;
                    let wait_secs = deficit / self.rate_bytes_per_sec;
                    Some(Duration::from_secs_f64(wait_secs).min(MAX_SLEEP_SLICE))
                }
            };
            if let Some(wait) = wait_opt {
                tokio::time::sleep(wait.max(Duration::from_millis(2))).await;
            }
        }
    }
}

fn short_rule_id(rule_id: &str) -> String {
    let mut s = String::with_capacity(12);
    for ch in rule_id.chars() {
        if ch.is_ascii_alphanumeric() {
            s.push(ch.to_ascii_lowercase());
            if s.len() >= 12 {
                break;
            }
        }
    }
    if s.is_empty() {
        "rule".to_string()
    } else {
        s
    }
}

fn pick_free_port(exclude: &[u16]) -> Result<u16, String> {
    for _ in 0..24 {
        let l = StdTcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("分配限速环回端口失败: {}", e))?;
        let p = l
            .local_addr()
            .map_err(|e| format!("读取限速环回端口失败: {}", e))?
            .port();
        drop(l);
        if p >= 1024 && !exclude.contains(&p) {
            return Ok(p);
        }
    }
    Err("未能分配可用的应用限速本地端口".to_string())
}

async fn read_socks5_request(stream: &mut TcpStream) -> Result<(u8, String, u16), String> {
    // 1. Greeting: VER, NMETHODS, METHODS
    let mut hdr = [0u8; 2];
    stream
        .read_exact(&mut hdr)
        .await
        .map_err(|e| format!("读取 SOCKS5 握手头失败: {}", e))?;
    if hdr[0] != 0x05 {
        return Err("仅支持 SOCKS5 限速中继协议".to_string());
    }
    let mut methods = vec![0u8; hdr[1] as usize];
    if !methods.is_empty() {
        stream
            .read_exact(&mut methods)
            .await
            .map_err(|e| format!("读取 SOCKS5 认证方式失败: {}", e))?;
    }
    if !methods.contains(&0x00) {
        let _ = stream.write_all(&[0x05, 0xFF]).await;
        return Err("仅支持无认证 SOCKS5 限速中继".to_string());
    }
    // Select NO AUTH (0x00)
    stream
        .write_all(&[0x05, 0x00])
        .await
        .map_err(|e| format!("回复 SOCKS5 握手失败: {}", e))?;

    // 2. Request: VER, CMD, RSV, ATYP, DST.ADDR, DST.PORT
    let mut req = [0u8; 4];
    stream
        .read_exact(&mut req)
        .await
        .map_err(|e| format!("读取 SOCKS5 请求失败: {}", e))?;
    let cmd = req[1];
    if req[0] != 0x05 || (cmd != 0x01 && cmd != 0x03) {
        let _ = stream
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return Err("限速中继仅支持 TCP CONNECT 或 UDP ASSOCIATE".to_string());
    }
    let host = match req[3] {
        0x01 => {
            let mut b = [0u8; 4];
            stream
                .read_exact(&mut b)
                .await
                .map_err(|e| format!("读取 IPv4 目标失败: {}", e))?;
            Ipv4Addr::from(b).to_string()
        }
        0x03 => {
            let mut len_b = [0u8; 1];
            stream
                .read_exact(&mut len_b)
                .await
                .map_err(|e| format!("读取域名长度失败: {}", e))?;
            let mut domain = vec![0u8; len_b[0] as usize];
            stream
                .read_exact(&mut domain)
                .await
                .map_err(|e| format!("读取目标域名失败: {}", e))?;
            String::from_utf8(domain).map_err(|_| "目标域名非有效 UTF-8".to_string())?
        }
        0x04 => {
            let mut b = [0u8; 16];
            stream
                .read_exact(&mut b)
                .await
                .map_err(|e| format!("读取 IPv6 目标失败: {}", e))?;
            Ipv6Addr::from(b).to_string()
        }
        _ => {
            let _ = stream
                .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return Err("不支持的 SOCKS5 地址类型".to_string());
        }
    };
    let mut port_b = [0u8; 2];
    stream
        .read_exact(&mut port_b)
        .await
        .map_err(|e| format!("读取目标端口失败: {}", e))?;
    let port = u16::from_be_bytes(port_b);
    Ok((cmd, host, port))
}

async fn socks5_upstream_connect(
    upstream_port: u16,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, String> {
    let mut upstream = TcpStream::connect(("127.0.0.1", upstream_port))
        .await
        .map_err(|e| format!("连接上游限速入口 :{} 失败: {}", upstream_port, e))?;
    upstream
        .write_all(&[0x05, 0x01, 0x00])
        .await
        .map_err(|e| format!("发送上游 SOCKS5 握手失败: {}", e))?;
    let mut greet_resp = [0u8; 2];
    upstream
        .read_exact(&mut greet_resp)
        .await
        .map_err(|e| format!("读取上游 SOCKS5 握手响应失败: {}", e))?;
    if greet_resp != [0x05, 0x00] {
        return Err("上游限速入口拒绝无认证 SOCKS5 连接".to_string());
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
    upstream
        .write_all(&req)
        .await
        .map_err(|e| format!("发送上游 CONNECT 请求失败: {}", e))?;

    let mut resp_hdr = [0u8; 4];
    upstream
        .read_exact(&mut resp_hdr)
        .await
        .map_err(|e| format!("读取上游 CONNECT 响应失败: {}", e))?;
    if resp_hdr[1] != 0x00 {
        return Err(format!("上游限速入口 CONNECT 失败 (code={})", resp_hdr[1]));
    }
    // Drain BND.ADDR + BND.PORT
    match resp_hdr[3] {
        0x01 => {
            let mut d = [0u8; 6];
            let _ = upstream.read_exact(&mut d).await;
        }
        0x04 => {
            let mut d = [0u8; 18];
            let _ = upstream.read_exact(&mut d).await;
        }
        0x03 => {
            let mut l = [0u8; 1];
            let _ = upstream.read_exact(&mut l).await;
            let mut d = vec![0u8; l[0] as usize + 2];
            let _ = upstream.read_exact(&mut d).await;
        }
        _ => {}
    }
    Ok(upstream)
}

fn is_loopback_target(host: &str) -> bool {
    let norm = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if norm == "localhost" || norm.ends_with(".localhost") {
        return true;
    }
    norm.parse::<IpAddr>()
        .map(crate::socks5_udp::is_loopback_ip_strict)
        .unwrap_or(false)
}

async fn pump_throttled<R, W>(
    mut reader: R,
    mut writer: W,
    bucket: Option<Arc<AsyncTokenBucket>>,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<u64>
where
    R: AsyncReadExt + Unpin,
    W: AsyncWriteExt + Unpin,
{
    let mut buf = vec![0u8; COPY_BUF_SIZE];
    let mut total = 0u64;
    loop {
        let n = tokio::select! {
            _ = shutdown.changed() => break,
            res = reader.read(&mut buf) => res?,
        };
        if n == 0 {
            break;
        }
        if let Some(ref b) = bucket {
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = b.acquire(n) => {}
            }
        }
        writer.write_all(&buf[..n]).await?;
        total = total.saturating_add(n as u64);
    }
    let _ = writer.shutdown().await;
    Ok(total)
}

async fn dial_safe_direct_target(
    host: &str,
    port: u16,
    blocked_ports: &std::collections::HashSet<u16>,
) -> Result<TcpStream, String> {
    if crate::multipath_mux::is_blocked_target_host(host, port, false, blocked_ports) {
        return Err("出于安全限制，直连限速中继禁止访问本机回环、未指定地址或保留端口".to_string());
    }
    let clean_host = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if let Ok(ip) = clean_host.parse::<std::net::IpAddr>() {
        if crate::multipath_mux::is_blocked_target_ip(ip, false) || blocked_ports.contains(&port) && ip.is_loopback() {
            return Err("出于安全限制，直连限速中继禁止访问回环或未指定 IP".to_string());
        }
        return TcpStream::connect((ip, port))
            .await
            .map_err(|e| format!("直连目标失败: {}", e));
    }
    let resolved: Vec<std::net::SocketAddr> = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((clean_host, port)),
    )
    .await
    .map_err(|_| "域名解析超时".to_string())?
    .map_err(|e| format!("域名解析失败: {}", e))?
    .collect();
    if resolved.is_empty() {
        return Err("目标域名解析为空".to_string());
    }
    for sa in &resolved {
        if crate::multipath_mux::is_blocked_target_ip(sa.ip(), false)
            || blocked_ports.contains(&sa.port()) && sa.ip().is_loopback()
        {
            return Err("出于安全限制，目标域名解析包含回环或保留地址".to_string());
        }
    }
    let mut last_err = None;
    for sa in resolved {
        match TcpStream::connect(sa).await {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = Some(e),
        }
    }
    Err(format!(
        "直连目标失败: {}",
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "无法建立连接".to_string())
    ))
}

#[allow(clippy::too_many_arguments)]
async fn handle_udp_associate(
    mut client: TcpStream,
    relay_port: u16,
    upstream_port: Option<u16>,
    blocked_ports: Arc<std::collections::HashSet<u16>>,
    up_bucket: Option<Arc<AsyncTokenBucket>>,
    down_bucket: Option<Arc<AsyncTokenBucket>>,
    mut shutdown: watch::Receiver<bool>,
    allow_loopback_for_test: bool,
) {
    let Ok(client_udp) = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await else {
        let _ = client
            .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    };
    let client_udp = Arc::new(client_udp);
    let Ok(local_addr) = client_udp.local_addr() else {
        let _ = client
            .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    };
    let port_bytes = local_addr.port().to_be_bytes();
    let reply = [
        0x05,
        0x00,
        0x00,
        0x01,
        127,
        0,
        0,
        1,
        port_bytes[0],
        port_bytes[1],
    ];

    if let Some(up_port) = upstream_port {
        let up_res = tokio::select! {
            _ = shutdown.changed() => return,
            r = socks5_upstream_udp_associate(up_port) => r,
        };
        let Ok((mut up_ctrl, up_relay_addr)) = up_res else {
            let _ = client
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return;
        };
        let Ok(upstream_udp) = bind_loopback_udp_matching(up_relay_addr).await else {
            let _ = client
                .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return;
        };
        let upstream_udp = Arc::new(upstream_udp);
        if client.write_all(&reply).await.is_err() {
            return;
        }
        // Decoupled bounded queues avoid head-of-line blocking when upload/download buckets sleep.
        let (up_tx, mut up_rx) = tokio::sync::mpsc::channel::<(Vec<u8>, usize)>(16);
        let (down_tx, mut down_rx) = tokio::sync::mpsc::channel::<(Vec<u8>, usize, SocketAddr)>(16);
        let mut up_sd = shutdown.clone();
        let up_sock = Arc::clone(&upstream_udp);
        let up_task = tokio::spawn(async move {
            loop {
                let item = tokio::select! {
                    _ = up_sd.changed() => break,
                    v = up_rx.recv() => v,
                };
                let Some((wire, payload_len)) = item else {
                    break;
                };
                if let Some(ref b) = up_bucket {
                    tokio::select! {
                        _ = up_sd.changed() => break,
                        _ = b.acquire(payload_len) => {}
                    }
                }
                let _ = up_sock.send_to(&wire, up_relay_addr).await;
            }
        });
        let mut dn_sd = shutdown.clone();
        let dn_sock = Arc::clone(&client_udp);
        let dn_task = tokio::spawn(async move {
            loop {
                let item = tokio::select! {
                    _ = dn_sd.changed() => break,
                    v = down_rx.recv() => v,
                };
                let Some((wire, payload_len, peer)) = item else {
                    break;
                };
                if let Some(ref b) = down_bucket {
                    tokio::select! {
                        _ = dn_sd.changed() => break,
                        _ = b.acquire(payload_len) => {}
                    }
                }
                let _ = dn_sock.send_to(&wire, peer).await;
            }
        });

        let mut client_peer: Option<SocketAddr> = None;
        let mut cbuf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
        let mut ubuf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
        let mut ctrl_buf = [0u8; 64];
        let mut up_ctrl_buf = [0u8; 64];
        let idle = tokio::time::sleep(UDP_IDLE_TIMEOUT);
        tokio::pin!(idle);

        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = &mut idle => break,
                res = client.read(&mut ctrl_buf) => {
                    match res {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
                res = up_ctrl.read(&mut up_ctrl_buf) => {
                    match res {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
                res = client_udp.recv_from(&mut cbuf) => {
                    let (n, peer) = match res {
                        Ok(v) => v,
                        Err(e) if is_transient_udp_recv_err(&e) => continue,
                        Err(_) => break,
                    };
                    if !peer.ip().is_loopback() {
                        continue;
                    }
                    if let Some(locked) = client_peer {
                        if locked != peer {
                            continue;
                        }
                    }
                    let Ok(pkt) = parse_socks5_udp_datagram(&cbuf[..n]) else {
                        continue;
                    };
                    if pkt.port == 0
                        || !crate::socks5_udp::check_proxy_udp_target_allowed(
                            &pkt.addr,
                            pkt.port,
                            allow_loopback_for_test,
                            &blocked_ports,
                        )
                    {
                        continue;
                    }
                    if client_peer.is_none() {
                        client_peer = Some(peer);
                    }
                    idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                    let _ = up_tx.try_send((cbuf[..n].to_vec(), pkt.payload.len()));
                }
                res = upstream_udp.recv_from(&mut ubuf) => {
                    let (n, src) = match res {
                        Ok(v) => v,
                        Err(e) if is_transient_udp_recv_err(&e) => continue,
                        Err(_) => break,
                    };
                    if src != up_relay_addr {
                        continue;
                    }
                    let Some(peer) = client_peer else {
                        continue;
                    };
                    let Ok(pkt) = parse_socks5_udp_datagram(&ubuf[..n]) else {
                        continue;
                    };
                    idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                    let _ = down_tx.try_send((ubuf[..n].to_vec(), pkt.payload.len(), peer));
                }
            }
        }
        drop(up_tx);
        drop(down_tx);
        up_task.abort();
        dn_task.abort();
        return;
    }

    // Direct UDP mode (SSRF guarded unless allow_loopback_for_test is set inside #[cfg(test)])
    let Ok(out_v4) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await else {
        let _ = client
            .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    };
    let out_v4 = Arc::new(out_v4);
    let mut out_v6: Option<Arc<UdpSocket>> = None;
    let mut v6buf: Vec<u8> = Vec::new();
    if client.write_all(&reply).await.is_err() {
        return;
    }

    let (up_tx, mut up_rx) = tokio::sync::mpsc::channel::<(Vec<u8>, SocketAddr, Arc<UdpSocket>)>(16);
    let (down_tx, mut down_rx) = tokio::sync::mpsc::channel::<(Vec<u8>, usize, SocketAddr)>(16);
    let mut up_sd = shutdown.clone();
    let up_task = tokio::spawn(async move {
        loop {
            let item = tokio::select! {
                _ = up_sd.changed() => break,
                v = up_rx.recv() => v,
            };
            let Some((payload, dest, sock)) = item else {
                break;
            };
            if let Some(ref b) = up_bucket {
                tokio::select! {
                    _ = up_sd.changed() => break,
                    _ = b.acquire(payload.len()) => {}
                }
            }
            let _ = sock.send_to(&payload, dest).await;
        }
    });
    let mut dn_sd = shutdown.clone();
    let dn_sock = Arc::clone(&client_udp);
    let dn_task = tokio::spawn(async move {
        loop {
            let item = tokio::select! {
                _ = dn_sd.changed() => break,
                v = down_rx.recv() => v,
            };
            let Some((wire, payload_len, peer)) = item else {
                break;
            };
            if let Some(ref b) = down_bucket {
                tokio::select! {
                    _ = dn_sd.changed() => break,
                    _ = b.acquire(payload_len) => {}
                }
            }
            let _ = dn_sock.send_to(&wire, peer).await;
        }
    });

    let mut client_peer: Option<SocketAddr> = None;
    let mut dns_cache = HashMap::new();
    let mut cbuf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
    let mut v4buf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
    let mut ctrl_buf = [0u8; 64];
    let idle = tokio::time::sleep(UDP_IDLE_TIMEOUT);
    tokio::pin!(idle);

    loop {
        tokio::select! {
            _ = shutdown.changed() => break,
            _ = &mut idle => break,
            res = client.read(&mut ctrl_buf) => {
                match res {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            res = client_udp.recv_from(&mut cbuf) => {
                let (n, peer) = match res {
                    Ok(v) => v,
                    Err(e) if is_transient_udp_recv_err(&e) => continue,
                    Err(_) => break,
                };
                if !peer.ip().is_loopback() {
                    continue;
                }
                if let Some(locked) = client_peer {
                    if locked != peer {
                        continue;
                    }
                }
                let Ok(pkt) = parse_socks5_udp_datagram(&cbuf[..n]) else {
                    continue;
                };
                let Some(dest) = resolve_safe_udp_target_cached(
                    &pkt.addr,
                    pkt.port,
                    Some(relay_port),
                    &blocked_ports,
                    allow_loopback_for_test,
                    &mut dns_cache,
                ).await else {
                    continue;
                };
                if client_peer.is_none() {
                    client_peer = Some(peer);
                }
                idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                let out_sock = if dest.is_ipv6() {
                    if let Some(ref s6) = out_v6 {
                        Arc::clone(s6)
                    } else {
                        match UdpSocket::bind((Ipv6Addr::UNSPECIFIED, 0)).await {
                            Ok(s6) => {
                                let arc_s6 = Arc::new(s6);
                                out_v6 = Some(Arc::clone(&arc_s6));
                                v6buf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
                                arc_s6
                            }
                            Err(_) => continue,
                        }
                    }
                } else {
                    Arc::clone(&out_v4)
                };
                let _ = up_tx.try_send((pkt.payload, dest, out_sock));
            }
            res = out_v4.recv_from(&mut v4buf) => {
                let (n, src) = match res {
                    Ok(v) => v,
                    Err(e) if is_transient_udp_recv_err(&e) => continue,
                    Err(_) => break,
                };
                let Some(peer) = client_peer else {
                    continue;
                };
                idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                if let Ok(wire) = encode_socks5_udp_datagram(
                    &Socks5UdpAddr::from_socket_ip(src.ip()),
                    src.port(),
                    &v4buf[..n],
                ) {
                    let _ = down_tx.try_send((wire, n, peer));
                }
            }
            res = async {
                match out_v6.as_ref() {
                    Some(s6) => s6.recv_from(&mut v6buf).await,
                    None => std::future::pending().await,
                }
            } => {
                let (n, src) = match res {
                    Ok(v) => v,
                    Err(e) if is_transient_udp_recv_err(&e) => continue,
                    Err(_) => {
                        out_v6 = None;
                        v6buf = Vec::new();
                        continue;
                    }
                };
                let Some(peer) = client_peer else {
                    continue;
                };
                idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                if let Ok(wire) = encode_socks5_udp_datagram(
                    &Socks5UdpAddr::from_socket_ip(src.ip()),
                    src.port(),
                    &v6buf[..n],
                ) {
                    let _ = down_tx.try_send((wire, n, peer));
                }
            }
        }
    }
    drop(up_tx);
    drop(down_tx);
    up_task.abort();
    dn_task.abort();
}

async fn handle_client_conn(
    mut client: TcpStream,
    relay_port: u16,
    upstream_port: Option<u16>,
    blocked_ports: Arc<std::collections::HashSet<u16>>,
    up_bucket: Option<Arc<AsyncTokenBucket>>,
    down_bucket: Option<Arc<AsyncTokenBucket>>,
    mut shutdown: watch::Receiver<bool>,
) {
    let req_res = tokio::select! {
        _ = shutdown.changed() => return,
        r = tokio::time::timeout(Duration::from_secs(5), read_socks5_request(&mut client)) => r,
    };
    let Ok(Ok((cmd, host, port))) = req_res else {
        return;
    };

    if cmd == 0x03 {
        handle_udp_associate(
            client,
            relay_port,
            upstream_port,
            blocked_ports,
            up_bucket,
            down_bucket,
            shutdown,
            false,
        )
        .await;
        return;
    }

    if upstream_port.is_none()
        && ((port == relay_port && is_loopback_target(&host))
            || blocked_ports.contains(&port) && is_loopback_target(&host)
            || crate::multipath_mux::is_blocked_target_host(&host, port, false, &blocked_ports))
    {
        let _ = client
            .write_all(&[0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    }

    let upstream_res = if let Some(up_port) = upstream_port {
        tokio::time::timeout(
            Duration::from_secs(10),
            socks5_upstream_connect(up_port, &host, port),
        )
        .await
        .unwrap_or_else(|_| Err("上游连接超时".to_string()))
    } else {
        // Direct target: dial target host directly over TCP with full SSRF / loopback blocking
        tokio::time::timeout(
            Duration::from_secs(10),
            dial_safe_direct_target(&host, port, &blocked_ports),
        )
        .await
        .unwrap_or_else(|_| Err("直连目标超时".to_string()))
    };

    let Ok(upstream) = upstream_res else {
        let _ = client
            .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    };

    if client
        .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        .await
        .is_err()
    {
        return;
    }

    let (cr, cw) = client.into_split();
    let (ur, uw) = upstream.into_split();
    let t1 = tokio::spawn(pump_throttled(cr, uw, up_bucket, shutdown.clone()));
    let t2 = tokio::spawn(pump_throttled(ur, cw, down_bucket, shutdown));
    let _ = tokio::join!(t1, t2);
}

struct ActiveRelay {
    spec_key: String,
    ports: RateLimitPorts,
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// Manages per-rule loopback SOCKS5 relays sharing aggregate token buckets across concurrent connections.
#[derive(Default)]
pub struct AppRateLimiterManager {
    stop_gen: std::sync::atomic::AtomicU64,
    relays: Mutex<HashMap<String, ActiveRelay>>,
}

impl Drop for AppRateLimiterManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

impl AppRateLimiterManager {
    pub fn stop_all(&self) {
        self.stop_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut map) = self.relays.lock() {
            for (_, r) in map.drain() {
                let _ = r.shutdown_tx.send(true);
                r.task.abort();
            }
        }
    }

    pub fn active_ports_map(&self) -> HashMap<String, RateLimitPorts> {
        let Ok(map) = self.relays.lock() else {
            return HashMap::new();
        };
        map.iter()
            .map(|(k, v)| (k.clone(), v.ports.clone()))
            .collect()
    }

    pub fn all_reserved_ports(&self) -> Vec<u16> {
        let Ok(map) = self.relays.lock() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for r in map.values() {
            out.push(r.ports.relay_port);
            if let Some(up) = r.ports.upstream_port {
                out.push(up);
            }
        }
        out
    }

    /// Reconciles running relays against the current enabled rate-limited rules and returns bindings keyed by `rule.id`.
    pub async fn reconcile(
        &self,
        rules: &[AppProxyRule],
        resolved_outbounds: &HashMap<String, String>,
        extra_excludes: &[u16],
    ) -> Result<HashMap<String, RateLimitPorts>, String> {
        let expected_gen = self.stop_gen.load(std::sync::atomic::Ordering::SeqCst);
        let mut desired: HashMap<String, (String, u64, u64, String)> = HashMap::new();
        for r in rules {
            if !r.enabled || matches!(r.target, RouteTarget::Reject | RouteTarget::FollowRules) {
                continue;
            }
            let up = r.upload_limit_kbps.unwrap_or(0);
            let down = r.download_limit_kbps.unwrap_or(0);
            if up == 0 && down == 0 {
                continue;
            }
            let Some(outbound) = resolved_outbounds.get(&r.id).cloned() else {
                continue;
            };
            if outbound.eq_ignore_ascii_case("REJECT") {
                continue;
            }
            let spec_key = format!("{}|{}|{}", outbound, up, down);
            desired.insert(r.id.clone(), (spec_key, up, down, outbound));
        }

        // Remove stale or modified relays first.
        let mut excludes: Vec<u16> = extra_excludes.to_vec();
        {
            let Ok(mut map) = self.relays.lock() else {
                return Err("限速器状态锁不可用".to_string());
            };
            let to_remove: Vec<String> = map
                .iter()
                .filter(|(id, relay)| {
                    let collides = extra_excludes.contains(&relay.ports.relay_port)
                        || relay
                            .ports
                            .upstream_port
                            .is_some_and(|p| extra_excludes.contains(&p));
                    collides
                        || desired
                            .get(*id)
                            .map(|(spec, _, _, _)| spec != &relay.spec_key)
                            .unwrap_or(true)
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in to_remove {
                if let Some(old) = map.remove(&id) {
                    let _ = old.shutdown_tx.send(true);
                    old.task.abort();
                }
            }
            for r in map.values() {
                excludes.push(r.ports.relay_port);
                if let Some(up) = r.ports.upstream_port {
                    excludes.push(up);
                }
            }
        }

        // Start missing relays.
        let mut used_short_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        if let Ok(map) = self.relays.lock() {
            for r in map.values() {
                used_short_ids.insert(r.ports.short_id.clone());
            }
        }
        for (rule_id, (spec_key, up_kbps, down_kbps, outbound)) in desired {
            let already = self
                .relays
                .lock()
                .ok()
                .map(|m| m.contains_key(&rule_id))
                .unwrap_or(false);
            if already {
                continue;
            }

            let base_short = short_rule_id(&rule_id);
            let mut short_id = base_short.clone();
            let mut suffix = 2u32;
            while !used_short_ids.insert(short_id.clone()) {
                short_id = format!("{}{}", base_short, suffix);
                suffix += 1;
            }

            let is_direct = outbound.eq_ignore_ascii_case("DIRECT");
            let upstream_port = if is_direct {
                None
            } else {
                let p = pick_free_port(&excludes)?;
                excludes.push(p);
                Some(p)
            };

            let mut bound = None;
            for _ in 0..24 {
                let l = TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|e| format!("绑定限速 SOCKS5 监听失败: {}", e))?;
                let p = l
                    .local_addr()
                    .map_err(|e| format!("读取限速监听端口失败: {}", e))?
                    .port();
                if p >= 1024 && !excludes.contains(&p) {
                    bound = Some((l, p));
                    break;
                }
            }
            let (listener, relay_port) =
                bound.ok_or_else(|| "未能分配无冲突的应用限速监听端口".to_string())?;
            excludes.push(relay_port);

            let (shutdown_tx, shutdown_rx) = watch::channel(false);
            let up_bucket = AsyncTokenBucket::new(up_kbps).map(Arc::new);
            let down_bucket = AsyncTokenBucket::new(down_kbps).map(Arc::new);
            let mut blocked_set: std::collections::HashSet<u16> =
                excludes.iter().copied().collect();
            blocked_set.insert(relay_port);
            if let Some(up) = upstream_port {
                blocked_set.insert(up);
            }
            blocked_set.extend([7890u16, 7891u16, 7897u16]);
            let blocked_ports_arc = Arc::new(blocked_set);
            let conn_sem = Arc::new(tokio::sync::Semaphore::new(256));
            let mut accept_shutdown = shutdown_rx.clone();
            let task = tokio::spawn(async move {
                loop {
                    let accept_res = tokio::select! {
                        _ = accept_shutdown.changed() => break,
                        res = listener.accept() => res,
                    };
                    let Ok((stream, _)) = accept_res else {
                        break;
                    };
                    let Ok(permit) = conn_sem.clone().try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    let ub = up_bucket.clone();
                    let db = down_bucket.clone();
                    let rx = shutdown_rx.clone();
                    let bp = blocked_ports_arc.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        handle_client_conn(stream, relay_port, upstream_port, bp, ub, db, rx).await;
                    });
                }
            });

            let ports = RateLimitPorts {
                short_id,
                relay_port,
                upstream_port,
                target_outbound: outbound,
                upload_limit_kbps: up_kbps,
                download_limit_kbps: down_kbps,
            };
            let mut relay_opt = Some(ActiveRelay {
                spec_key,
                ports,
                shutdown_tx: shutdown_tx.clone(),
                task,
            });
            if let Ok(mut map) = self.relays.lock() {
                if self.stop_gen.load(std::sync::atomic::Ordering::SeqCst) == expected_gen {
                    if let Some(relay) = relay_opt.take() {
                        map.insert(rule_id, relay);
                    }
                }
            }
            if let Some(stale) = relay_opt {
                let _ = stale.shutdown_tx.send(true);
                stale.task.abort();
                break;
            }
        }

        Ok(self.active_ports_map())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn token_bucket_throttles_sustained_rate() {
        // 64 KB/s with 32 KB initial burst: consuming 48 KB should wait ~0.25s
        let bucket = AsyncTokenBucket::new(64).expect("bucket");
        let start = Instant::now();
        bucket.acquire(32 * 1024).await;
        bucket.acquire(16 * 1024).await;
        let elapsed = start.elapsed();
        assert!(
            elapsed >= Duration::from_millis(120),
            "expected throttling delay, got {:?}",
            elapsed
        );
    }

    #[tokio::test]
    async fn relay_reconciles_direct_and_upstream_ports_and_stops_cleanly() {
        let mgr = AppRateLimiterManager::default();
        let r1 = AppProxyRule {
            id: "rule-direct".into(),
            name: "Direct".into(),
            enabled: true,
            target: RouteTarget::Direct,
            download_limit_kbps: Some(512),
            ..Default::default()
        };
        let r2 = AppProxyRule {
            id: "rule-proxy".into(),
            name: "Proxy".into(),
            enabled: true,
            target: RouteTarget::ProxyGroup {
                group: "PROXY".into(),
            },
            upload_limit_kbps: Some(256),
            ..Default::default()
        };
        let mut outbounds = HashMap::new();
        outbounds.insert("rule-direct".into(), "DIRECT".into());
        outbounds.insert("rule-proxy".into(), "PROXY".into());

        let bindings = mgr
            .reconcile(&[r1.clone(), r2.clone()], &outbounds, &[])
            .await
            .unwrap();
        assert_eq!(bindings.len(), 2);
        assert!(bindings["rule-direct"].upstream_port.is_none());
        assert!(bindings["rule-proxy"].upstream_port.is_some());
        assert_ne!(
            bindings["rule-direct"].relay_port,
            bindings["rule-proxy"].relay_port
        );
        let old_direct_port = bindings["rule-direct"].relay_port;
        let rebound = mgr
            .reconcile(&[r1, r2], &outbounds, &[old_direct_port])
            .await
            .unwrap();
        assert_ne!(
            rebound["rule-direct"].relay_port, old_direct_port,
            "relay colliding with new extra_excludes must be evicted and rebound"
        );
        mgr.stop_all();
        assert!(mgr.active_ports_map().is_empty());
    }

    async fn open_test_udp_assoc(
        relay_port: u16,
        upstream_port: Option<u16>,
        blocked_ports: Vec<u16>,
        up_kbps: u64,
        down_kbps: u64,
        allow_loopback: bool,
    ) -> (TcpStream, SocketAddr, watch::Sender<bool>, JoinHandle<()>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let lport = listener.local_addr().unwrap().port();
        let (tx, rx) = watch::channel(false);
        let bp = Arc::new(blocked_ports.into_iter().collect::<std::collections::HashSet<u16>>());
        let ub = AsyncTokenBucket::new(up_kbps).map(Arc::new);
        let db = AsyncTokenBucket::new(down_kbps).map(Arc::new);
        let task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (cmd, _, _) = read_socks5_request(&mut sock).await.unwrap();
            assert_eq!(cmd, 0x03);
            handle_udp_associate(
                sock,
                relay_port,
                upstream_port,
                bp,
                ub,
                db,
                rx,
                allow_loopback,
            )
            .await;
        });
        let (ctrl, udp_relay) = socks5_upstream_udp_associate(lport).await.unwrap();
        (ctrl, udp_relay, tx, task)
    }

    #[tokio::test]
    async fn direct_udp_associate_echoes_and_blocks_loopback_in_prod_mode() {
        let echo_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let echo_addr = echo_sock.local_addr().unwrap();
        let echo_task = tokio::spawn(async move {
            let mut b = [0u8; 2048];
            if let Ok((n, peer)) = echo_sock.recv_from(&mut b).await {
                let _ = echo_sock.send_to(&b[..n], peer).await;
            }
        });

        // 1. Production guard (allow_loopback=false) must drop loopback UDP packets.
        let (ctrl_blk, relay_blk, tx_blk, task_blk) =
            open_test_udp_assoc(19000, None, vec![17897], 0, 0, false).await;
        let cli_blk = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let pkt = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv4(Ipv4Addr::LOCALHOST),
            echo_addr.port(),
            b"blocked",
        )
        .unwrap();
        cli_blk.send_to(&pkt, relay_blk).await.unwrap();
        let mut rbuf = [0u8; 2048];
        let res_blk =
            tokio::time::timeout(Duration::from_millis(120), cli_blk.recv_from(&mut rbuf)).await;
        assert!(res_blk.is_err(), "loopback UDP must be blocked when allow_loopback=false");
        drop(ctrl_blk);
        let _ = tokio::time::timeout(Duration::from_secs(2), task_blk)
            .await
            .expect("UDP task must exit immediately on TCP control EOF");
        let _ = tx_blk.send(true);

        // 2. Test-loopback mode echoes payload cleanly and tears down when TCP control closes.
        let (ctrl_ok, relay_ok, tx_ok, task_ok) =
            open_test_udp_assoc(19000, None, vec![], 0, 0, true).await;
        let cli_ok = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let pkt_ok = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv4(Ipv4Addr::LOCALHOST),
            echo_addr.port(),
            b"hello-udp",
        )
        .unwrap();
        cli_ok.send_to(&pkt_ok, relay_ok).await.unwrap();
        let (rn, _) =
            tokio::time::timeout(Duration::from_secs(2), cli_ok.recv_from(&mut rbuf))
                .await
                .unwrap()
                .unwrap();
        let parsed = parse_socks5_udp_datagram(&rbuf[..rn]).unwrap();
        assert_eq!(parsed.payload, b"hello-udp");
        assert_eq!(parsed.port, echo_addr.port());
        drop(ctrl_ok);
        let _ = tokio::time::timeout(Duration::from_secs(2), task_ok)
            .await
            .expect("UDP task must exit immediately on TCP control EOF");
        let _ = tx_ok.send(true);
        echo_task.await.unwrap();
    }

    #[tokio::test]
    async fn upstream_udp_associate_relays_and_throttles_datagrams() {
        let up_tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let up_port = up_tcp.local_addr().unwrap().port();
        let up_udp = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let up_udp_port = up_udp.local_addr().unwrap().port();

        let up_task = tokio::spawn(async move {
            let (mut sock, _) = up_tcp.accept().await.unwrap();
            let mut g = [0u8; 3];
            sock.read_exact(&mut g).await.unwrap();
            sock.write_all(&[0x05, 0x00]).await.unwrap();
            let mut req = [0u8; 10];
            sock.read_exact(&mut req).await.unwrap();
            assert_eq!(req[1], 0x03);
            let pb = up_udp_port.to_be_bytes();
            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, pb[0], pb[1]])
                .await
                .unwrap();
            let mut ub = [0u8; 65507];
            for _ in 0..2 {
                let (n, peer) = up_udp.recv_from(&mut ub).await.unwrap();
                up_udp.send_to(&ub[..n], peer).await.unwrap();
            }
            let mut eof = [0u8; 1];
            let _ = sock.read(&mut eof).await;
        });

        // 64 KB/s bucket => 32 KB burst + 16 KB wait ~0.25s across two 24 KB datagrams.
        let (ctrl, relay, tx, task) =
            open_test_udp_assoc(19001, Some(up_port), vec![], 64, 0, false).await;
        let cli = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let payload = vec![0xABu8; 24 * 1024];
        let wire = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv4(Ipv4Addr::new(1, 1, 1, 1)),
            53,
            &payload,
        )
        .unwrap();
        let start = Instant::now();
        let mut rbuf = vec![0u8; 65507];
        for _ in 0..2 {
            cli.send_to(&wire, relay).await.unwrap();
            let (rn, _) = tokio::time::timeout(Duration::from_secs(3), cli.recv_from(&mut rbuf))
                .await
                .unwrap()
                .unwrap();
            let p = parse_socks5_udp_datagram(&rbuf[..rn]).unwrap();
            assert_eq!(p.payload.len(), payload.len());
        }
        assert!(
            start.elapsed() >= Duration::from_millis(120),
            "expected UDP upload throttling, got {:?}",
            start.elapsed()
        );
        drop(ctrl);
        let _ = tokio::time::timeout(Duration::from_secs(2), task).await.unwrap();
        let _ = tx.send(true);
        up_task.await.unwrap();
    }

    #[tokio::test]
    async fn ipv6_upstream_udp_frag_drop_peer_lock_and_shutdown_teardown() {
        let up_tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let up_port = up_tcp.local_addr().unwrap().port();
        let up_udp = UdpSocket::bind((Ipv6Addr::LOCALHOST, 0)).await.unwrap();
        let up_udp_port = up_udp.local_addr().unwrap().port();

        let up_task = tokio::spawn(async move {
            let (mut sock, _) = up_tcp.accept().await.unwrap();
            let mut g = [0u8; 3];
            sock.read_exact(&mut g).await.unwrap();
            sock.write_all(&[0x05, 0x00]).await.unwrap();
            let mut req = [0u8; 10];
            sock.read_exact(&mut req).await.unwrap();
            let mut rep = vec![0x05, 0x00, 0x00, 0x04];
            rep.extend_from_slice(&[0u8; 16]);
            rep.extend_from_slice(&up_udp_port.to_be_bytes());
            sock.write_all(&rep).await.unwrap();
            let mut ub = [0u8; 2048];
            let echo_task = tokio::spawn(async move {
                loop {
                    match up_udp.recv_from(&mut ub).await {
                        Ok((n, peer)) => {
                            let _ = up_udp.send_to(&ub[..n], peer).await;
                        }
                        Err(_) => break,
                    }
                }
            });
            let mut eof = [0u8; 1];
            let _ = sock.read(&mut eof).await;
            echo_task.abort();
        });

        let (ctrl, relay, tx, task) =
            open_test_udp_assoc(19002, Some(up_port), vec![], 0, 0, false).await;

        // 1. Rogue peer sends 1-byte garbage before valid client — must NOT steal peer lock
        let rogue = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        rogue.send_to(b"x", relay).await.unwrap();

        // 2. Valid client sends FRAG!=0 — must be dropped silently
        let cli = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        cli.send_to(&[0x00, 0x00, 0x01, 0x01, 1, 1, 1, 1, 0, 53, b'x'], relay)
            .await
            .unwrap();
        let mut rbuf = [0u8; 2048];
        assert!(
            tokio::time::timeout(Duration::from_millis(80), cli.recv_from(&mut rbuf))
                .await
                .is_err()
        );

        // 3. Valid client sends IPv6 target over IPv6 upstream [::1]:port — must echo cleanly
        let wire = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv6("2001:db8::99".parse().unwrap()),
            443,
            b"v6-ok",
        )
        .unwrap();
        cli.send_to(&wire, relay).await.unwrap();
        let (rn, _) = tokio::time::timeout(Duration::from_secs(2), cli.recv_from(&mut rbuf))
            .await
            .unwrap()
            .unwrap();
        let parsed = parse_socks5_udp_datagram(&rbuf[..rn]).unwrap();
        assert_eq!(parsed.payload, b"v6-ok");

        // 4. Rogue spoof packet from different port after lock is ignored
        rogue.send_to(&wire, relay).await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(80), cli.recv_from(&mut rbuf))
                .await
                .is_err()
        );

        // 5. shutdown_tx.send(true) tears down idle UDP session immediately even while ctrl TCP is open
        tx.send(true).unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("UDP session must terminate promptly on shutdown");
        drop(ctrl);
        up_task.await.unwrap();
    }
}
