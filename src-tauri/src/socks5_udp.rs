use std::collections::{HashMap, HashSet};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};

pub const MAX_SOCKS5_UDP_DATAGRAM_BYTES: usize = 65_507;
const UDP_DNS_CACHE_TTL: Duration = Duration::from_secs(30);
const UDP_DNS_CACHE_CAP: usize = 128;
const UDP_DNS_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Socks5UdpAddr {
    Ipv4(Ipv4Addr),
    Ipv6(Ipv6Addr),
    Domain(String),
}

impl Socks5UdpAddr {
    pub fn from_socket_ip(ip: IpAddr) -> Self {
        match ip {
            IpAddr::V4(v4) => Self::Ipv4(v4),
            IpAddr::V6(v6) => Self::Ipv6(v6),
        }
    }

    pub fn host_string(&self) -> String {
        match self {
            Self::Ipv4(v4) => v4.to_string(),
            Self::Ipv6(v6) => v6.to_string(),
            Self::Domain(d) => d.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Socks5UdpPacket {
    pub addr: Socks5UdpAddr,
    pub port: u16,
    pub payload: Vec<u8>,
}

/// Parses an RFC 1928 §7 SOCKS5 UDP request/response datagram.
/// Rejects non-zero RSV, fragmented packets (`FRAG != 0`), and malformed headers cleanly.
pub fn parse_socks5_udp_datagram(buf: &[u8]) -> Result<Socks5UdpPacket, String> {
    if buf.len() < 4 {
        return Err("SOCKS5 UDP 数据报过短".to_string());
    }
    if buf[0] != 0x00 || buf[1] != 0x00 {
        return Err("SOCKS5 UDP RSV 字段必须为 0x0000".to_string());
    }
    if buf[2] != 0x00 {
        return Err(format!("不支持分片 SOCKS5 UDP 数据报 (FRAG={})", buf[2]));
    }
    let atyp = buf[3];
    let (addr, offset) = match atyp {
        0x01 => {
            if buf.len() < 10 {
                return Err("SOCKS5 UDP IPv4 地址头被截断".to_string());
            }
            let ip = Ipv4Addr::new(buf[4], buf[5], buf[6], buf[7]);
            (Socks5UdpAddr::Ipv4(ip), 8usize)
        }
        0x03 => {
            if buf.len() < 5 {
                return Err("SOCKS5 UDP 域名长度缺失".to_string());
            }
            let len = buf[4] as usize;
            if len == 0 {
                return Err("SOCKS5 UDP 域名长度为 0".to_string());
            }
            if buf.len() < 5 + len + 2 {
                return Err("SOCKS5 UDP 域名地址头被截断".to_string());
            }
            let domain = String::from_utf8(buf[5..5 + len].to_vec())
                .map_err(|_| "SOCKS5 UDP 域名非有效 UTF-8".to_string())?;
            (Socks5UdpAddr::Domain(domain), 5 + len)
        }
        0x04 => {
            if buf.len() < 22 {
                return Err("SOCKS5 UDP IPv6 地址头被截断".to_string());
            }
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&buf[4..20]);
            (Socks5UdpAddr::Ipv6(Ipv6Addr::from(octets)), 20usize)
        }
        _ => return Err(format!("不支持的 SOCKS5 UDP ATYP (0x{:02x})", atyp)),
    };
    let port = u16::from_be_bytes([buf[offset], buf[offset + 1]]);
    let payload = buf[offset + 2..].to_vec();
    Ok(Socks5UdpPacket {
        addr,
        port,
        payload,
    })
}

/// Encodes an RFC 1928 §7 SOCKS5 UDP datagram header and payload.
pub fn encode_socks5_udp_datagram(
    addr: &Socks5UdpAddr,
    port: u16,
    payload: &[u8],
) -> Result<Vec<u8>, String> {
    let header_len = match addr {
        Socks5UdpAddr::Ipv4(_) => 10,
        Socks5UdpAddr::Ipv6(_) => 22,
        Socks5UdpAddr::Domain(d) => {
            let bytes = d.as_bytes();
            if bytes.is_empty() || bytes.len() > 255 {
                return Err("SOCKS5 UDP 域名长度需在 1-255 之间".to_string());
            }
            4 + 1 + bytes.len() + 2
        }
    };
    let total = header_len
        .checked_add(payload.len())
        .ok_or_else(|| "SOCKS5 UDP 数据报长度溢出".to_string())?;
    if total > MAX_SOCKS5_UDP_DATAGRAM_BYTES {
        return Err(format!(
            "SOCKS5 UDP 数据报超出上限 ({} > {})",
            total, MAX_SOCKS5_UDP_DATAGRAM_BYTES
        ));
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&[0x00, 0x00, 0x00]);
    match addr {
        Socks5UdpAddr::Ipv4(v4) => {
            out.push(0x01);
            out.extend_from_slice(&v4.octets());
        }
        Socks5UdpAddr::Domain(d) => {
            let b = d.as_bytes();
            out.push(0x03);
            out.push(b.len() as u8);
            out.extend_from_slice(b);
        }
        Socks5UdpAddr::Ipv6(v6) => {
            out.push(0x04);
            out.extend_from_slice(&v6.octets());
        }
    }
    out.extend_from_slice(&port.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn is_loopback_or_unspecified_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 127 || o[0] == 0
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                let o = mapped.octets();
                return o[0] == 127 || o[0] == 0;
            }
            // Reject deprecated IPv4-compatible IPv6 loopback/unspecified (::127.0.0.0/104, ::0.0.0.0/104)
            let segs = v6.segments();
            if segs[0..6] == [0, 0, 0, 0, 0, 0] {
                let hi = (segs[6] >> 8) as u8;
                return hi == 127 || hi == 0;
            }
            false
        }
    }
}

pub fn is_loopback_ip_strict(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return mapped.is_loopback();
            }
            let segs = v6.segments();
            segs[0..6] == [0, 0, 0, 0, 0, 0] && (segs[6] >> 8) as u8 == 127
        }
    }
}

pub fn check_proxy_udp_target_allowed(
    addr: &Socks5UdpAddr,
    port: u16,
    allow_loopback: bool,
    blocked_ports: &HashSet<u16>,
) -> bool {
    if port == 0 {
        return false;
    }
    let host = addr.host_string();
    !crate::multipath_mux::is_blocked_target_host(&host, port, allow_loopback, blocked_ports)
}

pub async fn resolve_safe_udp_target_cached(
    addr: &Socks5UdpAddr,
    port: u16,
    extra_blocked_port: Option<u16>,
    blocked_ports: &HashSet<u16>,
    allow_loopback: bool,
    dns_cache: &mut HashMap<String, (SocketAddr, Instant)>,
) -> Option<SocketAddr> {
    if port == 0 {
        return None;
    }
    let is_port_blocked = |ip: IpAddr, p: u16| -> bool {
        (extra_blocked_port == Some(p) || blocked_ports.contains(&p)) && is_loopback_ip_strict(ip)
    };
    let host = addr.host_string();
    if !allow_loopback
        && (is_port_blocked(IpAddr::V4(Ipv4Addr::LOCALHOST), port)
            && crate::multipath_mux::is_blocked_target_host(&host, port, false, blocked_ports))
    {
        return None;
    }
    match addr {
        Socks5UdpAddr::Ipv4(v4) => {
            let ip = IpAddr::V4(*v4);
            if (!allow_loopback && is_loopback_or_unspecified_ip(ip)) || is_port_blocked(ip, port) {
                return None;
            }
            Some(SocketAddr::new(ip, port))
        }
        Socks5UdpAddr::Ipv6(v6) => {
            let ip = IpAddr::V6(*v6);
            if (!allow_loopback && is_loopback_or_unspecified_ip(ip)) || is_port_blocked(ip, port) {
                return None;
            }
            Some(SocketAddr::new(ip, port))
        }
        Socks5UdpAddr::Domain(domain) => {
            let clean = domain.trim().trim_end_matches('.');
            if clean.is_empty() {
                return None;
            }
            let lower = clean.to_ascii_lowercase();
            if !allow_loopback && (lower == "localhost" || lower.ends_with(".localhost")) {
                return None;
            }
            let cache_key = format!("{}:{}", lower, port);
            let now = Instant::now();
            if let Some((cached, expires_at)) = dns_cache.get(&cache_key).copied() {
                if now < expires_at {
                    return Some(cached);
                }
                dns_cache.remove(&cache_key);
            }
            let resolved: Vec<SocketAddr> =
                tokio::time::timeout(UDP_DNS_TIMEOUT, tokio::net::lookup_host((clean, port)))
                    .await
                    .ok()?
                    .ok()?
                    .collect();
            if resolved.is_empty() {
                return None;
            }
            for sa in &resolved {
                if (!allow_loopback && is_loopback_or_unspecified_ip(sa.ip()))
                    || is_port_blocked(sa.ip(), sa.port())
                {
                    return None;
                }
            }
            let chosen = resolved[0];
            if dns_cache.len() >= UDP_DNS_CACHE_CAP {
                dns_cache.retain(|_, (_, exp)| now < *exp);
                if dns_cache.len() >= UDP_DNS_CACHE_CAP {
                    dns_cache.clear();
                }
            }
            dns_cache.insert(cache_key, (chosen, now + UDP_DNS_CACHE_TTL));
            Some(chosen)
        }
    }
}

/// Binds a loopback UDP socket matching the address family of `relay_addr`.
pub async fn bind_loopback_udp_matching(relay_addr: SocketAddr) -> io::Result<UdpSocket> {
    if relay_addr.is_ipv6() {
        UdpSocket::bind((Ipv6Addr::LOCALHOST, 0)).await
    } else {
        UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await
    }
}

/// Distinguishes transient Windows/OS UDP `recv_from` errors (e.g., ICMP port unreachable 10054,
/// IPv6 oversized datagram 10040) from permanent socket errors.
pub fn is_transient_udp_recv_err(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::ConnectionReset
            | io::ErrorKind::WouldBlock
            | io::ErrorKind::Interrupted
            | io::ErrorKind::TimedOut
    ) || matches!(err.raw_os_error(), Some(10040) | Some(10054))
}

#[derive(Debug, Clone)]
pub struct UdpAssociateError {
    pub message: String,
    pub command_unsupported: bool,
}

impl UdpAssociateError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            command_unsupported: false,
        }
    }
}

impl std::fmt::Display for UdpAssociateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Performs RFC 1928 NO-AUTH + `CMD=0x03` (`UDP ASSOCIATE`) handshake against a loopback SOCKS5 upstream.
/// Returns the kept-alive control TCP stream and the resolved loopback relay UDP socket address.
pub async fn socks5_upstream_udp_associate(
    upstream_port: u16,
) -> Result<(TcpStream, SocketAddr), UdpAssociateError> {
    let mut control = tokio::time::timeout(
        Duration::from_secs(4),
        TcpStream::connect((Ipv4Addr::LOCALHOST, upstream_port)),
    )
    .await
    .map_err(|_| UdpAssociateError::other(format!("连接上游 SOCKS5 UDP 控制端口 :{} 超时", upstream_port)))?
    .map_err(|e| UdpAssociateError::other(format!("连接上游 SOCKS5 UDP 控制端口 :{} 失败: {}", upstream_port, e)))?;
    let _ = control.set_nodelay(true);

    let handshake = async {
        control
            .write_all(&[0x05, 0x01, 0x00])
            .await
            .map_err(|e| UdpAssociateError::other(e.to_string()))?;
        let mut greet_resp = [0u8; 2];
        control
            .read_exact(&mut greet_resp)
            .await
            .map_err(|e| UdpAssociateError::other(e.to_string()))?;
        if greet_resp != [0x05, 0x00] {
            return Err(UdpAssociateError::other("上游拒绝无认证 SOCKS5 UDP 协商"));
        }

        control
            .write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .map_err(|e| UdpAssociateError::other(e.to_string()))?;
        let mut hdr = [0u8; 4];
        control
            .read_exact(&mut hdr)
            .await
            .map_err(|e| UdpAssociateError::other(e.to_string()))?;
        if hdr[0] != 0x05 || hdr[1] != 0x00 {
            return Err(UdpAssociateError {
                message: format!("上游拒绝 SOCKS5 UDP ASSOCIATE (rep=0x{:02x})", hdr[1]),
                command_unsupported: hdr[1] == 0x07,
            });
        }

        let ip: IpAddr = match hdr[3] {
            0x01 => {
                let mut b = [0u8; 4];
                control
                    .read_exact(&mut b)
                    .await
                    .map_err(|e| UdpAssociateError::other(e.to_string()))?;
                let v4 = Ipv4Addr::from(b);
                if v4.is_unspecified() {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                } else {
                    IpAddr::V4(v4)
                }
            }
            0x04 => {
                let mut b = [0u8; 16];
                control
                    .read_exact(&mut b)
                    .await
                    .map_err(|e| UdpAssociateError::other(e.to_string()))?;
                let v6 = Ipv6Addr::from(b);
                if v6.is_unspecified() {
                    IpAddr::V6(Ipv6Addr::LOCALHOST)
                } else {
                    IpAddr::V6(v6)
                }
            }
            0x03 => {
                let mut len = [0u8; 1];
                control
                    .read_exact(&mut len)
                    .await
                    .map_err(|e| UdpAssociateError::other(e.to_string()))?;
                if len[0] == 0 {
                    return Err(UdpAssociateError::other("上游返回空 UDP BND 域名"));
                }
                let mut domain = vec![0u8; len[0] as usize];
                control
                    .read_exact(&mut domain)
                    .await
                    .map_err(|e| UdpAssociateError::other(e.to_string()))?;
                let host = String::from_utf8(domain)
                    .map_err(|_| UdpAssociateError::other("上游 UDP BND 域名无效"))?;
                if let Ok(parsed_ip) = host.trim().parse::<IpAddr>() {
                    match parsed_ip {
                        IpAddr::V4(v4) if v4.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
                        IpAddr::V6(v6) if v6.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
                        other => other,
                    }
                } else if host.trim().eq_ignore_ascii_case("localhost") {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                } else {
                    return Err(UdpAssociateError::other(format!(
                        "拒绝非 IP 上游 UDP BND 域名: {}",
                        host
                    )));
                }
            }
            _ => {
                return Err(UdpAssociateError::other("上游返回未知 SOCKS5 ATYP"));
            }
        };
        let mut port_b = [0u8; 2];
        control
            .read_exact(&mut port_b)
            .await
            .map_err(|e| UdpAssociateError::other(e.to_string()))?;
        let port = u16::from_be_bytes(port_b);
        if port == 0 {
            return Err(UdpAssociateError::other("上游返回无效 UDP 中继端口 0"));
        }
        Ok(SocketAddr::new(ip, port))
    };

    let relay_addr = tokio::time::timeout(Duration::from_secs(5), handshake)
        .await
        .map_err(|_| UdpAssociateError::other("上游 SOCKS5 UDP ASSOCIATE 握手超时"))??;
    if !is_loopback_ip_strict(relay_addr.ip()) {
        return Err(UdpAssociateError::other(format!(
            "拒绝非回环上游 SOCKS5 UDP 中继地址: {}",
            relay_addr
        )));
    }
    Ok((control, relay_addr))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn roundtrips_ipv4_ipv6_and_domain_datagrams() {
        let cases = vec![
            (
                Socks5UdpAddr::Ipv4(Ipv4Addr::new(1, 1, 1, 1)),
                53u16,
                b"dns-v4".to_vec(),
            ),
            (
                Socks5UdpAddr::Ipv6("2001:db8::42".parse().unwrap()),
                443u16,
                b"quic-v6".to_vec(),
            ),
            (
                Socks5UdpAddr::Domain("example.com".to_string()),
                3478u16,
                b"stun".to_vec(),
            ),
        ];
        for (addr, port, payload) in cases {
            let wire = encode_socks5_udp_datagram(&addr, port, &payload).unwrap();
            let parsed = parse_socks5_udp_datagram(&wire).unwrap();
            assert_eq!(parsed.addr, addr);
            assert_eq!(parsed.port, port);
            assert_eq!(parsed.payload, payload);
        }
    }

    #[test]
    fn rejects_nonzero_rsv_fragmented_truncated_and_invalid_atyp_datagrams() {
        assert!(parse_socks5_udp_datagram(&[]).is_err());
        assert!(parse_socks5_udp_datagram(&[1, 0, 0, 1, 1, 1, 1, 1, 0, 53]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 1, 1, 1, 1, 1, 1, 0, 53]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 1, 1, 2, 3]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 3, 0, 0, 53]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 3, 5, b'a', b'b']).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 4, 0, 0]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 9, 0, 0, 0, 0, 0, 0]).is_err());
        assert!(encode_socks5_udp_datagram(&Socks5UdpAddr::Domain("".into()), 53, b"x").is_err());
        let huge = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
        assert!(
            encode_socks5_udp_datagram(&Socks5UdpAddr::Ipv4(Ipv4Addr::LOCALHOST), 53, &huge)
                .is_err()
        );
        // Loopback, unspecified, mapped, and deprecated IPv4-compatible IPv6 must all be blocked
        for blocked in [
            "127.0.0.1",
            "0.0.0.0",
            "0.1.2.3",
            "::1",
            "::",
            "::0.1.2.3",
            "::127.0.0.1",
            "::0.0.0.0",
            "::ffff:127.0.0.1",
            "::ffff:0.0.0.1",
        ] {
            assert!(
                is_loopback_or_unspecified_ip(blocked.parse().unwrap()),
                "expected blocked: {}",
                blocked
            );
        }
        assert!(is_loopback_ip_strict("::1".parse().unwrap()));
        assert!(is_loopback_ip_strict("::127.0.0.1".parse().unwrap()));
        assert!(!is_loopback_or_unspecified_ip("1.1.1.1".parse().unwrap()));
        assert!(!is_loopback_or_unspecified_ip("2001:db8::1".parse().unwrap()));
    }

    #[tokio::test]
    async fn upstream_udp_associate_substitutes_unspecified_and_rejects_arbitrary_domain() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            // Case 1: 0.0.0.0 -> 127.0.0.1
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut g = [0u8; 3];
            sock.read_exact(&mut g).await.unwrap();
            sock.write_all(&[0x05, 0x00]).await.unwrap();
            let mut req = [0u8; 10];
            sock.read_exact(&mut req).await.unwrap();
            let rp = 54321u16.to_be_bytes();
            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, rp[0], rp[1]])
                .await
                .unwrap();
            drop(sock);

            // Case 2: :: -> ::1
            let (mut sock2, _) = listener.accept().await.unwrap();
            sock2.read_exact(&mut g).await.unwrap();
            sock2.write_all(&[0x05, 0x00]).await.unwrap();
            sock2.read_exact(&mut req).await.unwrap();
            let mut reply = vec![0x05, 0x00, 0x00, 0x04];
            reply.extend_from_slice(&[0u8; 16]);
            reply.extend_from_slice(&rp);
            sock2.write_all(&reply).await.unwrap();
            drop(sock2);

            // Case 3: ATYP=0x03 arbitrary non-IP domain must fail
            let (mut sock3, _) = listener.accept().await.unwrap();
            sock3.read_exact(&mut g).await.unwrap();
            sock3.write_all(&[0x05, 0x00]).await.unwrap();
            sock3.read_exact(&mut req).await.unwrap();
            let dom = b"evil.example";
            let mut r3 = vec![0x05, 0x00, 0x00, 0x03, dom.len() as u8];
            r3.extend_from_slice(dom);
            r3.extend_from_slice(&rp);
            sock3.write_all(&r3).await.unwrap();
            drop(sock3);

            // Case 4: rep=0x07 flags command_unsupported=true
            let (mut sock4, _) = listener.accept().await.unwrap();
            sock4.read_exact(&mut g).await.unwrap();
            sock4.write_all(&[0x05, 0x00]).await.unwrap();
            sock4.read_exact(&mut req).await.unwrap();
            sock4.write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            drop(sock4);
        });

        let (_, relay1) = socks5_upstream_udp_associate(port).await.unwrap();
        assert_eq!(relay1, SocketAddr::from((Ipv4Addr::LOCALHOST, 54321)));

        let (_, relay2) = socks5_upstream_udp_associate(port).await.unwrap();
        assert_eq!(relay2, SocketAddr::from((Ipv6Addr::LOCALHOST, 54321)));

        assert!(socks5_upstream_udp_associate(port).await.is_err());

        let err4 = socks5_upstream_udp_associate(port).await.unwrap_err();
        assert!(err4.command_unsupported);

        srv.await.unwrap();
    }
}
