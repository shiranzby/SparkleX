use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::redirect::Policy;
use reqwest::{Client, Proxy};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{lookup_host, TcpStream, UdpSocket};
use url::Url;
use uuid::Uuid;

use crate::models::{
    DeepNetProbeItem, DeepNetProbesReport, DnsHijackReport, TargetLatencyProbe, UwpLoopbackApp,
};
use crate::toolbox::decode_console_bytes;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Checks whether an IPv4 address lies inside Mihomo/Clash's Fake-IP RFC 2544 range (`198.18.0.0/15`).
pub fn is_fake_ip_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 198 && (o[1] == 18 || o[1] == 19)
}

/// Checks whether an IP is a global public unicast address (blocks loopback, private, link-local,
/// ULA, CGNAT, and unspecified/multicast ranges).
pub fn is_public_unicast_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let is_cgnat = o[0] == 100 && (64..=127).contains(&o[1]);
            let is_benchmark = o[0] == 198 && (o[1] == 18 || o[1] == 19);
            let is_this_net = o[0] == 0;
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_multicast()
                || v4.is_unspecified()
                || is_cgnat
                || is_benchmark
                || is_this_net)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped().or_else(|| v6.to_ipv4()) {
                return is_public_unicast_ip(IpAddr::V4(v4));
            }
            let segs = v6.segments();
            let is_ula = (segs[0] & 0xfe00) == 0xfc00;
            let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
            let is_site_local = (segs[0] & 0xffc0) == 0xfec0;
            let is_doc = segs[0] == 0x2001 && segs[1] == 0x0db8;
            let is_nat64 = (segs[0] == 0x0064
                && segs[1] == 0xff9b
                && segs[2] == 0
                && segs[3] == 0
                && segs[4] == 0
                && segs[5] == 0)
                || (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 1);
            !(v6.is_loopback()
                || v6.is_multicast()
                || v6.is_unspecified()
                || is_ula
                || is_link_local
                || is_site_local
                || is_doc
                || is_nat64)
        }
    }
}

pub fn is_blocked_local_hostname(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_ascii_lowercase();
    clean == "localhost"
        || clean == "local"
        || clean.ends_with(".local")
        || clean.ends_with(".localhost")
}

pub fn validate_probe_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return Err("探测主机名长度不合法".to_string());
    }
    if trimmed.starts_with('-') || trimmed.starts_with('.') {
        return Err("探测主机名不能以 - 或 . 开头".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
    {
        return Err("探测主机名包含非法字符".to_string());
    }
    Ok(trimmed.to_string())
}

/// Parses Windows WinINet `DefaultConnectionSettings` binary blob to check bit `0x08` (`PROXY_TYPE_AUTO_DETECT`).
pub fn parse_wpad_blob_flag(bytes: &[u8]) -> bool {
    if bytes.len() < 12 {
        return false;
    }
    let flags = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    (flags & 0x08) != 0
}

/// Clears bit `0x08` (`PROXY_TYPE_AUTO_DETECT`) inside Windows WinINet `DefaultConnectionSettings`
/// and bumps the LE counter at `bytes[4..8]`. Returns `true` if flags changed.
pub fn clear_wpad_blob_flag(bytes: &mut [u8]) -> bool {
    if bytes.len() < 12 {
        return false;
    }
    let flags = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let mut next_flags = flags & !0x08;
    if (next_flags & 0x0F) == 0 {
        next_flags |= 0x01; // preserve PROXY_TYPE_DIRECT when clearing WPAD
    }
    if flags == next_flags {
        return false;
    }
    let counter = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]).wrapping_add(1);
    bytes[4..8].copy_from_slice(&counter.to_le_bytes());
    bytes[8..12].copy_from_slice(&next_flags.to_le_bytes());
    true
}

#[cfg(target_os = "windows")]
pub fn read_wpad_flags() -> (bool, bool) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
    else {
        return (false, false);
    };
    let auto_detect: u32 = key.get_value("AutoDetect").unwrap_or(0);
    let blob_wpad = hkcu
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections")
        .ok()
        .and_then(|conn| conn.get_raw_value("DefaultConnectionSettings").ok())
        .map(|val| parse_wpad_blob_flag(&val.bytes))
        .unwrap_or(false);
    (blob_wpad || auto_detect != 0, auto_detect != 0)
}

#[cfg(not(target_os = "windows"))]
pub fn read_wpad_flags() -> (bool, bool) {
    (false, false)
}

pub fn evaluate_dns_hijack(
    local_ips: &[String],
    doh_ips: &[String],
) -> (bool, bool, bool, String) {
    let mut fake_ip_detected = false;
    let mut loopback_detected = false;
    let mut local_v4: Vec<[u8; 4]> = Vec::new();
    let mut doh_v4: Vec<[u8; 4]> = Vec::new();

    for s in local_ips {
        if let Ok(ip) = s.parse::<IpAddr>() {
            if ip.is_loopback() {
                loopback_detected = true;
            }
            if let IpAddr::V4(v4) = ip {
                if is_fake_ip_v4(v4) {
                    fake_ip_detected = true;
                }
                local_v4.push(v4.octets());
            }
        }
    }
    for s in doh_ips {
        if let Ok(IpAddr::V4(v4)) = s.parse::<IpAddr>() {
            doh_v4.push(v4.octets());
        }
    }

    let exact_or_16_overlap = local_v4.iter().any(|l| {
        doh_v4
            .iter()
            .any(|d| l == d || (l[0] == d[0] && l[1] == d[1]))
    });

    if fake_ip_detected {
        return (
            true,
            loopback_detected,
            false,
            "检测到 Fake-IP (198.18.0.0/15)：当前域名的系统解析已由代理内核接管。".to_string(),
        );
    }
    if loopback_detected {
        return (
            false,
            true,
            true,
            "系统解析返回了回环地址 (127.x / ::1)，可能被 hosts 覆盖或本地规则拦截。".to_string(),
        );
    }
    if local_v4.is_empty() && doh_v4.is_empty() {
        return (
            false,
            false,
            false,
            "本地与 DoH 均未返回 IPv4 A 记录。".to_string(),
        );
    }
    if !local_v4.is_empty() && !doh_v4.is_empty() && !exact_or_16_overlap {
        return (
            false,
            false,
            true,
            "本地 DNS 与 DoH 解析结果无 /16 网段交集，存在 DNS 劫持或分流污染风险。".to_string(),
        );
    }
    (
        false,
        false,
        false,
        "本地 DNS 与权威 DoH 解析一致，未发现劫持特征。".to_string(),
    )
}

pub async fn probe_dns_hijack(host: &str) -> Result<DnsHijackReport, String> {
    let host = validate_probe_host(host)?;
    if host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok() {
        return Err("DNS 劫持检测仅支持域名，请输入合法域名（非纯 IP）".to_string());
    }
    let started = Instant::now();

    let mut local_ips: Vec<String> = Vec::new();
    let mut seen_local: HashSet<String> = HashSet::new();
    let mut ipv6_present = false;
    if let Ok(addrs) = tokio::time::timeout(
        Duration::from_millis(2500),
        lookup_host((host.as_str(), 443)),
    )
    .await
    {
        if let Ok(iter) = addrs {
            for sa in iter {
                if sa.ip().is_ipv6() {
                    ipv6_present = true;
                }
                let s = sa.ip().to_string();
                if seen_local.insert(s.clone()) {
                    local_ips.push(s);
                }
            }
        }
    }

    let client = Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_millis(4000))
        .build()
        .map_err(|e| format!("构造 DoH 客户端失败: {}", crate::toolbox::humanize_http_probe_error(&e, false, None)))?;

    let mut provider = "AliDNS DoH".to_string();
    let mut doh_ips = fetch_doh_a_records(&client, "https://dns.alidns.com/resolve", &host).await;
    if doh_ips.is_empty() {
        provider = "Cloudflare DoH".to_string();
        doh_ips = fetch_doh_a_records(
            &client,
            "https://cloudflare-dns.com/dns-query",
            &host,
        )
        .await;
    }

    let (fake_ip_detected, loopback_detected, hijack_suspected, summary) =
        evaluate_dns_hijack(&local_ips, &doh_ips);

    Ok(DnsHijackReport {
        host,
        local_ips,
        doh_ips,
        fake_ip_detected,
        loopback_detected,
        ipv6_present,
        hijack_suspected,
        provider,
        latency_ms: started.elapsed().as_millis() as u64,
        summary,
    })
}

async fn fetch_doh_a_records(client: &Client, endpoint: &str, host: &str) -> Vec<String> {
    let Ok(mut url) = Url::parse(endpoint) else {
        return Vec::new();
    };
    url.query_pairs_mut()
        .append_pair("name", host)
        .append_pair("type", "A");
    let Ok(resp) = client
        .get(url)
        .header("Accept", "application/dns-json")
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(json) = resp.json::<serde_json::Value>().await else {
        return Vec::new();
    };
    let mut ips = Vec::new();
    if let Some(arr) = json.get("Answer").and_then(|v| v.as_array()) {
        for ans in arr {
            if ans.get("type").and_then(|v| v.as_u64()) == Some(1) {
                if let Some(ip) = ans.get("data").and_then(|v| v.as_str()) {
                    let trimmed = ip.trim();
                    if !trimmed.is_empty() && !ips.iter().any(|x| x == trimmed) {
                        ips.push(trimmed.to_string());
                    }
                }
            }
        }
    }
    ips
}

pub fn compute_latency_stats(
    rounds: &[Option<u64>],
) -> (Option<u64>, Option<u64>, Option<u64>, u8, String) {
    if rounds.is_empty() {
        return (None, None, None, 100, "down".to_string());
    }
    let mut ok: Vec<u64> = rounds.iter().filter_map(|x| *x).collect();
    let total = rounds.len();
    let lost = total.saturating_sub(ok.len());
    let loss_pct = ((lost * 100) / total) as u8;
    if ok.is_empty() {
        return (None, None, None, 100, "down".to_string());
    }

    let sum: u64 = ok.iter().sum();
    let avg = sum / ok.len() as u64;

    let jitter = if ok.len() >= 2 {
        let mut diffs = 0u64;
        for pair in ok.windows(2) {
            diffs += pair[0].abs_diff(pair[1]);
        }
        Some(diffs / (ok.len() - 1) as u64)
    } else {
        Some(0)
    };

    ok.sort_unstable();
    let idx = ((ok.len() * 95 + 99) / 100)
        .saturating_sub(1)
        .min(ok.len() - 1);
    let p95 = ok[idx];

    let stability = if lost > 0 {
        "flaky"
    } else if avg >= 4000 {
        "congested"
    } else if avg >= 1800 {
        "slow"
    } else {
        "stable"
    };

    (Some(avg), Some(p95), jitter, loss_pct, stability.to_string())
}

pub async fn probe_target_latency(
    raw_url: &str,
    mixed_port: u16,
    via_proxy: bool,
) -> Result<TargetLatencyProbe, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("请输入要测速的目标 URL 或域名".to_string());
    }
    let normalized = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{}", trimmed)
    };
    let parsed = Url::parse(&normalized).map_err(|e| format!("URL 解析失败: {}", e))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 HTTP / HTTPS 协议测速".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL 缺少主机名".to_string())?
        .trim_matches(['[', ']'])
        .to_string();
    if is_blocked_local_hostname(&host) {
        return Err("出于安全限制，禁止测速本机或 .local 内网域名".to_string());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !is_public_unicast_ip(ip) {
            return Err("出于安全限制，禁止对回环或私有内网 IP 发起测速".to_string());
        }
    }

    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "无法确定目标端口".to_string())?;
    let mut resolved_ips = Vec::new();
    let mut public_addrs: Vec<SocketAddr> = Vec::new();
    if !via_proxy {
        if let Ok(Ok(iter)) =
            tokio::time::timeout(Duration::from_millis(2000), lookup_host((host.as_str(), port)))
                .await
        {
            for sa in iter {
                let ip_str = sa.ip().to_string();
                if !resolved_ips.contains(&ip_str) {
                    resolved_ips.push(ip_str);
                }
                if is_public_unicast_ip(sa.ip()) {
                    public_addrs.push(sa);
                }
            }
        }
        if resolved_ips.is_empty() || public_addrs.is_empty() {
            return Err("目标域名解析失败或仅解析为非公网 IP，已拦截直连测速".to_string());
        }
        for ip_str in &resolved_ips {
            if let Ok(ip) = ip_str.parse::<IpAddr>() {
                if !is_public_unicast_ip(ip) {
                    return Err(
                        "出于安全限制，目标域名解析包含回环或私有内网 IP，已拦截测速".to_string(),
                    );
                }
            }
        }
    }

    let mut builder = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_millis(5000))
        .user_agent("Prismline-Probe/1.0");
    if via_proxy {
        let proxy = Proxy::all(format!("http://127.0.0.1:{}", mixed_port))
            .map_err(|e| format!("构造代理客户端失败: {}", e))?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder
            .no_proxy()
            .resolve_to_addrs(&host, &public_addrs);
    }
    let client = builder
        .build()
        .map_err(|e| format!("构造测速客户端失败: {}", crate::toolbox::humanize_http_probe_error(&e, via_proxy, Some(mixed_port))))?;

    let mut rounds_ms = Vec::with_capacity(3);
    let mut last_status: Option<u16> = None;
    let mut last_error: Option<String> = None;

    for i in 0..3 {
        let t0 = Instant::now();
        match client.get(parsed.as_str()).send().await {
            Ok(resp) => {
                let code = resp.status().as_u16();
                last_status = Some(code);
                if code == 407 {
                    rounds_ms.push(None);
                    last_error = Some("代理认证失败 (HTTP 407)".to_string());
                    break;
                }
                rounds_ms.push(Some(t0.elapsed().as_millis() as u64));
            }
            Err(e) => {
                rounds_ms.push(None);
                let raw_lower = e.to_string().to_ascii_lowercase();
                last_error = Some(crate::toolbox::humanize_http_probe_error(
                    &e,
                    via_proxy,
                    Some(mixed_port),
                ));
                if raw_lower.contains("refused") || raw_lower.contains("dns") {
                    break;
                }
            }
        }
        if i < 2 {
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }
    while rounds_ms.len() < 3 {
        rounds_ms.push(None);
    }

    let (avg_ms, p95_ms, jitter_ms, loss_pct, stability) = compute_latency_stats(&rounds_ms);
    Ok(TargetLatencyProbe {
        url: normalized,
        resolved_ips,
        rounds_ms,
        avg_ms,
        p95_ms,
        jitter_ms,
        loss_pct,
        http_status: last_status,
        stability,
        via_proxy,
        error: if avg_ms.is_none() { last_error } else { None },
    })
}

/// Builds a 39-byte RFC 1035 DNS A-record query packet for `www.msftconnecttest.com`.
pub fn build_dns_query_packet(txid: u16) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(48);
    pkt.extend_from_slice(&txid.to_be_bytes());
    pkt.extend_from_slice(&0x0100u16.to_be_bytes()); // standard recursive query
    pkt.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT = 1
    pkt.extend_from_slice(&0u16.to_be_bytes()); // ANCOUNT
    pkt.extend_from_slice(&0u16.to_be_bytes()); // NSCOUNT
    pkt.extend_from_slice(&0u16.to_be_bytes()); // ARCOUNT
    for label in ["www", "msftconnecttest", "com"] {
        pkt.push(label.len() as u8);
        pkt.extend_from_slice(label.as_bytes());
    }
    pkt.push(0);
    pkt.extend_from_slice(&1u16.to_be_bytes()); // QTYPE = A
    pkt.extend_from_slice(&1u16.to_be_bytes()); // QCLASS = IN
    pkt
}

pub fn parse_dns_udp_response(buf: &[u8], expected_txid: u16) -> Result<(u16, u8, bool), String> {
    if buf.len() < 12 {
        return Err("DNS 响应报文过短".to_string());
    }
    let txid = u16::from_be_bytes([buf[0], buf[1]]);
    if txid != expected_txid {
        return Err(format!("DNS TXID 不匹配 (期望 {}, 实际 {})", expected_txid, txid));
    }
    let flags = u16::from_be_bytes([buf[2], buf[3]]);
    let rcode = (flags & 0x000F) as u8;
    let truncated = (flags & 0x0200) != 0;
    let ancount = u16::from_be_bytes([buf[6], buf[7]]);
    Ok((ancount, rcode, truncated))
}

async fn probe_udp_dns() -> DeepNetProbeItem {
    let t0 = Instant::now();
    let txid = u16::from_le_bytes([Uuid::new_v4().as_bytes()[0], Uuid::new_v4().as_bytes()[1]]);
    let pkt = build_dns_query_packet(txid);
    let res = tokio::time::timeout(Duration::from_millis(1200), async {
        let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
        sock.send_to(&pkt, "223.5.5.5:53").await.map_err(|e| e.to_string())?;
        let mut buf = [0u8; 512];
        let (n, _) = sock.recv_from(&mut buf).await.map_err(|e| e.to_string())?;
        parse_dns_udp_response(&buf[..n], txid)
    })
    .await;

    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Ok(Ok((ancount, rcode, truncated))) if rcode == 0 && ancount > 0 => DeepNetProbeItem {
            id: "udp53".to_string(),
            label: "DNS over UDP (53)".to_string(),
            status: if truncated { "warn" } else { "ok" }.to_string(),
            latency_ms,
            detail: format!("223.5.5.5:53 响应 {} 条 A 记录（RCODE=0{}）", ancount, if truncated { ", TC=1" } else { "" }),
        },
        Ok(Ok((ancount, rcode, _))) => DeepNetProbeItem {
            id: "udp53".to_string(),
            label: "DNS over UDP (53)".to_string(),
            status: "warn".to_string(),
            latency_ms,
            detail: format!("收到响应但 RCODE={}，A 记录 {} 条", rcode, ancount),
        },
        Ok(Err(e)) => DeepNetProbeItem {
            id: "udp53".to_string(),
            label: "DNS over UDP (53)".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: format!("UDP 53 查询失败: {}", e),
        },
        Err(_) => DeepNetProbeItem {
            id: "udp53".to_string(),
            label: "DNS over UDP (53)".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: "UDP 53 请求超时（可能被本地防火墙或运营商劫持丢弃）".to_string(),
        },
    }
}

/// Builds a 20-byte RFC 5389 STUN Binding Request.
pub fn build_stun_binding_request(txn_id: [u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0..2].copy_from_slice(&0x0001u16.to_be_bytes()); // Binding Request
    pkt[2..4].copy_from_slice(&0u16.to_be_bytes()); // message length 0
    pkt[4..8].copy_from_slice(&0x2112A442u32.to_be_bytes()); // magic cookie
    pkt[8..20].copy_from_slice(&txn_id);
    pkt
}

/// Parses an RFC 5389 STUN Binding Response, decoding `XOR-MAPPED-ADDRESS` (0x0020) or `MAPPED-ADDRESS` (0x0001).
pub fn parse_stun_binding_response(buf: &[u8], expected_txn: &[u8; 12]) -> Result<String, String> {
    if buf.len() < 20 {
        return Err("STUN 响应过短".to_string());
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let magic = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if msg_type != 0x0101 || magic != 0x2112A442 {
        return Err(format!("非法 STUN 响应头: type=0x{:04x}", msg_type));
    }
    if &buf[8..20] != expected_txn {
        return Err("STUN Transaction ID 不匹配".to_string());
    }
    let end = (20 + msg_len).min(buf.len());
    let mut pos = 20;
    while pos + 4 <= end {
        let attr_type = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        let attr_len = u16::from_be_bytes([buf[pos + 2], buf[pos + 3]]) as usize;
        let val_start = pos + 4;
        if val_start + attr_len > end {
            break;
        }
        let val = &buf[val_start..val_start + attr_len];
        if attr_type == 0x0020 && val.len() >= 8 && val[1] == 0x01 {
            let port = u16::from_be_bytes([val[2], val[3]]) ^ 0x2112;
            let magic_bytes = 0x2112A442u32.to_be_bytes();
            let ip = Ipv4Addr::new(
                val[4] ^ magic_bytes[0],
                val[5] ^ magic_bytes[1],
                val[6] ^ magic_bytes[2],
                val[7] ^ magic_bytes[3],
            );
            return Ok(format!("{}:{}", ip, port));
        }
        if attr_type == 0x0001 && val.len() >= 8 && val[1] == 0x01 {
            let port = u16::from_be_bytes([val[2], val[3]]);
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            return Ok(format!("{}:{}", ip, port));
        }
        let padded = (attr_len + 3) & !3;
        pos = val_start + padded;
    }
    Err("STUN 响应未携带 MAPPED-ADDRESS 属性".to_string())
}

async fn probe_stun_nat() -> DeepNetProbeItem {
    let t0 = Instant::now();
    let uid = Uuid::new_v4();
    let mut txn = [0u8; 12];
    txn.copy_from_slice(&uid.as_bytes()[..12]);
    let pkt = build_stun_binding_request(txn);

    for target in ["stun.cloudflare.com:3478", "stun.qq.com:3478"] {
        let res = tokio::time::timeout(Duration::from_millis(1400), async {
            let addrs: Vec<SocketAddr> = lookup_host(target)
                .await
                .map_err(|e| e.to_string())?
                .filter(|sa| sa.is_ipv4())
                .collect();
            let addr = *addrs
                .first()
                .ok_or_else(|| "STUN 服务器 DNS 解析为空".to_string())?;
            let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
            sock.send_to(&pkt, addr).await.map_err(|e| e.to_string())?;
            let mut buf = [0u8; 256];
            let (n, _) = sock.recv_from(&mut buf).await.map_err(|e| e.to_string())?;
            parse_stun_binding_response(&buf[..n], &txn)
        })
        .await;

        if let Ok(Ok(mapped)) = res {
            return DeepNetProbeItem {
                id: "stun".to_string(),
                label: "STUN 语音 / RTC (UDP 3478)".to_string(),
                status: "ok".to_string(),
                latency_ms: t0.elapsed().as_millis() as u64,
                detail: format!("{} 探测成功，公网映射 {}", target, mapped),
            };
        }
    }

    DeepNetProbeItem {
        id: "stun".to_string(),
        label: "STUN 语音 / RTC (UDP 3478)".to_string(),
        status: "fail".to_string(),
        latency_ms: t0.elapsed().as_millis() as u64,
        detail: "STUN 探测超时，UDP 打洞或语音通话可能受阻".to_string(),
    }
}

/// Parses an RFC 9000 Version Negotiation packet returned for an Initial with GREASE version `0x1A2A3A4A`.
pub fn parse_quic_version_negotiation(buf: &[u8]) -> Result<Vec<u32>, String> {
    if buf.len() < 7 || (buf[0] & 0x80) == 0 {
        return Err("非 QUIC Long Header 响应".to_string());
    }
    let dcid_len = buf[5] as usize;
    let scid_idx = 6 + dcid_len;
    if scid_idx >= buf.len() {
        return Err("QUIC 响应长度异常".to_string());
    }
    let scid_len = buf[scid_idx] as usize;
    let ver_start = scid_idx + 1 + scid_len;
    let mut versions = Vec::new();
    let mut pos = ver_start;
    while pos + 4 <= buf.len() {
        versions.push(u32::from_be_bytes([
            buf[pos],
            buf[pos + 1],
            buf[pos + 2],
            buf[pos + 3],
        ]));
        pos += 4;
    }
    Ok(versions)
}

async fn probe_quic_udp443() -> DeepNetProbeItem {
    let t0 = Instant::now();
    let mut pkt = vec![0u8; 1200];
    pkt[0] = 0xC0;
    pkt[1..5].copy_from_slice(&0x1A2A3A4Au32.to_be_bytes());
    pkt[5] = 8;
    pkt[6..14].copy_from_slice(&Uuid::new_v4().as_bytes()[..8]);
    pkt[14] = 0;

    let res = tokio::time::timeout(Duration::from_millis(1600), async {
        let addr = lookup_host(("www.cloudflare.com", 443))
            .await
            .map_err(|e| e.to_string())?
            .find(|sa| sa.is_ipv4())
            .ok_or_else(|| "Cloudflare DNS 解析失败".to_string())?;
        let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
        sock.send_to(&pkt, addr).await.map_err(|e| e.to_string())?;
        let mut buf = [0u8; 512];
        let (n, _) = sock.recv_from(&mut buf).await.map_err(|e| e.to_string())?;
        parse_quic_version_negotiation(&buf[..n])
    })
    .await;

    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Ok(Ok(vers)) => {
            let tag = vers
                .iter()
                .take(3)
                .map(|v| format!("0x{:08x}", v))
                .collect::<Vec<_>>()
                .join(", ");
            DeepNetProbeItem {
                id: "quic".to_string(),
                label: "QUIC / HTTP3 (UDP 443)".to_string(),
                status: "ok".to_string(),
                latency_ms,
                detail: format!("UDP 443 握手可达（协商版本: {}）", if tag.is_empty() { "v1" } else { &tag }),
            }
        }
        Ok(Err(e)) => DeepNetProbeItem {
            id: "quic".to_string(),
            label: "QUIC / HTTP3 (UDP 443)".to_string(),
            status: "warn".to_string(),
            latency_ms,
            detail: format!("QUIC UDP 443 受阻或被降级: {}", e),
        },
        Err(_) => DeepNetProbeItem {
            id: "quic".to_string(),
            label: "QUIC / HTTP3 (UDP 443)".to_string(),
            status: "warn".to_string(),
            latency_ms,
            detail: "UDP 443 QUIC 超时（浏览器将自动降级为 HTTP/2 TCP，若需低延迟请检查防火墙/QOS）".to_string(),
        },
    }
}

async fn probe_socks5_udp_associate(mixed_port: u16) -> DeepNetProbeItem {
    let t0 = Instant::now();
    let addr = format!("127.0.0.1:{}", mixed_port);
    let res = tokio::time::timeout(Duration::from_millis(600), async {
        let mut stream = TcpStream::connect(&addr).await.map_err(|e| e.to_string())?;
        stream
            .write_all(&[0x05, 0x01, 0x00])
            .await
            .map_err(|e| e.to_string())?;
        let mut auth = [0u8; 2];
        stream.read_exact(&mut auth).await.map_err(|e| e.to_string())?;
        if auth != [0x05, 0x00] {
            return Err(format!("SOCKS5 握手返回 {:02x?}", auth));
        }
        stream
            .write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .map_err(|e| e.to_string())?;
        let mut rep = [0u8; 10];
        let n = stream.read(&mut rep).await.map_err(|e| e.to_string())?;
        if n < 4 {
            return Err("UDP ASSOCIATE 响应不完整".to_string());
        }
        if rep[1] != 0x00 {
            return Err(format!("代理端口拒绝 UDP ASSOCIATE (REP=0x{:02x})", rep[1]));
        }
        let relay_port = if n >= 10 {
            u16::from_be_bytes([rep[8], rep[9]])
        } else {
            mixed_port
        };
        Ok(relay_port)
    })
    .await;

    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Ok(Ok(relay_port)) => DeepNetProbeItem {
            id: "socks5_udp".to_string(),
            label: "SOCKS5 UDP ASSOCIATE".to_string(),
            status: "ok".to_string(),
            latency_ms,
            detail: format!("本机 {} 已成功分配 UDP 中继端口 {}", addr, relay_port),
        },
        Ok(Err(e)) => DeepNetProbeItem {
            id: "socks5_udp".to_string(),
            label: "SOCKS5 UDP ASSOCIATE".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: format!("本机端口 {} UDP 中继不可用: {}", addr, e),
        },
        Err(_) => DeepNetProbeItem {
            id: "socks5_udp".to_string(),
            label: "SOCKS5 UDP ASSOCIATE".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: format!("本机端口 {} 连接超时，请确认内核已启动", addr),
        },
    }
}

async fn probe_captive_portal() -> DeepNetProbeItem {
    let t0 = Instant::now();
    let res = tokio::time::timeout(Duration::from_millis(2000), async {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .user_agent("Microsoft NCSI")
            .timeout(Duration::from_millis(1800))
            .build()
            .map_err(|e| crate::toolbox::humanize_http_probe_error(&e, false, None))?;
        let resp = client
            .get("http://www.msftconnecttest.com/connecttest.txt")
            .send()
            .await
            .map_err(|e| crate::toolbox::humanize_http_probe_error(&e, false, None))?;
        let status = resp.status().as_u16();
        let location = resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let body = resp.text().await.unwrap_or_default();
        Ok::<(u16, String, String), String>((status, location, body))
    })
    .await;

    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Ok(Ok((200, _, body))) if body.contains("Microsoft Connect Test") => DeepNetProbeItem {
            id: "captive_portal".to_string(),
            label: "Captive Portal 认证门户".to_string(),
            status: "ok".to_string(),
            latency_ms,
            detail: "直连 NCSI 校验正常，当前网络无网页认证劫持".to_string(),
        },
        Ok(Ok((status, loc, _))) => DeepNetProbeItem {
            id: "captive_portal".to_string(),
            label: "Captive Portal 认证门户".to_string(),
            status: "warn".to_string(),
            latency_ms,
            detail: format!(
                "检测到疑难门户跳转 (HTTP {}{})",
                status,
                if loc.is_empty() {
                    String::new()
                } else {
                    format!(" -> {}", loc)
                }
            ),
        },
        Ok(Err(e)) => DeepNetProbeItem {
            id: "captive_portal".to_string(),
            label: "Captive Portal 认证门户".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: format!("NCSI 直连检测失败: {}", e),
        },
        Err(_) => DeepNetProbeItem {
            id: "captive_portal".to_string(),
            label: "Captive Portal 认证门户".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: "NCSI 直连检测超时".to_string(),
        },
    }
}

pub fn run_pmtu_ping_once(host: &str, payload_len: u16) -> (bool, bool, String) {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let len_str = payload_len.to_string();
        let mut cmd = Command::new("ping");
        cmd.args(["-n", "1", "-w", "1000", "-f", "-l", &len_str, host]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        match cmd.output() {
            Ok(out) => {
                let text = format!(
                    "{}\n{}",
                    decode_console_bytes(&out.stdout),
                    decode_console_bytes(&out.stderr)
                );
                let lower = text.to_ascii_lowercase();
                let df_err = lower.contains("fragmented")
                    || lower.contains("df set")
                    || text.contains("拆分数据包")
                    || text.contains("需要分段");
                (out.status.success(), df_err, text)
            }
            Err(e) => (false, false, e.to_string()),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (host, payload_len);
        (false, false, "非 Windows 环境".to_string())
    }
}

async fn probe_pmtu_blackhole(host: String) -> DeepNetProbeItem {
    let t0 = Instant::now();
    let res = tokio::task::spawn_blocking(move || {
        let (ok_1372, _, _) = run_pmtu_ping_once(&host, 1372);
        let (ok_1472, df_1472, _) = run_pmtu_ping_once(&host, 1472);
        (host, ok_1372, ok_1472, df_1472)
    })
    .await;

    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Ok((host, true, true, false)) => DeepNetProbeItem {
            id: "pmtu".to_string(),
            label: "PMTU / 分片黑洞".to_string(),
            status: "ok".to_string(),
            latency_ms,
            detail: format!("{} 支持 1500B 不分片标准 MTU", host),
        },
        Ok((host, true, false, _)) | Ok((host, true, _, true)) => DeepNetProbeItem {
            id: "pmtu".to_string(),
            label: "PMTU / 分片黑洞".to_string(),
            status: "warn".to_string(),
            latency_ms,
            detail: format!(
                "{} 1372B 可达但 1472B DF 分片受限，建议在设置 -> 代理与内核将 TUN MTU 调整为 1380-1400",
                host
            ),
        },
        Ok((host, false, false, _)) => DeepNetProbeItem {
            id: "pmtu".to_string(),
            label: "PMTU / 分片黑洞".to_string(),
            status: "warn".to_string(),
            latency_ms,
            detail: format!("{} ICMP 探测无响应（目标可能禁 ping，不代表链路断开）", host),
        },
        _ => DeepNetProbeItem {
            id: "pmtu".to_string(),
            label: "PMTU / 分片黑洞".to_string(),
            status: "fail".to_string(),
            latency_ms,
            detail: "PMTU 探测任务执行异常".to_string(),
        },
    }
}

pub async fn run_deep_net_probes(
    mixed_port: u16,
    pmtu_host: Option<&str>,
) -> DeepNetProbesReport {
    let target_host = pmtu_host
        .and_then(|h| validate_probe_host(h).ok())
        .filter(|h| {
            !is_blocked_local_hostname(h)
                && h.trim_matches(['[', ']'])
                    .parse::<IpAddr>()
                    .map(is_public_unicast_ip)
                    .unwrap_or(true)
        })
        .unwrap_or_else(|| "223.5.5.5".to_string());

    let (wpad_enabled, wpad_auto_detect) = read_wpad_flags();
    let (udp53, stun, quic, socks5_udp, captive, pmtu) = tokio::join!(
        probe_udp_dns(),
        probe_stun_nat(),
        probe_quic_udp443(),
        probe_socks5_udp_associate(mixed_port),
        probe_captive_portal(),
        probe_pmtu_blackhole(target_host),
    );

    DeepNetProbesReport {
        tested_at: Utc::now().to_rfc3339(),
        wpad_enabled,
        wpad_auto_detect,
        items: vec![udp53, stun, quic, socks5_udp, captive, pmtu],
    }
}

pub fn parse_uwp_loopback_output(text: &str) -> Vec<UwpLoopbackApp> {
    let mut apps = Vec::new();
    let mut current_name: Option<String> = None;

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            current_name = None;
            continue;
        }
        if let Some((raw_key, val)) = line.split_once([':', '：']) {
            let key = raw_key.trim().to_ascii_lowercase();
            let v = val.trim().to_string();
            if key == "name" || key == "名称" || key == "appcontainer name" || key == "包名称" {
                if !v.is_empty() {
                    current_name = Some(v);
                }
            } else if key == "sid" && !v.is_empty() {
                let name = current_name.take().unwrap_or_else(|| v.clone());
                apps.push(UwpLoopbackApp { name, sid: v });
            }
        }
    }
    apps
}

pub fn list_uwp_loopback_exemptions() -> Result<Vec<UwpLoopbackApp>, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let mut cmd = Command::new("CheckNetIsolation.exe");
        cmd.args(["LoopbackExempt", "-s"]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd
            .output()
            .map_err(|e| format!("无法调用 CheckNetIsolation.exe: {}", e))?;
        if !out.status.success() {
            let msg = decode_console_bytes(&out.stderr);
            return Err(format!("查询 UWP 回环豁免列表失败: {}", msg.trim()));
        }
        let stdout = decode_console_bytes(&out.stdout);
        Ok(parse_uwp_loopback_output(&stdout))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_clear_wpad_blob_flag_checks_bit_08() {
        let mut off = vec![0x46, 0, 0, 0, 1, 0, 0, 0, 0x01, 0, 0, 0];
        assert!(!parse_wpad_blob_flag(&off));
        assert!(!clear_wpad_blob_flag(&mut off));
        off[8] = 0x09; // DIRECT | AUTO_DETECT
        assert!(parse_wpad_blob_flag(&off));
        assert!(clear_wpad_blob_flag(&mut off));
        assert!(!parse_wpad_blob_flag(&off));
        assert_eq!(off[8], 0x01);
        assert_eq!(u32::from_le_bytes([off[4], off[5], off[6], off[7]]), 2);

        let mut only_wpad = vec![0x46, 0, 0, 0, 0, 0, 0, 0, 0x08, 0, 0, 0];
        assert!(clear_wpad_blob_flag(&mut only_wpad));
        assert_eq!(only_wpad[8], 0x01);
        assert!(!parse_wpad_blob_flag(&[0x46, 0, 0]));
    }

    #[test]
    fn validate_probe_host_rejects_flag_injection_and_invalid_chars() {
        assert!(validate_probe_host("-f").is_err());
        assert!(validate_probe_host(".evil.com").is_err());
        assert!(validate_probe_host("bad host").is_err());
        assert!(validate_probe_host("223.5.5.5").is_ok());
        assert!(validate_probe_host("api.github.com").is_ok());
    }

    #[test]
    fn ssrf_guards_block_ipv4_mapped_v6_and_trailing_dot_local_hosts() {
        let mapped_loopback: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        let mapped_meta: IpAddr = "::ffff:169.254.169.254".parse().unwrap();
        let compat_loopback: IpAddr = "::127.0.0.1".parse().unwrap();
        let doc_v6: IpAddr = "2001:db8::1".parse().unwrap();
        let nat64_v6: IpAddr = "64:ff9b::127.0.0.1".parse().unwrap();
        let public_v6: IpAddr = "2606:4700:4700::1111".parse().unwrap();

        assert!(!is_public_unicast_ip(mapped_loopback));
        assert!(!is_public_unicast_ip(mapped_meta));
        assert!(!is_public_unicast_ip(compat_loopback));
        assert!(!is_public_unicast_ip(doc_v6));
        assert!(!is_public_unicast_ip(nat64_v6));
        assert!(is_public_unicast_ip(public_v6));

        assert!(is_blocked_local_hostname("localhost."));
        assert!(is_blocked_local_hostname("foo.local."));
        assert!(is_blocked_local_hostname("sub.localhost."));
        assert!(!is_blocked_local_hostname("github.com"));
    }

    #[test]
    fn evaluates_dns_hijack_and_fake_ip_correctly() {
        let (fk, lb, hj, _) = evaluate_dns_hijack(&["198.18.0.25".into()], &["104.18.1.1".into()]);
        assert!(fk && !lb && !hj);

        let (_, _, hj_same_16, _) =
            evaluate_dns_hijack(&["104.18.22.9".into()], &["104.18.1.1".into()]);
        assert!(!hj_same_16);

        let (_, _, hj_mismatch, _) =
            evaluate_dns_hijack(&["183.2.172.42".into()], &["140.82.114.4".into()]);
        assert!(hj_mismatch);

        let (_, lb_flag, hj_lb, _) =
            evaluate_dns_hijack(&["127.0.0.1".into()], &["1.1.1.1".into()]);
        assert!(lb_flag && hj_lb);
    }

    #[test]
    fn parses_dns_stun_quic_and_uwp_packets() {
        let dns_pkt = build_dns_query_packet(0xABCD);
        assert_eq!(dns_pkt[0], 0xAB);
        assert_eq!(dns_pkt[1], 0xCD);
        let mut fake_resp = dns_pkt[..12].to_vec();
        fake_resp[2] = 0x81;
        fake_resp[3] = 0x80;
        fake_resp[7] = 2; // ANCOUNT=2
        let (ancount, rcode, tc) = parse_dns_udp_response(&fake_resp, 0xABCD).unwrap();
        assert_eq!((ancount, rcode, tc), (2, 0, false));

        let txn = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let req = build_stun_binding_request(txn);
        assert_eq!(&req[4..8], &[0x21, 0x12, 0xA4, 0x42]);
        let mut stun_resp = Vec::new();
        stun_resp.extend_from_slice(&0x0101u16.to_be_bytes());
        stun_resp.extend_from_slice(&12u16.to_be_bytes());
        stun_resp.extend_from_slice(&0x2112A442u32.to_be_bytes());
        stun_resp.extend_from_slice(&txn);
        stun_resp.extend_from_slice(&0x0020u16.to_be_bytes()); // XOR-MAPPED-ADDRESS
        stun_resp.extend_from_slice(&8u16.to_be_bytes());
        stun_resp.extend_from_slice(&[0x00, 0x01]); // family IPv4
        stun_resp.extend_from_slice(&(3478u16 ^ 0x2112).to_be_bytes());
        stun_resp.extend_from_slice(&[1 ^ 0x21, 2 ^ 0x12, 3 ^ 0xA4, 4 ^ 0x42]);
        let mapped = parse_stun_binding_response(&stun_resp, &txn).unwrap();
        assert_eq!(mapped, "1.2.3.4:3478");

        let quic_vn = vec![0x80, 0, 0, 0, 0, 2, 0xaa, 0xbb, 1, 0xcc, 0, 0, 0, 1];
        let vers = parse_quic_version_negotiation(&quic_vn).unwrap();
        assert_eq!(vers, vec![1]);

        let uwp_text = "Name: Microsoft.WindowsStore\nSID: S-1-15-2-123\n\n名称：Microsoft.Edge\nSID：S-1-15-2-456\n";
        let apps = parse_uwp_loopback_output(uwp_text);
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0].name, "Microsoft.WindowsStore");
        assert_eq!(apps[1].sid, "S-1-15-2-456");
    }

    #[test]
    fn latency_stats_computes_avg_p95_jitter_and_stability() {
        let (avg, p95, jit, loss, st) = compute_latency_stats(&[Some(100), Some(140), Some(120)]);
        assert_eq!((avg, p95, jit, loss), (Some(120), Some(140), Some(30), 0));
        assert_eq!(st, "stable");

        let (_, _, _, loss_down, st_down) = compute_latency_stats(&[None, None, None]);
        assert_eq!(loss_down, 100);
        assert_eq!(st_down, "down");
    }
}
