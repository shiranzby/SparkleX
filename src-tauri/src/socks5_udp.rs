use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

pub const MAX_SOCKS5_UDP_DATAGRAM_BYTES: usize = 65_507;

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
/// Rejects fragmented packets (`FRAG != 0`) and malformed headers cleanly.
pub fn parse_socks5_udp_datagram(buf: &[u8]) -> Result<Socks5UdpPacket, String> {
    if buf.len() < 4 {
        return Err("SOCKS5 UDP 数据报过短".to_string());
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

/// Performs RFC 1928 NO-AUTH + `CMD=0x03` (`UDP ASSOCIATE`) handshake against a loopback SOCKS5 upstream.
/// Returns the kept-alive control TCP stream and the resolved relay UDP socket address.
pub async fn socks5_upstream_udp_associate(
    upstream_port: u16,
) -> Result<(TcpStream, SocketAddr), String> {
    let mut control = tokio::time::timeout(
        Duration::from_secs(4),
        TcpStream::connect((Ipv4Addr::LOCALHOST, upstream_port)),
    )
    .await
    .map_err(|_| format!("连接上游 SOCKS5 UDP 控制端口 :{} 超时", upstream_port))?
    .map_err(|e| format!("连接上游 SOCKS5 UDP 控制端口 :{} 失败: {}", upstream_port, e))?;
    let _ = control.set_nodelay(true);

    let handshake = async {
        control.write_all(&[0x05, 0x01, 0x00]).await?;
        let mut greet_resp = [0u8; 2];
        control.read_exact(&mut greet_resp).await?;
        if greet_resp != [0x05, 0x00] {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "上游拒绝无认证 SOCKS5 UDP 协商",
            ));
        }

        control
            .write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await?;
        let mut hdr = [0u8; 4];
        control.read_exact(&mut hdr).await?;
        if hdr[0] != 0x05 || hdr[1] != 0x00 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                format!("上游拒绝 SOCKS5 UDP ASSOCIATE (rep=0x{:02x})", hdr[1]),
            ));
        }

        let ip: IpAddr = match hdr[3] {
            0x01 => {
                let mut b = [0u8; 4];
                control.read_exact(&mut b).await?;
                let v4 = Ipv4Addr::from(b);
                if v4.is_unspecified() {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                } else {
                    IpAddr::V4(v4)
                }
            }
            0x04 => {
                let mut b = [0u8; 16];
                control.read_exact(&mut b).await?;
                let v6 = Ipv6Addr::from(b);
                if v6.is_unspecified() {
                    IpAddr::V6(Ipv6Addr::LOCALHOST)
                } else {
                    IpAddr::V6(v6)
                }
            }
            0x03 => {
                let mut len = [0u8; 1];
                control.read_exact(&mut len).await?;
                let mut domain = vec![0u8; len[0] as usize];
                control.read_exact(&mut domain).await?;
                let host = String::from_utf8(domain).map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "上游 UDP BND 域名无效")
                })?;
                host.parse::<IpAddr>()
                    .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
            }
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "上游返回未知 SOCKS5 ATYP",
                ));
            }
        };
        let mut port_b = [0u8; 2];
        control.read_exact(&mut port_b).await?;
        let port = u16::from_be_bytes(port_b);
        if port == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "上游返回无效 UDP 中继端口 0",
            ));
        }
        Ok(SocketAddr::new(ip, port))
    };

    let relay_addr = tokio::time::timeout(Duration::from_secs(5), handshake)
        .await
        .map_err(|_| "上游 SOCKS5 UDP ASSOCIATE 握手超时".to_string())?
        .map_err(|e| e.to_string())?;
    if !relay_addr.ip().is_loopback() {
        return Err(format!(
            "拒绝非回环上游 SOCKS5 UDP 中继地址: {}",
            relay_addr
        ));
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
    fn rejects_fragmented_truncated_and_invalid_atyp_datagrams() {
        assert!(parse_socks5_udp_datagram(&[]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 1, 1, 1, 1, 1, 1, 0, 53]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 1, 1, 2, 3]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 3, 0, 0, 53]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 3, 5, b'a', b'b']).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 4, 0, 0]).is_err());
        assert!(parse_socks5_udp_datagram(&[0, 0, 0, 9, 0, 0, 0, 0, 0, 0]).is_err());
        assert!(encode_socks5_udp_datagram(&Socks5UdpAddr::Domain("".into()), 53, b"x").is_err());
        let huge = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
        assert!(encode_socks5_udp_datagram(&Socks5UdpAddr::Ipv4(Ipv4Addr::LOCALHOST), 53, &huge).is_err());
    }

    #[tokio::test]
    async fn upstream_udp_associate_substitutes_unspecified_bnd_addr() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut g = [0u8; 3];
            sock.read_exact(&mut g).await.unwrap();
            assert_eq!(g, [0x05, 0x01, 0x00]);
            sock.write_all(&[0x05, 0x00]).await.unwrap();
            let mut req = [0u8; 10];
            sock.read_exact(&mut req).await.unwrap();
            assert_eq!(req[1], 0x03);
            let reply_port = 54321u16.to_be_bytes();
            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, reply_port[0], reply_port[1]])
                .await
                .unwrap();
            let mut eof = [0u8; 1];
            let _ = sock.read(&mut eof).await;
        });

        let (ctrl, relay) = socks5_upstream_udp_associate(port).await.unwrap();
        assert_eq!(relay, SocketAddr::from((Ipv4Addr::LOCALHOST, 54321)));
        drop(ctrl);
        srv.await.unwrap();
    }
}
