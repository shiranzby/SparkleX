use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinHandle;

pub const DEFAULT_PAC_PORT: u16 = 17899;
pub const PAC_PATH: &str = "/proxy.pac";
const MAX_HTTP_REQ_BYTES: usize = 8 * 1024;
const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(3);

pub fn default_pac_bypass_list() -> Vec<String> {
    vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "*.local".to_string(),
        "*.lan".to_string(),
    ]
}

pub fn build_pac_url(pac_port: u16) -> String {
    let port = if (1024..=65534).contains(&pac_port) {
        pac_port
    } else {
        DEFAULT_PAC_PORT
    };
    format!("http://127.0.0.1:{}{}", port, PAC_PATH)
}

fn sanitize_pac_pattern(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return None;
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, '\0' | '\u{2028}' | '\u{2029}'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn escape_js_line_separators(json: String) -> String {
    json.replace('\u{2028}', r"\u2028")
        .replace('\u{2029}', r"\u2029")
}

fn is_allowed_pac_host(host_header: &str) -> bool {
    let trimmed = host_header.trim();
    if trimmed.is_empty() {
        return false;
    }
    let host_only = strip_optional_port(trimmed);
    host_only.eq_ignore_ascii_case("127.0.0.1")
        || host_only.eq_ignore_ascii_case("localhost")
        || host_only == "::1"
}

fn parse_ipv4_cidr(raw: &str) -> Option<(String, String)> {
    let (ip_str, prefix_str) = raw.split_once('/')?;
    let ip: Ipv4Addr = ip_str.trim().parse().ok()?;
    let prefix: u32 = prefix_str.trim().parse().ok()?;
    if prefix > 32 {
        return None;
    }
    let mask_u32 = if prefix == 0 {
        0u32
    } else {
        !0u32 << (32 - prefix)
    };
    let net = Ipv4Addr::from(u32::from(ip) & mask_u32);
    let mask = Ipv4Addr::from(mask_u32);
    Some((net.to_string(), mask.to_string()))
}

fn strip_optional_port(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix('[') {
        if let Some((inside, rest)) = after_open.split_once(']') {
            let rest_trimmed = rest.trim();
            if rest_trimmed.is_empty()
                || (rest_trimmed.starts_with(':')
                    && rest_trimmed.len() > 1
                    && rest_trimmed[1..].chars().all(|c| c.is_ascii_digit()))
            {
                return inside.trim();
            }
            return trimmed;
        }
    }
    if trimmed.contains('/') {
        return trimmed;
    }
    if trimmed.matches(':').count() == 1 {
        if let Some((host, port)) = trimmed.split_once(':') {
            if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) {
                return host.trim();
            }
        }
    }
    trimmed
}

/// Generates a standards-compliant `FindProxyForURL(url, host)` PAC script.
/// All user-supplied bypass entries are JSON-encoded to eliminate JavaScript injection risks.
pub fn generate_pac_script(
    mixed_port: u16,
    custom_bypass: &[String],
    lan_targets: &[String],
    overlay_domains: &[String],
) -> String {
    let mut exact_and_suffix: Vec<String> = Vec::new();
    let mut cidr_bypass: Vec<(String, String)> = Vec::new();
    let mut push_unique = |raw: &str| {
        if let Some(clean) = sanitize_pac_pattern(raw) {
            if !exact_and_suffix.iter().any(|x| x.eq_ignore_ascii_case(&clean)) {
                exact_and_suffix.push(clean);
            }
        }
    };
    for p in custom_bypass {
        let trimmed = p.trim();
        if let Some(pair) = parse_ipv4_cidr(trimmed) {
            if !cidr_bypass.contains(&pair) {
                cidr_bypass.push(pair);
            }
        } else {
            push_unique(trimmed);
        }
    }
    for t in lan_targets {
        let trimmed = t.trim();
        if let Some(pair) = parse_ipv4_cidr(trimmed) {
            if !cidr_bypass.contains(&pair) {
                cidr_bypass.push(pair);
            }
            continue;
        }
        let bare = strip_optional_port(trimmed);
        if let Some(pair) = parse_ipv4_cidr(bare) {
            if !cidr_bypass.contains(&pair) {
                cidr_bypass.push(pair);
            }
        } else if bare.contains(':') && bare.contains('/') {
            // Preserve raw IPv6 CIDR prefixes only for exact non-truncated entries; do not corrupt into prefixless IP.
            continue;
        } else if let Some((ip, _)) = bare.split_once('/') {
            push_unique(ip.trim());
        } else {
            push_unique(bare);
        }
    }
    for d in overlay_domains {
        let trimmed = d.trim();
        let norm = if let Some(rest) = trimmed.strip_prefix("+.") {
            format!("*.{}", rest)
        } else if let Some(rest) = trimmed.strip_prefix('.') {
            format!("*.{}", rest)
        } else {
            trimmed.to_string()
        };
        push_unique(&norm);
    }

    let patterns_json = escape_js_line_separators(
        serde_json::to_string(&exact_and_suffix).unwrap_or_else(|_| "[]".to_string()),
    );
    let cidr_json = escape_js_line_separators(
        serde_json::to_string(&cidr_bypass).unwrap_or_else(|_| "[]".to_string()),
    );
    let proxy_return = format!("PROXY 127.0.0.1:{}; DIRECT", mixed_port);
    let proxy_return_json = escape_js_line_separators(
        serde_json::to_string(&proxy_return).unwrap_or_else(|_| r#""DIRECT""#.to_string()),
    );

    format!(
        r#"// Prismline Auto-Generated PAC Script
function FindProxyForURL(url, host) {{
  var h = (host || "").toLowerCase();
  if (h.length >= 2 && h.charAt(0) === "[" && h.charAt(h.length - 1) === "]") {{
    h = h.substring(1, h.length - 1);
  }}
  if (h === "") return "DIRECT";
  if (h.indexOf(":") !== -1) {{
    if (h === "::1" || h === "::" || h === "0:0:0:0:0:0:0:1" || h === "0:0:0:0:0:0:0:0") return "DIRECT";
    if (/^(fc|fd)[0-9a-f]{{2}}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return "DIRECT";
  }} else if (isPlainHostName(h)) {{
    return "DIRECT";
  }}
  if (h === "localhost" || dnsDomainIs(h, ".localhost") || dnsDomainIs(h, ".local") || dnsDomainIs(h, ".lan")) {{
    return "DIRECT";
  }}
  if (/^\d{{1,3}}(\.\d{{1,3}}){{3}}$/.test(h)) {{
    if (isInNet(h, "127.0.0.0", "255.0.0.0")) return "DIRECT";
    if (isInNet(h, "10.0.0.0", "255.0.0.0")) return "DIRECT";
    if (isInNet(h, "172.16.0.0", "255.240.0.0")) return "DIRECT";
    if (isInNet(h, "192.168.0.0", "255.255.0.0")) return "DIRECT";
    if (isInNet(h, "169.254.0.0", "255.255.0.0")) return "DIRECT";
    if (isInNet(h, "100.64.0.0", "255.192.0.0")) return "DIRECT";
    if (isInNet(h, "0.0.0.0", "255.0.0.0")) return "DIRECT";
    var cidrBypass = {cidr_json};
    for (var c = 0; c < cidrBypass.length; c++) {{
      if (isInNet(h, cidrBypass[c][0], cidrBypass[c][1])) return "DIRECT";
    }}
  }}
  var bypass = {patterns_json};
  for (var i = 0; i < bypass.length; i++) {{
    var p = String(bypass[i] || "").toLowerCase();
    if (!p) continue;
    if (p.indexOf("*.") === 0) {{
      var suf = p.substring(1);
      if (h === suf.substring(1) || dnsDomainIs(h, suf)) return "DIRECT";
    }} else if (shExpMatch(h, p) || h === p) {{
      return "DIRECT";
    }}
  }}
  return {proxy_return_json};
}}
"#,
        cidr_json = cidr_json,
        patterns_json = patterns_json,
        proxy_return_json = proxy_return_json
    )
}

async fn handle_pac_http_client(mut stream: TcpStream, script: Arc<RwLock<String>>) {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 512];
    let head_end = tokio::time::timeout(HTTP_READ_TIMEOUT, async {
        loop {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                return Ok(pos + 4);
            }
            let remaining = MAX_HTTP_REQ_BYTES.saturating_sub(buf.len());
            if remaining == 0 {
                return Err(());
            }
            let max_read = remaining.min(tmp.len());
            let n = stream
                .read(&mut tmp[..max_read])
                .await
                .map_err(|_| ())?;
            if n == 0 {
                return Err(());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
    })
    .await;

    let Ok(Ok(end)) = head_end else {
        return;
    };
    let head = String::from_utf8_lossy(&buf[..end]);
    let mut lines = head.lines();
    let req_line = lines.next().unwrap_or("");
    let host_headers: Vec<&str> = lines
        .filter_map(|line| {
            let (name, val) = line.split_once(':')?;
            if name.trim().eq_ignore_ascii_case("host") {
                Some(val.trim())
            } else {
                None
            }
        })
        .collect();
    let host_valid = host_headers.len() == 1 && is_allowed_pac_host(host_headers[0]);
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("");
    let path_only = raw_target.split('?').next().unwrap_or("");

    let (status, content_type, body) = if !host_valid {
        (
            "403 Forbidden",
            "text/plain; charset=utf-8",
            "Forbidden\n".to_string(),
        )
    } else if method != "GET" && method != "HEAD" {
        (
            "405 Method Not Allowed",
            "text/plain; charset=utf-8",
            "Method Not Allowed\n".to_string(),
        )
    } else if path_only == PAC_PATH {
        let pac = script.read().map(|g| g.clone()).unwrap_or_default();
        (
            "200 OK",
            "application/x-ns-proxy-autoconfig; charset=utf-8",
            pac,
        )
    } else {
        (
            "404 Not Found",
            "text/plain; charset=utf-8",
            "Not Found\n".to_string(),
        )
    };

    let body_bytes = body.as_bytes();
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        status,
        content_type,
        body_bytes.len()
    );
    let _ = tokio::time::timeout(HTTP_READ_TIMEOUT, async {
        if stream.write_all(header.as_bytes()).await.is_ok() && method != "HEAD" {
            let _ = stream.write_all(body_bytes).await;
        }
        let _ = stream.shutdown().await;
    })
    .await;
}

struct PacServerInner {
    generation: u64,
    running: bool,
    bound_addr: Option<SocketAddr>,
    shutdown_tx: Option<watch::Sender<bool>>,
    accept_handle: Option<JoinHandle<()>>,
    script: Arc<RwLock<String>>,
}

pub struct PacServerManager {
    reconcile_lock: tokio::sync::Mutex<()>,
    inner: Mutex<PacServerInner>,
}

impl Default for PacServerManager {
    fn default() -> Self {
        Self {
            reconcile_lock: tokio::sync::Mutex::new(()),
            inner: Mutex::new(PacServerInner {
                generation: 0,
                running: false,
                bound_addr: None,
                shutdown_tx: None,
                accept_handle: None,
                script: Arc::new(RwLock::new(generate_pac_script(17890, &[], &[], &[]))),
            }),
        }
    }
}

impl Drop for PacServerManager {
    fn drop(&mut self) {
        self.stop();
    }
}

impl PacServerManager {
    pub fn stop(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.generation = inner.generation.wrapping_add(1);
            if let Some(tx) = inner.shutdown_tx.take() {
                let _ = tx.send(true);
            }
            if let Some(h) = inner.accept_handle.take() {
                h.abort();
            }
            inner.running = false;
            inner.bound_addr = None;
        }
    }

    pub fn is_running(&self) -> bool {
        self.inner.lock().map(|i| i.running).unwrap_or(false)
    }

    pub fn bound_addr(&self) -> Option<SocketAddr> {
        self.inner.lock().ok().and_then(|i| i.bound_addr)
    }

    pub async fn reconcile(
        &self,
        enabled: bool,
        pac_port: u16,
        script_text: String,
    ) -> Result<Option<SocketAddr>, String> {
        let _guard = self.reconcile_lock.lock().await;
        if !enabled {
            self.stop();
            if let Ok(inner) = self.inner.lock() {
                if let Ok(mut w) = inner.script.write() {
                    *w = script_text;
                }
            }
            return Ok(None);
        }

        let same_port = self
            .inner
            .lock()
            .ok()
            .and_then(|inner| {
                if inner.running {
                    inner.bound_addr.filter(|a| pac_port == 0 || a.port() == pac_port)
                } else {
                    None
                }
            });

        if let Some(addr) = same_port {
            if let Ok(inner) = self.inner.lock() {
                if let Ok(mut w) = inner.script.write() {
                    *w = script_text;
                }
            }
            return Ok(Some(addr));
        }

        let (start_gen, script_arc) = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "PAC 服务状态锁不可用".to_string())?;
            inner.generation = inner.generation.wrapping_add(1);
            (inner.generation, inner.script.clone())
        };

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, pac_port))
            .await
            .map_err(|e| format!("绑定 PAC 服务端口 127.0.0.1:{} 失败: {}", pac_port, e))?;
        let bound_addr = listener
            .local_addr()
            .map_err(|e| format!("读取 PAC 监听地址失败: {}", e))?;

        if let Ok(mut w) = script_arc.write() {
            *w = script_text;
        }

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let conn_sem = Arc::new(Semaphore::new(64));
        let script_for_task = Arc::clone(&script_arc);
        let accept_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _)) => {
                                let Ok(permit) = conn_sem.clone().try_acquire_owned() else {
                                    drop(stream);
                                    continue;
                                };
                                let sc = Arc::clone(&script_for_task);
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    handle_pac_http_client(stream, sc).await;
                                });
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                        }
                    }
                }
            }
        });

        let mut inner = self
            .inner
            .lock()
            .map_err(|_| {
                let _ = shutdown_tx.send(true);
                accept_handle.abort();
                "PAC 服务状态锁不可用".to_string()
            })?;
        if inner.generation != start_gen {
            let _ = shutdown_tx.send(true);
            accept_handle.abort();
            return Ok(None);
        }
        if let Some(old_tx) = inner.shutdown_tx.take() {
            let _ = old_tx.send(true);
        }
        if let Some(old_h) = inner.accept_handle.take() {
            old_h.abort();
        }
        inner.running = true;
        inner.bound_addr = Some(bound_addr);
        inner.shutdown_tx = Some(shutdown_tx);
        inner.accept_handle = Some(accept_handle);
        Ok(Some(bound_addr))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pac_script_escapes_injection_and_normalizes_domains() {
        let bypass = vec![
            "*.corp.example".to_string(),
            "\"]; alert(1); //".to_string(),
            "bad\nline".to_string(),
        ];
        let script = generate_pac_script(
            17890,
            &bypass,
            &["192.168.50.0/24".to_string()],
            &["+.ts.net".to_string()],
        );
        assert!(script.contains("PROXY 127.0.0.1:17890; DIRECT"));
        assert!(script.contains("*.corp.example"));
        assert!(script.contains("*.ts.net"));
        assert!(script.contains(r#"["192.168.50.0","255.255.255.0"]"#));
        assert!(script.contains(r#"\"]; alert(1); //"#));
        assert!(!script.contains("bad\nline"));
    }

    #[test]
    fn pac_script_handles_ipv4_cidr_and_ipv6_lan_targets() {
        let lan_targets = vec![
            "198.51.100.7/24".to_string(),
            "203.0.113.10:8080".to_string(),
            "fd00::1".to_string(),
            "[fd00::2]:9090".to_string(),
        ];
        let script = generate_pac_script(17890, &[], &lan_targets, &[]);
        assert!(script.contains(r#"["198.51.100.0","255.255.255.0"]"#));
        assert!(script.contains(r#""203.0.113.10""#));
        assert!(script.contains(r#""fd00::1""#));
        assert!(script.contains(r#""fd00::2""#));
        assert!(!script.contains(r#""fd00""#));
        assert!(script.contains(r#"h.indexOf(":") !== -1"#));
        assert!(script.contains(r#"/^(fc|fd)[0-9a-f]{2}:/i.test(h)"#));
    }

    #[test]
    fn pac_script_rejects_and_escapes_js_line_separators() {
        let script = generate_pac_script(
            17890,
            &["evil\u{2028}pattern".to_string(), "bad\u{2029}line".to_string()],
            &[],
            &[],
        );
        assert!(!script.contains('\u{2028}'));
        assert!(!script.contains('\u{2029}'));
        assert_eq!(escape_js_line_separators("a\u{2028}b\u{2029}c".to_string()), r"a\u2028b\u2029c");
    }

    #[tokio::test]
    async fn pac_server_serves_script_handles_404_405_and_reloads_cleanly() {
        let mgr = PacServerManager::default();
        let addr = mgr
            .reconcile(true, 0, generate_pac_script(17890, &[], &[], &[]))
            .await
            .unwrap()
            .expect("bound addr");

        let send_raw = |req: &str| {
            let req = req.to_string();
            async move {
                let mut s = TcpStream::connect(addr).await.unwrap();
                s.write_all(req.as_bytes()).await.unwrap();
                let mut resp = Vec::new();
                s.read_to_end(&mut resp).await.unwrap();
                String::from_utf8_lossy(&resp).to_string()
            }
        };

        let ok = send_raw("GET /proxy.pac?v=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(ok.starts_with("HTTP/1.1 200 OK"));
        assert!(ok.contains("application/x-ns-proxy-autoconfig"));
        assert!(ok.contains("X-Content-Type-Options: nosniff"));
        assert!(ok.contains("FindProxyForURL"));

        let not_found = send_raw("GET /other HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(not_found.starts_with("HTTP/1.1 404 Not Found"));

        let bad_method = send_raw("POST /proxy.pac HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(bad_method.starts_with("HTTP/1.1 405 Method Not Allowed"));

        let bad_host = send_raw("GET /proxy.pac HTTP/1.1\r\nHost: evil.example\r\n\r\n").await;
        assert!(bad_host.starts_with("HTTP/1.1 403 Forbidden"));

        let dup_host = send_raw("GET /proxy.pac HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.example\r\n\r\n").await;
        assert!(dup_host.starts_with("HTTP/1.1 403 Forbidden"));

        // Hot-reload script without rebinding port
        let addr2 = mgr
            .reconcile(true, addr.port(), generate_pac_script(18890, &[], &[], &[]))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(addr2, addr);
        let ok2 = send_raw("GET /proxy.pac HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(ok2.contains("PROXY 127.0.0.1:18890; DIRECT"));

        mgr.stop();
        assert!(!mgr.is_running());
    }
}
