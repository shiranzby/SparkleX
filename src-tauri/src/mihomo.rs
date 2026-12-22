use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use serde::{Deserialize, Serialize};

use crate::models::{
    AppSettings, CloseConnectionsResult, ConnectionItem, CoreReleaseCheck, CoreStatus,
    GeoAssetInfo, ProxiesSnapshot, ProxyGroupView, ProxyNodeDetail, ProxyProviderView,
    RuleProviderView,
};
use crate::storage::runtime_config_path;

const MAX_LOG_LINES: usize = 1000;
const STARTUP_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const STARTUP_PROBE_INTERVAL: Duration = Duration::from_millis(100);

pub struct MihomoManager {
    pub child: Mutex<Option<Child>>,
    pub last_error: Mutex<Option<String>>,
    pub version: Mutex<Option<String>>,
    pub started_at_ms: Mutex<Option<i64>>,
    pub log_buffer: Arc<Mutex<Vec<String>>>,
    pub http_client: Client,
    pub apply_lock: tokio::sync::Mutex<()>,
}

impl Default for MihomoManager {
    fn default() -> Self {
        let http_client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| Client::new());

        Self {
            child: Mutex::new(None),
            last_error: Mutex::new(None),
            version: Mutex::new(None),
            started_at_ms: Mutex::new(None),
            log_buffer: Arc::new(Mutex::new(Vec::new())),
            http_client,
            apply_lock: tokio::sync::Mutex::new(()),
        }
    }
}

impl Drop for MihomoManager {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// Validates `controller_secret` against HTTP header constraints (visible ASCII `0x20..=0x7E` only).
pub fn validate_controller_secret(secret: &str) -> Result<(), String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if !trimmed.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
        return Err(
            "无效控制器密钥：仅允许可见 ASCII 字符（不支持中文、Emoji 或换行/控制字符）"
                .to_string(),
        );
    }
    HeaderValue::from_str(&format!("Bearer {}", trimmed))
        .map(|_| ())
        .map_err(|e| format!("无效控制器密钥: {}", e))
}

/// RFC 3986 path-segment percent encoding: encodes spaces as `%20` (never `+`)
/// along with any non-unreserved bytes such as Emoji, CJK, `/`, `?`, `#`, `%`.
pub fn validate_controller_segment(label: &str, segment: &str) -> Result<String, String> {
    let trimmed = segment.trim();
    if trimmed.is_empty() {
        return Err(format!("{}不能为空", label));
    }
    if trimmed == "." || trimmed == ".." {
        return Err(format!("{}不能为 '.' 或 '..'", label));
    }
    Ok(trimmed.to_string())
}

pub fn encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len() * 3);
    for byte in segment.as_bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn push_log_to_buffer(buf: &Arc<Mutex<Vec<String>>>, line: String) {
    let cleaned = line.trim_end_matches(['\r', '\n']).to_string();
    if cleaned.is_empty() {
        return;
    }
    if let Ok(mut logs) = buf.lock() {
        logs.push(cleaned);
        if logs.len() > MAX_LOG_LINES {
            let overflow = logs.len() - MAX_LOG_LINES;
            logs.drain(0..overflow);
        }
    }
}

fn spawn_log_reader<R: Read + Send + 'static>(
    reader: R,
    buf: Arc<Mutex<Vec<String>>>,
    is_stderr: bool,
) {
    std::thread::spawn(move || {
        let mut br = BufReader::new(reader);
        let mut raw = Vec::with_capacity(256);
        loop {
            raw.clear();
            match br.read_until(b'\n', &mut raw) {
                Ok(0) => break,
                Ok(_) => {
                    let text = String::from_utf8_lossy(&raw).trim_end_matches(['\r', '\n']).to_string();
                    if text.is_empty() {
                        continue;
                    }
                    let line = if is_stderr && !text.starts_with("time=") {
                        format!("[stderr] {}", text)
                    } else {
                        text
                    };
                    push_log_to_buffer(&buf, line);
                }
                Err(e) => {
                    push_log_to_buffer(&buf, format!("[SparkleX] 读取内核输出流失败: {}", e));
                    break;
                }
            }
        }
    });
}

impl MihomoManager {
    pub fn push_log(&self, line: String) {
        push_log_to_buffer(&self.log_buffer, line);
    }

    pub fn resolve_binary(base: &Path, configured: Option<&str>) -> Option<PathBuf> {
        if let Some(p) = configured.filter(|s| !s.trim().is_empty()) {
            let candidate = PathBuf::from(p.trim());
            if candidate.is_file() {
                return Some(candidate);
            }
            return None;
        }
        let own = base.join("bin").join("mihomo.exe");
        if own.is_file() {
            return Some(own);
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                for rel in ["mihomo.exe", r"resources\sidecar\mihomo.exe"] {
                    let cand = dir.join(rel);
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
            }
        }
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let cand = dir.join("mihomo.exe");
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            let p = PathBuf::from(pf).join("SparkleX").join("bin").join("mihomo.exe");
            if p.is_file() {
                return Some(p);
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let p = PathBuf::from(local)
                .join("Programs")
                .join("SparkleX")
                .join("bin")
                .join("mihomo.exe");
            if p.is_file() {
                return Some(p);
            }
        }
        None
    }

    /// Ensures `SparkleX/bin/mihomo.exe` is synced with the active configured or probed binary.
    /// Callers must ensure any running managed core holding `own_bin` is stopped beforehand.
    pub fn sync_managed_binary(base: &Path, configured: Option<&str>) -> Result<PathBuf, String> {
        let configured_trimmed = configured.map(str::trim).filter(|s| !s.is_empty());
        let src = if let Some(p) = configured_trimmed {
            let candidate = PathBuf::from(p);
            if !candidate.is_file() {
                return Err(format!("指定的 Mihomo 内核文件不存在: {}", candidate.display()));
            }
            candidate
        } else {
            Self::resolve_binary(base, None)
                .ok_or_else(|| "未找到 mihomo.exe，请在设置中选择或导入 Mihomo 内核路径".to_string())?
        };

        let bin_dir = base.join("bin");
        let own_bin = bin_dir.join("mihomo.exe");
        if src != own_bin {
            fs::create_dir_all(&bin_dir)
                .map_err(|e| format!("创建内核目录失败 {}: {}", bin_dir.display(), e))?;
            if configured_trimmed.is_some() || !own_bin.is_file() {
                fs::copy(&src, &own_bin).map_err(|e| {
                    format!(
                        "同步覆盖托管内核副本 {} -> {} 失败: {}",
                        src.display(),
                        own_bin.display(),
                        e
                    )
                })?;
            }
        }
        Ok(own_bin)
    }

    pub fn status(&self, base: &Path, settings: &AppSettings) -> CoreStatus {
        let mut running = false;
        let mut pid = None;
        if let Ok(mut guard) = self.child.lock() {
            if let Some(ref mut ch) = *guard {
                match ch.try_wait() {
                    Ok(None) => {
                        running = true;
                        pid = Some(ch.id());
                    }
                    Ok(Some(code)) => {
                        *guard = None;
                        if let Ok(mut ver) = self.version.lock() {
                            *ver = None;
                        }
                        if let Ok(mut err) = self.last_error.lock() {
                            *err = Some(format!("Mihomo 进程已退出（退出码 {}）", code));
                        }
                    }
                    Err(e) => {
                        if let Ok(mut ver) = self.version.lock() {
                            *ver = None;
                        }
                        if let Ok(mut err) = self.last_error.lock() {
                            *err = Some(format!("探测进程状态失败: {}", e));
                        }
                    }
                }
            }
        }

        let mihomo_path = Self::resolve_binary(base, settings.mihomo_path.as_deref())
            .map(|p| p.to_string_lossy().to_string());
        let version = if running {
            self.version.lock().ok().and_then(|g| g.clone())
        } else {
            None
        };
        let last_error = self.last_error.lock().ok().and_then(|g| g.clone());

        CoreStatus {
            running,
            pid,
            mihomo_path,
            version,
            mixed_port: settings.mixed_port,
            controller_port: settings.controller_port,
            config_path: runtime_config_path(base).to_string_lossy().to_string(),
            last_error,
        }
    }

    pub fn stop(&self) -> Result<(), String> {
        let mut guard = self
            .child
            .lock()
            .map_err(|_| "内核状态锁不可用".to_string())?;
        if let Some(mut ch) = guard.take() {
            let _ = ch.kill();
            let _ = ch.wait();
            self.push_log("[SparkleX] 已停止托管 Mihomo 内核进程".to_string());
        }
        if let Ok(mut ver) = self.version.lock() {
            *ver = None;
        }
        if let Ok(mut started) = self.started_at_ms.lock() {
            *started = None;
        }
        Ok(())
    }

    pub fn uptime_secs(&self) -> u64 {
        let is_alive = if let Ok(mut child) = self.child.lock() {
            if let Some(ch) = child.as_mut() {
                matches!(ch.try_wait(), Ok(None))
            } else {
                false
            }
        } else {
            false
        };
        if !is_alive {
            return 0;
        }
        self.started_at_ms
            .lock()
            .ok()
            .and_then(|g| *g)
            .map(|ts| ((chrono::Utc::now().timestamp_millis() - ts).max(0) as u64) / 1000)
            .unwrap_or(0)
    }

    pub fn set_last_error(&self, msg: Option<String>) {
        if let Ok(mut err) = self.last_error.lock() {
            *err = msg;
        }
    }

    fn recent_log_tail(&self, start_idx: usize) -> String {
        self.log_buffer
            .lock()
            .map(|logs| {
                let slice = if start_idx < logs.len() {
                    &logs[start_idx..]
                } else {
                    &[]
                };
                let tail_start = slice.len().saturating_sub(4);
                slice[tail_start..].join(" | ")
            })
            .unwrap_or_default()
    }

    pub async fn start_async(&self, base: &Path, settings: &AppSettings) -> Result<CoreStatus, String> {
        self.start_async_with_timeout(base, settings, STARTUP_PROBE_TIMEOUT)
            .await
    }

    pub async fn start_async_with_timeout(
        &self,
        base: &Path,
        settings: &AppSettings,
        probe_timeout: Duration,
    ) -> Result<CoreStatus, String> {
        if let Err(e) = validate_controller_secret(&settings.controller_secret) {
            self.set_last_error(Some(e.clone()));
            return Err(e);
        }

        self.stop()?;
        crate::startup::reap_orphan_managed_mihomo_in_dir(base);
        let exec_bin = match Self::sync_managed_binary(base, settings.mihomo_path.as_deref()) {
            Ok(p) => p,
            Err(e) => {
                self.set_last_error(Some(e.clone()));
                return Err(e);
            }
        };

        let work_dir = base.join("work");
        fs::create_dir_all(&work_dir)
            .map_err(|e| format!("创建内核工作目录失败 {}: {}", work_dir.display(), e))?;
        let cfg_path = runtime_config_path(base);
        if !cfg_path.is_file() {
            let msg = "尚未生成 runtime-config.yaml，请先导入或激活订阅配置".to_string();
            self.set_last_error(Some(msg.clone()));
            return Err(msg);
        }

        let log_start_idx = self.log_buffer.lock().map(|g| g.len()).unwrap_or(0);
        let mut cmd = Command::new(&exec_bin);
        cmd.arg("-d")
            .arg(&work_dir)
            .arg("-f")
            .arg(&cfg_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("启动 Mihomo 失败: {}", e);
                self.set_last_error(Some(msg.clone()));
                return Err(msg);
            }
        };
        crate::startup::assign_child_to_kill_on_close_job(&child);

        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, Arc::clone(&self.log_buffer), false);
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, Arc::clone(&self.log_buffer), true);
        }

        let pid = child.id();
        {
            let mut guard = self
                .child
                .lock()
                .map_err(|_| "内核状态锁不可用".to_string())?;
            *guard = Some(child);
        }
        if let Ok(mut ver) = self.version.lock() {
            *ver = None;
        }
        self.set_last_error(None);
        self.push_log(format!(
            "[SparkleX] 正在启动 Mihomo (PID: {}, 代理端口: {}, 控制端口: {})",
            pid, settings.mixed_port, settings.controller_port
        ));

        let version_url = format!("http://127.0.0.1:{}/version", settings.controller_port);
        let deadline = Instant::now() + probe_timeout;
        let mut saw_auth_error = false;

        loop {
            let exited_code = {
                let mut guard = self
                    .child
                    .lock()
                    .map_err(|_| "内核状态锁不可用".to_string())?;
                match guard.as_mut() {
                    Some(ch) => match ch.try_wait() {
                        Ok(Some(code)) => {
                            *guard = None;
                            Some(code.to_string())
                        }
                        Ok(None) => None,
                        Err(e) => Some(format!("探测失败: {}", e)),
                    },
                    None => Some("进程句柄已丢失".to_string()),
                }
            };

            if let Some(code_str) = exited_code {
                tokio::time::sleep(Duration::from_millis(40)).await;
                let tail = self.recent_log_tail(log_start_idx);
                let msg = if tail.is_empty() {
                    format!("Mihomo 启动后立即退出（{}）", code_str)
                } else {
                    format!("Mihomo 启动后立即退出（{}）: {}", code_str, tail)
                };
                if let Ok(mut ver) = self.version.lock() {
                    *ver = None;
                }
                self.set_last_error(Some(msg.clone()));
                self.push_log(format!("[SparkleX] {}", msg));
                return Err(msg);
            }

            let req = match build_controller_request(
                &self.http_client,
                Method::GET,
                &version_url,
                &settings.controller_secret,
            ) {
                Ok(r) => r,
                Err(e) => {
                    let _ = self.stop();
                    self.set_last_error(Some(e.clone()));
                    self.push_log(format!("[SparkleX] {}", e));
                    return Err(e);
                }
            };

            if let Ok(resp) = req.timeout(Duration::from_millis(800)).send().await {
                if resp.status().is_success() {
                    let parsed_ver = resp
                        .json::<serde_json::Value>()
                        .await
                        .ok()
                        .and_then(|j| {
                            j.get("version")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string())
                        });
                    if let Ok(mut ver) = self.version.lock() {
                        *ver = parsed_ver.clone();
                    }
                    if let Ok(mut started) = self.started_at_ms.lock() {
                        *started = Some(chrono::Utc::now().timestamp_millis());
                    }
                    self.set_last_error(None);
                    self.push_log(format!(
                        "[SparkleX] Mihomo 控制器就绪 (版本: {}, 127.0.0.1:{})",
                        parsed_ver.as_deref().unwrap_or("unknown"),
                        settings.controller_port
                    ));
                    return Ok(self.status(base, settings));
                } else if resp.status() == StatusCode::UNAUTHORIZED
                    || resp.status() == StatusCode::FORBIDDEN
                {
                    saw_auth_error = true;
                }
            }

            if Instant::now() >= deadline {
                let _ = self.stop();
                let tail = self.recent_log_tail(log_start_idx);
                let hint = if saw_auth_error {
                    "控制器返回鉴权失败，请检查控制端口是否被其他 Mihomo 实例占用"
                } else {
                    "等待控制器 /version 就绪超时"
                };
                let msg = if tail.is_empty() {
                    format!(
                        "{} (127.0.0.1:{}/version)",
                        hint, settings.controller_port
                    )
                } else {
                    format!(
                        "{} (127.0.0.1:{}/version): {}",
                        hint, settings.controller_port, tail
                    )
                };
                self.set_last_error(Some(msg.clone()));
                self.push_log(format!("[SparkleX] {}", msg));
                return Err(msg);
            }

            tokio::time::sleep(STARTUP_PROBE_INTERVAL).await;
        }
    }
}

fn build_controller_request(
    client: &Client,
    method: Method,
    url: &str,
    secret: &str,
) -> Result<RequestBuilder, String> {
    validate_controller_secret(secret)?;
    let mut headers = HeaderMap::new();
    if !secret.trim().is_empty() {
        let val = HeaderValue::from_str(&format!("Bearer {}", secret.trim()))
            .map_err(|e| format!("无效控制器密钥: {}", e))?;
        headers.insert(AUTHORIZATION, val);
    }
    Ok(client.request(method, url).headers(headers))
}

fn humanize_controller_err(err: &reqwest::Error, port: u16, action: &str) -> String {
    if err.is_timeout() {
        return format!("{}超时（控制器 :{}）", action, port);
    }
    if err.is_connect() {
        return format!("{}失败：托管内核未启动或控制器端口 :{} 不可达", action, port);
    }
    format!(
        "{}失败：{}",
        action,
        crate::toolbox::humanize_http_probe_error(err, false, Some(port))
    )
}

pub async fn reload_core_config(
    client: &Client,
    settings: &AppSettings,
    config_path: &Path,
) -> Result<(), String> {
    let url = format!(
        "http://127.0.0.1:{}/configs?force=true",
        settings.controller_port
    );
    let body = serde_json::json!({
        "path": config_path.to_string_lossy().to_string()
    });
    let resp = build_controller_request(client, Method::PUT, &url, &settings.controller_secret)?
        .json(&body)
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "热重载请求"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Mihomo 热重载返回 {}: {}", status, text));
    }
    Ok(())
}

pub async fn fetch_proxies(
    client: &Client,
    settings: &AppSettings,
    preferred_group_order: &[String],
) -> Result<ProxiesSnapshot, String> {
    let url = format!("http://127.0.0.1:{}/proxies", settings.controller_port);
    let resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "连接 Mihomo 控制器"))?;
    if !resp.status().is_success() {
        return Err(format!("控制器返回错误状态 {}", resp.status()));
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "解析代理响应失败".to_string())?;

    let proxies_obj = json
        .get("proxies")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "响应缺少 proxies 字段".to_string())?;

    let mut order_rank: HashMap<String, usize> = HashMap::new();
    for (idx, name) in preferred_group_order.iter().enumerate() {
        order_rank.entry(name.clone()).or_insert(idx);
    }
    if let Some(global_all) = proxies_obj
        .get("GLOBAL")
        .and_then(|v| v.get("all"))
        .and_then(|v| v.as_array())
    {
        let base_offset = order_rank.len() + 1000;
        for (idx, item) in global_all.iter().enumerate() {
            if let Some(name) = item.as_str() {
                order_rank.entry(name.to_string()).or_insert(base_offset + idx);
            }
        }
    }

    let mut nodes: HashMap<String, ProxyNodeDetail> = HashMap::new();
    let mut groups: Vec<ProxyGroupView> = Vec::new();

    for (name, val) in proxies_obj {
        if name.starts_with("_sx_rate_")
            || name == "__SX_PROBE_SELECT__"
            || name == crate::overlay_mesh::OVERLAY_OUTBOUND_NAME
        {
            continue;
        }
        let ptype = val
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .to_string();
        let now = val.get("now").and_then(|v| v.as_str()).map(|s| s.to_string());
        let all: Vec<String> = val
            .get("all")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str())
                    .filter(|s| {
                        !s.starts_with("_sx_rate_")
                            && *s != "__SX_PROBE_SELECT__"
                            && *s != crate::overlay_mesh::OVERLAY_OUTBOUND_NAME
                    })
                    .map(|s| s.to_string())
                    .collect()
            })
            .unwrap_or_default();
        let delay = val
            .get("history")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.last())
            .and_then(|item| item.get("delay"))
            .and_then(|d| d.as_i64());
        let dialer_proxy = val
            .get("dialer-proxy")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let udp = val.get("udp").and_then(|v| v.as_bool()).unwrap_or(false);

        if !all.is_empty() && name != "GLOBAL" {
            groups.push(ProxyGroupView {
                name: name.clone(),
                group_type: ptype.clone(),
                now: now.clone().unwrap_or_default(),
                all: all.clone(),
                icon: val.get("icon").and_then(|v| v.as_str()).map(|s| s.to_string()),
                hidden: val.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false),
            });
        }

        nodes.insert(
            name.clone(),
            ProxyNodeDetail {
                name: name.clone(),
                proxy_type: ptype,
                now,
                all,
                delay,
                dialer_proxy,
                udp,
                server: None,
            },
        );
    }

    groups.sort_by(|a, b| {
        let ra = order_rank.get(&a.name).copied().unwrap_or(usize::MAX);
        let rb = order_rank.get(&b.name).copied().unwrap_or(usize::MAX);
        ra.cmp(&rb).then_with(|| a.name.cmp(&b.name))
    });

    Ok(ProxiesSnapshot {
        groups,
        nodes,
        core_running: true,
    })
}

pub async fn select_proxy_node(
    client: &Client,
    settings: &AppSettings,
    group: &str,
    node: &str,
) -> Result<(), String> {
    let clean_group = validate_controller_segment("策略组名称", group)?;
    let encoded_group = encode_path_segment(&clean_group);
    let url = format!(
        "http://127.0.0.1:{}/proxies/{}",
        settings.controller_port, encoded_group
    );
    let resp = build_controller_request(client, Method::PUT, &url, &settings.controller_secret)?
        .json(&serde_json::json!({ "name": node }))
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "切换节点"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("切换节点失败 (HTTP {}): {}", status, text.trim()));
    }
    Ok(())
}

pub async fn test_proxy_delay(
    client: &Client,
    settings: &AppSettings,
    proxy_name: &str,
) -> Result<i64, String> {
    let clean_proxy = validate_controller_segment("节点名称", proxy_name)?;
    let encoded = encode_path_segment(&clean_proxy);
    let base_url = format!(
        "http://127.0.0.1:{}/proxies/{}/delay",
        settings.controller_port, encoded
    );
    let timeout_ms = settings.advanced.delay_test_timeout_ms.clamp(1000, 15000);
    let mut parsed_url =
        url::Url::parse(&base_url).map_err(|e| format!("构造测速 URL 失败: {}", e))?;
    parsed_url
        .query_pairs_mut()
        .append_pair("timeout", &timeout_ms.to_string())
        .append_pair("url", &settings.delay_test_url);

    let resp = build_controller_request(
        client,
        Method::GET,
        parsed_url.as_str(),
        &settings.controller_secret,
    )?
    .timeout(Duration::from_millis(timeout_ms as u64 + 3000))
    .send()
    .await
    .map_err(|e| humanize_controller_err(&e, settings.controller_port, "节点测速"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let detail = text.trim();
        return Err(if detail.is_empty() {
            format!("测速失败 (HTTP {})", status)
        } else {
            format!("测速失败 (HTTP {}): {}", status, detail)
        });
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "解析测速响应失败".to_string())?;
    json.get("delay")
        .and_then(|d| d.as_i64())
        .ok_or_else(|| "测速响应缺少有效 delay 字段".to_string())
}

pub fn build_group_delay_url(settings: &AppSettings, group_name: &str) -> Result<String, String> {
    let clean_group = validate_controller_segment("策略组名称", group_name)?;
    let encoded = encode_path_segment(&clean_group);
    let base_url = format!(
        "http://127.0.0.1:{}/group/{}/delay",
        settings.controller_port, encoded
    );
    let timeout_ms = settings.advanced.delay_test_timeout_ms.clamp(1000, 15000);
    let mut parsed_url =
        url::Url::parse(&base_url).map_err(|e| format!("构造整组测速 URL 失败: {}", e))?;
    parsed_url
        .query_pairs_mut()
        .append_pair("timeout", &timeout_ms.to_string())
        .append_pair("url", &settings.delay_test_url);
    Ok(parsed_url.to_string())
}

pub async fn test_group_delay(
    client: &Client,
    settings: &AppSettings,
    group_name: &str,
) -> Result<HashMap<String, i64>, String> {
    let url = build_group_delay_url(settings, group_name)?;
    let timeout_ms = settings.advanced.delay_test_timeout_ms.clamp(1000, 15000);
    let resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .timeout(Duration::from_millis(timeout_ms as u64 + 7000))
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "整组测速"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let detail = text.trim();
        return Err(if detail.is_empty() {
            format!("整组测速失败 (HTTP {})", status)
        } else {
            format!("整组测速失败 (HTTP {}): {}", status, detail)
        });
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "解析整组测速响应失败".to_string())?;
    let Some(obj) = json.as_object() else {
        return Ok(HashMap::new());
    };
    let mut out = HashMap::with_capacity(obj.len());
    for (k, v) in obj {
        if let Some(ms) = v.as_i64() {
            out.insert(k.clone(), ms);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Default)]
pub struct ConnectionsSnapshotMeta {
    pub upload_total: u64,
    pub download_total: u64,
    pub items: Vec<ConnectionItem>,
}

pub async fn fetch_connections_with_totals(
    client: &Client,
    settings: &AppSettings,
) -> Result<ConnectionsSnapshotMeta, String> {
    let url = format!("http://127.0.0.1:{}/connections", settings.controller_port);
    let resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "读取连接"))?;
    if !resp.status().is_success() {
        return Err(format!("读取连接返回错误状态 {}", resp.status()));
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "解析连接数据失败".to_string())?;
    let upload_total = json.get("uploadTotal").and_then(|v| v.as_u64()).unwrap_or(0);
    let download_total = json
        .get("downloadTotal")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let list = json
        .get("connections")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let items = list
        .into_iter()
        .map(|c| {
            let meta = c.get("metadata").cloned().unwrap_or(serde_json::Value::Null);
            let chains = c
                .get("chains")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let meta_str = |k: &str| {
                meta.get(k)
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            };
            let interface_name = {
                let direct = meta_str("interfaceName");
                if direct.is_empty() {
                    meta_str("destinationInterface")
                } else {
                    direct
                }
            };
            ConnectionItem {
                id: c.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                host: meta_str("host"),
                destination_ip: meta_str("destinationIP"),
                destination_port: meta_str("destinationPort"),
                network: {
                    let net = meta_str("network");
                    if net.is_empty() { "tcp".to_string() } else { net }
                },
                process: meta_str("process"),
                process_path: meta_str("processPath"),
                rule: c.get("rule").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                rule_payload: c
                    .get("rulePayload")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                chains,
                upload: c.get("upload").and_then(|v| v.as_u64()).unwrap_or(0),
                download: c.get("download").and_then(|v| v.as_u64()).unwrap_or(0),
                start: c.get("start").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                source_ip: meta_str("sourceIP"),
                source_port: meta_str("sourcePort"),
                inbound_name: meta_str("inboundName"),
                inbound_ip: meta_str("inboundIP"),
                inbound_port: meta_str("inboundPort"),
                conn_type: meta_str("type"),
                dns_mode: meta_str("dnsMode"),
                sniff_host: meta_str("sniffHost"),
                special_proxy: meta_str("specialProxy"),
                interface_name,
                uid: meta.get("uid").and_then(|v| v.as_u64()).and_then(|u| u32::try_from(u).ok()),
            }
        })
        .collect();
    Ok(ConnectionsSnapshotMeta {
        upload_total,
        download_total,
        items,
    })
}

pub async fn fetch_connections(
    client: &Client,
    settings: &AppSettings,
) -> Result<Vec<ConnectionItem>, String> {
    fetch_connections_with_totals(client, settings)
        .await
        .map(|snap| snap.items)
}

pub async fn fetch_memory_inuse(client: &Client, settings: &AppSettings) -> Result<u64, String> {
    let url = format!("http://127.0.0.1:{}/memory", settings.controller_port);
    let mut resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .timeout(Duration::from_millis(1600))
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "读取内核内存"))?;
    if !resp.status().is_success() {
        return Err(format!("读取内存返回状态 {}", resp.status()));
    }
    // Real Mihomo streams GET /memory as persistent chunked NDJSON without EOF; read only the first JSON line
    let mut buf: Vec<u8> = Vec::with_capacity(512);
    loop {
        match tokio::time::timeout(Duration::from_millis(1500), resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                buf.extend_from_slice(&chunk);
                while let Some(nl_pos) = buf.iter().position(|&b| b == b'\n') {
                    let line = String::from_utf8_lossy(&buf[..nl_pos]);
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        let json: serde_json::Value = serde_json::from_str(trimmed)
                            .map_err(|e| format!("解析内存 JSON 失败: {}", e))?;
                        return Ok(json.get("inuse").and_then(|v| v.as_u64()).unwrap_or(0));
                    }
                    buf.drain(..=nl_pos);
                }
                if buf.len() >= 8192 {
                    break;
                }
            }
            Ok(Ok(None)) => break,
            Ok(Err(e)) => {
                return Err(humanize_controller_err(
                    &e,
                    settings.controller_port,
                    "读取内存流",
                ))
            }
            Err(_) => return Err("等待内存指标超时".to_string()),
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(0);
    }
    let json: serde_json::Value =
        serde_json::from_str(trimmed).map_err(|e| format!("解析内存 JSON 失败: {}", e))?;
    Ok(json.get("inuse").and_then(|v| v.as_u64()).unwrap_or(0))
}

pub async fn fetch_rule_providers(
    client: &Client,
    settings: &AppSettings,
) -> Result<Vec<RuleProviderView>, String> {
    let url = format!("http://127.0.0.1:{}/providers/rules", settings.controller_port);
    let resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "读取规则集合"))?;
    if !resp.status().is_success() {
        return Err(format!("读取规则集合返回状态 {}", resp.status()));
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "解析规则集合响应失败".to_string())?;
    let Some(obj) = json.get("providers").and_then(|v| v.as_object()) else {
        return Ok(Vec::new());
    };
    let mut list: Vec<RuleProviderView> = obj
        .iter()
        .map(|(name, v)| RuleProviderView {
            name: name.clone(),
            behavior: v
                .get("behavior")
                .and_then(|x| x.as_str())
                .unwrap_or("classical")
                .to_string(),
            vehicle_type: v
                .get("vehicleType")
                .and_then(|x| x.as_str())
                .unwrap_or("file")
                .to_string(),
            rule_count: v.get("ruleCount").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
            updated_at: v
                .get("updatedAt")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
        })
        .collect();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(list)
}

pub async fn update_rule_provider(
    client: &Client,
    settings: &AppSettings,
    provider_name: &str,
) -> Result<(), String> {
    let clean_provider = validate_controller_segment("规则集合名称", provider_name)?;
    let url = format!(
        "http://127.0.0.1:{}/providers/rules/{}",
        settings.controller_port,
        encode_path_segment(&clean_provider)
    );
    let resp = build_controller_request(client, Method::PUT, &url, &settings.controller_secret)?
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "更新规则集合"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(if text.trim().is_empty() {
            format!("更新规则集合失败 (HTTP {})", status)
        } else {
            format!("更新规则集合失败 (HTTP {}): {}", status, text.trim())
        });
    }
    Ok(())
}

pub fn build_close_connection_url(
    controller_port: u16,
    connection_id: &str,
) -> Result<String, String> {
    let clean_id = validate_controller_segment("连接 ID", connection_id)?;
    Ok(format!(
        "http://127.0.0.1:{}/connections/{}",
        controller_port,
        encode_path_segment(&clean_id)
    ))
}

pub fn build_close_connection_request(
    client: &Client,
    settings: &AppSettings,
    connection_id: &str,
) -> Result<RequestBuilder, String> {
    let url = build_close_connection_url(settings.controller_port, connection_id)?;
    build_controller_request(client, Method::DELETE, &url, &settings.controller_secret)
}

pub async fn close_connection(
    client: &Client,
    settings: &AppSettings,
    connection_id: &str,
) -> Result<(), String> {
    let resp = build_close_connection_request(client, settings, connection_id)?
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "关闭连接"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let detail = text.trim();
        return Err(if detail.is_empty() {
            format!("关闭连接失败 (HTTP {})", status)
        } else {
            format!("关闭连接失败 (HTTP {}): {}", status, detail)
        });
    }
    Ok(())
}

pub fn connection_matches_process(
    conn: &ConnectionItem,
    process_name: &str,
    process_path: Option<&str>,
) -> bool {
    let target_path = process_path
        .map(|p| p.trim().replace('/', "\\"))
        .filter(|p| !p.is_empty());
    let target_name = process_name.trim();

    if let Some(ref tp) = target_path {
        let cp = conn.process_path.trim().replace('/', "\\");
        if !cp.is_empty() {
            return cp.eq_ignore_ascii_case(tp);
        }
        if !target_name.is_empty() {
            return conn.process.trim().eq_ignore_ascii_case(target_name);
        }
        return false;
    }

    if target_name.is_empty() {
        return false;
    }
    if conn.process.trim().eq_ignore_ascii_case(target_name) {
        return true;
    }
    Path::new(conn.process_path.trim())
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case(target_name))
        .unwrap_or(false)
}

pub async fn close_connections_for_process(
    client: &Client,
    settings: &AppSettings,
    process_name: &str,
    process_path: Option<&str>,
) -> Result<(CloseConnectionsResult, Vec<ConnectionItem>), String> {
    let connections = fetch_connections(client, settings).await?;
    let targets: Vec<&ConnectionItem> = connections
        .iter()
        .filter(|c| connection_matches_process(c, process_name, process_path))
        .collect();
    let matched = targets.len();
    let mut closed = 0usize;

    for item in targets {
        if item.id.trim().is_empty() {
            continue;
        }
        let resp = build_close_connection_request(client, settings, &item.id)?
            .send()
            .await
            .map_err(|e| humanize_controller_err(&e, settings.controller_port, &format!("关闭连接 {}", item.id)))?;
        let status = resp.status();
        if status.is_success() {
            closed += 1;
        } else if status == StatusCode::NOT_FOUND {
            continue;
        } else {
            let text = resp.text().await.unwrap_or_default();
            return Err(format!(
                "关闭连接 {} 失败 (HTTP {}): {}",
                item.id,
                status,
                text.trim()
            ));
        }
    }

    Ok((CloseConnectionsResult { matched, closed }, connections))
}

async fn post_controller_action(
    client: &Client,
    settings: &AppSettings,
    path: &str,
    action_label: &str,
    timeout: Duration,
) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{}{}", settings.controller_port, path);
    let resp = build_controller_request(client, Method::POST, &url, &settings.controller_secret)?
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, action_label))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "{}返回异常状态 {}: {}",
            action_label,
            status,
            body.trim()
        ));
    }
    Ok(())
}

/// Flushes Mihomo's in-memory Fake-IP cache (`POST /cache/fakeip/flush`).
pub async fn flush_fakeip_cache(client: &Client, settings: &AppSettings) -> Result<(), String> {
    post_controller_action(
        client,
        settings,
        "/cache/fakeip/flush",
        "清空 Fake-IP 缓存",
        Duration::from_secs(5),
    )
    .await
}

/// Triggers Mihomo to download/update GeoIP & GeoSite databases (`POST /configs/geo`).
pub async fn update_geo_databases(client: &Client, settings: &AppSettings) -> Result<(), String> {
    post_controller_action(
        client,
        settings,
        "/configs/geo",
        "更新 GeoIP / GeoSite 数据库",
        Duration::from_secs(30),
    )
    .await
}

pub async fn fetch_proxy_providers(
    client: &Client,
    settings: &AppSettings,
) -> Result<Vec<ProxyProviderView>, String> {
    let url = format!("http://127.0.0.1:{}/providers/proxies", settings.controller_port);
    let resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "读取代理集合"))?;
    if !resp.status().is_success() {
        return Err(format!("读取代理集合返回状态 {}", resp.status()));
    }
    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "解析代理集合响应失败".to_string())?;
    let Some(obj) = json.get("providers").and_then(|v| v.as_object()) else {
        return Ok(Vec::new());
    };
    let mut list: Vec<ProxyProviderView> = Vec::new();
    for (name, v) in obj {
        let vehicle_type = v
            .get("vehicleType")
            .and_then(|x| x.as_str())
            .unwrap_or("File")
            .to_string();
        if name.eq_ignore_ascii_case("default") || vehicle_type.eq_ignore_ascii_case("Compatible") {
            continue;
        }
        let provider_type = v
            .get("type")
            .and_then(|x| x.as_str())
            .unwrap_or("Proxy")
            .to_string();
        let proxy_names: Vec<String> = v
            .get("proxies")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.get("name").and_then(|n| n.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let sub_info = v.get("subscriptionInfo");
        let sub_u64 = |k: &str| {
            sub_info
                .and_then(|s| s.get(k))
                .and_then(|x| x.as_u64())
        };
        let sub_i64 = |k: &str| {
            sub_info
                .and_then(|s| s.get(k))
                .and_then(|x| x.as_i64())
        };
        list.push(ProxyProviderView {
            name: name.clone(),
            vehicle_type,
            provider_type,
            proxy_count: proxy_names.len(),
            updated_at: v
                .get("updatedAt")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
            upload_bytes: sub_u64("Upload"),
            download_bytes: sub_u64("Download"),
            total_bytes: sub_u64("Total"),
            expire_ts: sub_i64("Expire").filter(|&t| t > 0),
            proxy_names,
        });
    }
    list.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(list)
}

pub async fn update_proxy_provider(
    client: &Client,
    settings: &AppSettings,
    provider_name: &str,
) -> Result<(), String> {
    let clean_provider = validate_controller_segment("代理集合名称", provider_name)?;
    let url = format!(
        "http://127.0.0.1:{}/providers/proxies/{}",
        settings.controller_port,
        encode_path_segment(&clean_provider)
    );
    let resp = build_controller_request(client, Method::PUT, &url, &settings.controller_secret)?
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "更新代理集合"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(if text.trim().is_empty() {
            format!("更新代理集合失败 (HTTP {})", status)
        } else {
            format!("更新代理集合失败 (HTTP {}): {}", status, text.trim())
        });
    }
    Ok(())
}

pub async fn healthcheck_proxy_provider(
    client: &Client,
    settings: &AppSettings,
    provider_name: &str,
) -> Result<(), String> {
    let clean_provider = validate_controller_segment("代理集合名称", provider_name)?;
    let base_url = format!(
        "http://127.0.0.1:{}/providers/proxies/{}/healthcheck",
        settings.controller_port,
        encode_path_segment(&clean_provider)
    );
    let timeout_ms = settings.advanced.delay_test_timeout_ms.clamp(1000, 15000);
    let mut parsed_url =
        url::Url::parse(&base_url).map_err(|e| format!("构造代理集合健康检查 URL 失败: {}", e))?;
    parsed_url
        .query_pairs_mut()
        .append_pair("url", &settings.delay_test_url)
        .append_pair("timeout", &timeout_ms.to_string());
    let resp = build_controller_request(
        client,
        Method::GET,
        parsed_url.as_str(),
        &settings.controller_secret,
    )?
    .timeout(Duration::from_millis(timeout_ms as u64 + 7000))
    .send()
    .await
    .map_err(|e| humanize_controller_err(&e, settings.controller_port, "代理集合健康检查"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(if text.trim().is_empty() {
            format!("代理集合健康检查失败 (HTTP {})", status)
        } else {
            format!("代理集合健康检查失败 (HTTP {}): {}", status, text.trim())
        });
    }
    Ok(())
}

pub fn scan_geo_assets(base: &Path) -> Vec<GeoAssetInfo> {
    let work_dir = base.join("work");
    let entries: HashMap<String, String> = fs::read_dir(&work_dir)
        .ok()
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.path().is_file())
                .filter_map(|e| {
                    let name = e.file_name().to_str()?.to_string();
                    Some((name.to_ascii_lowercase(), name))
                })
                .collect()
        })
        .unwrap_or_default();
    let specs: &[(&str, &[&str])] = &[
        ("geoip", &["geoip.dat"]),
        ("geosite", &["geosite.dat"]),
        ("mmdb", &["country.mmdb", "Country.mmdb"]),
        ("asn", &["GeoLite2-ASN.mmdb", "ASN.mmdb"]),
    ];
    specs
        .iter()
        .map(|(key, candidates)| {
            let found = candidates
                .iter()
                .find_map(|name| entries.get(&name.to_ascii_lowercase()).cloned())
                .map(|actual_name| {
                    let path = work_dir.join(&actual_name);
                    (actual_name, path)
                });
            if let Some((name, path)) = found {
                let meta = fs::metadata(&path).ok();
                let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let modified_at = meta
                    .and_then(|m| m.modified().ok())
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339());
                GeoAssetInfo {
                    key: (*key).to_string(),
                    file_name: name.to_string(),
                    exists: true,
                    size_bytes,
                    modified_at,
                    path: path.to_string_lossy().to_string(),
                }
            } else {
                let default_name = candidates[0];
                GeoAssetInfo {
                    key: (*key).to_string(),
                    file_name: default_name.to_string(),
                    exists: false,
                    size_bytes: 0,
                    modified_at: None,
                    path: work_dir.join(default_name).to_string_lossy().to_string(),
                }
            }
        })
        .collect()
}

fn extract_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let token = raw
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .find(|seg| seg.contains('.'))?;
    let mut nums = token.split('.').filter(|s| !s.is_empty());
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next()?.parse::<u64>().ok()?;
    let patch = nums.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    Some((major, minor, patch))
}

pub fn compare_semver_newer(current: Option<&str>, latest: &str) -> bool {
    let latest_clean = latest.trim();
    if latest_clean.is_empty() {
        return false;
    }
    let Some(cur) = current.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    match (extract_semver_tuple(cur), extract_semver_tuple(latest_clean)) {
        (Some(c), Some(l)) => l > c,
        _ => !cur.eq_ignore_ascii_case(latest_clean),
    }
}

fn is_allowed_github_release_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return false;
    }
    matches!(
        parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("github.com")
            | Some("objects.githubusercontent.com")
            | Some("api.github.com")
            | Some("release-assets.githubusercontent.com")
    )
}

pub fn parse_mihomo_release_json(
    json: &serde_json::Value,
    current_version: Option<String>,
    channel: &str,
) -> Result<CoreReleaseCheck, String> {
    let latest_version = json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .or_else(|| json.get("name").and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "GitHub Release 响应缺少版本号字段".to_string())?
        .to_string();
    let published_at = json
        .get("published_at")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let release_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|s| is_allowed_github_release_url(s))
        .unwrap_or("https://github.com/MetaCubeX/mihomo/releases")
        .to_string();
    let assets = json
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let pick_asset = |predicate: &dyn Fn(&str) -> bool| -> Option<(String, String)> {
        for a in &assets {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let dl = a
                .get("browser_download_url")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !name.is_empty()
                && is_allowed_github_release_url(dl)
                && predicate(&name.to_ascii_lowercase())
            {
                return Some((name.to_string(), dl.to_string()));
            }
        }
        None
    };
    let chosen = pick_asset(&|n| {
        n.starts_with("mihomo-windows-amd64-compatible-") && n.ends_with(".zip")
    })
    .or_else(|| {
        pick_asset(&|n| {
            n.starts_with("mihomo-windows-amd64-")
                && n.ends_with(".zip")
                && !n.contains("-v1-")
                && !n.contains("-v2-")
                && !n.contains("-v3-")
                && !n.contains("-go120")
                && !n.contains("-go121")
        })
    })
    .or_else(|| {
        pick_asset(&|n| n.starts_with("mihomo-windows-amd64-") && n.ends_with(".zip"))
    });
    let (asset_name, download_url) = match chosen {
        Some((n, u)) => (Some(n), Some(u)),
        None => (None, None),
    };
    let is_alpha = channel.eq_ignore_ascii_case("alpha");
    let has_update = if is_alpha && latest_version.eq_ignore_ascii_case("Prerelease-Alpha") {
        // Alpha rolling tag doesn't encode semver; avoid false positive update banners against stable versions.
        false
    } else {
        compare_semver_newer(current_version.as_deref(), &latest_version)
    };
    Ok(CoreReleaseCheck {
        current_version,
        latest_version,
        published_at,
        release_url,
        download_url,
        asset_name,
        has_update,
        channel: if is_alpha {
            "alpha".to_string()
        } else {
            "stable".to_string()
        },
    })
}

pub async fn check_latest_mihomo_release(
    current_version: Option<String>,
    channel: &str,
    proxy_port: Option<u16>,
) -> Result<CoreReleaseCheck, String> {
    const MAX_RELEASE_JSON_BYTES: usize = 2 * 1024 * 1024;
    let is_alpha = channel.trim().eq_ignore_ascii_case("alpha");
    let api_url = if is_alpha {
        "https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/Prerelease-Alpha"
    } else {
        "https://api.github.com/repos/MetaCubeX/mihomo/releases/latest"
    };
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 4 {
            return attempt.error("重定向次数过多");
        }
        if is_allowed_github_release_url(attempt.url().as_str()) {
            attempt.follow()
        } else {
            attempt.error("已阻止非 GitHub HTTPS 重定向")
        }
    });
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(redirect_policy)
        .user_agent("SparkleX");
    if let Some(port) = proxy_port {
        if port < 1024 {
            return Err("版本检查代理端口无效（需位于 1024 - 65535）".to_string());
        }
        let proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{}", port))
            .map_err(|e| format!("配置版本检查代理失败: {}", e))?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| format!("创建版本检查客户端失败: {}", e))?;
    let resp = client
        .get(api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "检查 Mihomo 更新超时，请重试或开启「走代理检查」".to_string()
            } else {
                "请求 GitHub Release 接口失败，请检查网络或开启「走代理检查」".to_string()
            }
        })?;
    if !resp.status().is_success() {
        return Err(format!("GitHub Release 接口返回 HTTP {}", resp.status()));
    }
    if resp.content_length().is_some_and(|len| len > MAX_RELEASE_JSON_BYTES as u64) {
        return Err("GitHub Release 响应体过大，已拒绝解析".to_string());
    }
    let mut resp = resp;
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "读取 GitHub Release 响应体失败".to_string())?
    {
        if body.len().saturating_add(chunk.len()) > MAX_RELEASE_JSON_BYTES {
            return Err("GitHub Release 响应体超出安全上限".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    let json: serde_json::Value = serde_json::from_slice(&body)
        .map_err(|_| "解析 GitHub Release 响应失败".to_string())?;
    parse_mihomo_release_json(&json, current_version, if is_alpha { "alpha" } else { "stable" })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsQueryAnswer {
    pub name: String,
    pub rtype: String,
    pub ttl: u32,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsQueryResponse {
    pub status: u32,
    pub question: String,
    pub qtype: String,
    pub answers: Vec<DnsQueryAnswer>,
    pub elapsed_ms: u64,
}

pub fn validate_dns_query_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed.len() > 253 {
        return Err("DNS 查询域名长度必须为 1–253 字符".to_string());
    }
    for label in trimmed.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err("DNS 域名标签长度非法（1–63 字符）".to_string());
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err("DNS 域名标签不能以 '-' 开头或结尾".to_string());
        }
        if !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err("DNS 查询域名仅允许 ASCII 字母、数字、'-' 与 '.'".to_string());
        }
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub fn validate_dns_qtype(qtype: &str) -> Result<String, String> {
    let up = qtype.trim().to_ascii_uppercase();
    match up.as_str() {
        "A" | "AAAA" | "CNAME" | "TXT" | "MX" | "HTTPS" => Ok(up),
        _ => Err(format!("不支持的 DNS 记录类型: {}（仅允许 A/AAAA/CNAME/TXT/MX/HTTPS）", qtype)),
    }
}

fn dns_type_code_to_name(code: u32, fallback: &str) -> String {
    match code {
        1 => "A".to_string(),
        5 => "CNAME".to_string(),
        15 => "MX".to_string(),
        16 => "TXT".to_string(),
        28 => "AAAA".to_string(),
        65 => "HTTPS".to_string(),
        _ => fallback.to_string(),
    }
}

pub fn parse_mihomo_dns_json(
    json: &serde_json::Value,
    question: &str,
    qtype: &str,
    elapsed_ms: u64,
) -> DnsQueryResponse {
    let status = json.get("Status").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let answers = json
        .get("Answer")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| {
                    let t_code = item.get("type").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    DnsQueryAnswer {
                        name: item.get("name").and_then(|v| v.as_str()).unwrap_or(question).to_string(),
                        rtype: dns_type_code_to_name(t_code, qtype),
                        ttl: item.get("TTL").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                        data: item.get("data").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    DnsQueryResponse {
        status,
        question: question.to_string(),
        qtype: qtype.to_string(),
        answers,
        elapsed_ms,
    }
}

pub async fn query_mihomo_dns(
    client: &Client,
    settings: &AppSettings,
    name: &str,
    qtype: &str,
) -> Result<DnsQueryResponse, String> {
    const MAX_DNS_RESP_BYTES: usize = 1024 * 1024;
    let clean_name = validate_dns_query_name(name)?;
    let clean_type = validate_dns_qtype(qtype)?;
    let url = format!(
        "http://127.0.0.1:{}/dns/query?name={}&type={}",
        settings.controller_port, clean_name, clean_type
    );
    let started = std::time::Instant::now();
    let mut resp = build_controller_request(client, Method::GET, &url, &settings.controller_secret)?
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| humanize_controller_err(&e, settings.controller_port, "DNS 查询"))?;
    if !resp.status().is_success() {
        return Err(format!("Mihomo /dns/query 返回状态 {}", resp.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "读取 DNS 查询响应失败".to_string())?
    {
        if body.len().saturating_add(chunk.len()) > MAX_DNS_RESP_BYTES {
            return Err("DNS 查询响应体超过 1 MiB 安全上限".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    let json: serde_json::Value = serde_json::from_slice(&body)
        .map_err(|_| "解析 DNS 查询响应 JSON 失败".to_string())?;
    Ok(parse_mihomo_dns_json(
        &json,
        &clean_name,
        &clean_type,
        started.elapsed().as_millis() as u64,
    ))
}

#[cfg(test)]
pub(crate) mod test_doubles {
    use std::fs;
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    pub struct TempDirGuard(pub PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    pub fn free_loopback_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    pub fn build_mock_mihomo(dir: &Path, name: &str, version: &str, fail_t: bool) -> PathBuf {
        let src_path = dir.join(format!("{}.rs", name));
        let exe_path = dir.join(format!("{}.exe", name));
        let template = r###"use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::Duration;

const VERSION: &str = "__VERSION__";
const FAIL_T: bool = __FAIL_T__;

fn parse_field(cfg: &str, key: &str) -> String {
    let prefix = format!("{}:", key);
    for line in cfg.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(&prefix) {
            return rest.trim().trim_matches('"').trim_matches('\'').to_string();
        }
    }
    String::new()
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let is_test = args.iter().any(|a| a == "-t");
    let cfg_path = args.windows(2)
        .find(|w| w[0] == "-f")
        .map(|w| w[1].clone())
        .unwrap_or_default();
    let cfg = fs::read_to_string(&cfg_path).unwrap_or_default();

    if is_test {
        if FAIL_T || cfg.contains("# MOCK_INVALID_YAML") || cfg.contains("INVALID_TEST") {
            eprintln!("configuration validation failed: simulated error");
            std::process::exit(1);
        }
        if cfg.contains("# MOCK_HANG_VALIDATE") {
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        println!("configuration file {} test is successful", cfg_path);
        std::process::exit(0);
    }

    if cfg.contains("# MOCK_CRASH_ON_START") {
        println!("booting mock core");
        eprintln!("fatal error: simulated crash on start");
        std::process::exit(2);
    }

    if cfg.contains("# MOCK_NO_CONTROLLER") {
        println!("started without controller");
        std::thread::sleep(Duration::from_secs(30));
        return;
    }

    let addr = parse_field(&cfg, "external-controller");
    let secret = parse_field(&cfg, "secret");
    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("listen tcp {} failed: {}", addr, e);
            std::process::exit(3);
        }
    };

    println!("time=\"2026-12-17T04:00:00+08:00\" level=info msg=\"Start initial configuration in progress\"");
    println!("time=\"2026-12-17T04:00:00+08:00\" level=info msg=\"RESTful API listening at: {}\"", addr);

    for stream in listener.incoming().flatten() {
        let mut s = stream;
        let mut buf = [0u8; 8192];
        let n = s.read(&mut buf).unwrap_or(0);
        if n == 0 {
            continue;
        }
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        if !secret.is_empty() {
            let expected = format!("authorization: bearer {}", secret.to_ascii_lowercase());
            let authed = req.lines().any(|l| l.trim().to_ascii_lowercase() == expected);
            if !authed {
                let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 24\r\nConnection: close\r\n\r\n{\"message\":\"Unauthorized\"}";
                let _ = s.write_all(resp.as_bytes());
                continue;
            }
        }
        if first_line.starts_with("GET /version") {
            let body = format!("{{\"meta\":true,\"version\":\"{}\"}}", VERSION);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes());
        } else if first_line.starts_with("PUT /configs") {
            let _ = s.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } else if first_line.starts_with("GET /proxies/") && first_line.contains("/delay?") {
            let body = "{\"delay\":123}";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes());
        } else if first_line.starts_with("GET /group/") && first_line.contains("/delay?") {
            let body = "{\"SG-Test\":123}";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes());
        } else if first_line.starts_with("PUT /proxies/") {
            let _ = s.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } else if first_line.starts_with("GET /proxies") {
            let body = "{\"proxies\":{}}";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes());
        } else {
            let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    }
}
"###;
        let code = template
            .replace("__VERSION__", version)
            .replace("__FAIL_T__", if fail_t { "true" } else { "false" });
        fs::write(&src_path, code).unwrap();
        let output = Command::new("rustc")
            .arg(&src_path)
            .arg("-o")
            .arg(&exe_path)
            .output()
            .expect("rustc must compile mock mihomo binary");
        assert!(
            output.status.success(),
            "mock mihomo compile failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        exe_path
    }
}

#[cfg(test)]
mod tests {
    use super::test_doubles::{build_mock_mihomo, free_loopback_port, TempDirGuard};
    use super::*;
    use std::io::Write as _;
    use std::net::TcpListener;
    use uuid::Uuid;

    #[test]
    fn validate_controller_secret_rejects_non_ascii_and_control_chars() {
        assert!(validate_controller_secret("").is_ok());
        assert!(validate_controller_secret("my-secret_123!").is_ok());
        assert!(validate_controller_secret("中文密钥").is_err());
        assert!(validate_controller_secret("secret🔒").is_err());
        assert!(validate_controller_secret("bad\nline").is_err());
        assert!(validate_controller_secret("bad\tkey").is_err());
    }

    #[tokio::test]
    async fn start_async_rejects_invalid_secret_fast_without_waiting_probe_timeout() {
        let tmp = std::env::temp_dir().join(format!("sparklex-sec-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let _guard = TempDirGuard(tmp.clone());

        let mgr = MihomoManager::default();
        let mut settings = AppSettings::default();
        settings.controller_secret = "中文密钥".to_string();

        let started = Instant::now();
        let res = mgr.start_async(&tmp, &settings).await;
        assert!(res.is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(mgr.last_error.lock().unwrap().is_some());
    }

    #[tokio::test]
    async fn start_async_captures_logs_populates_version_and_handles_crash_and_timeout() {
        let tmp = std::env::temp_dir().join(format!("sparklex-start-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(tmp.join("work")).unwrap();
        let _guard = TempDirGuard(tmp.clone());

        let mock_bin = build_mock_mihomo(&tmp, "mock-mihomo", "v1.19.33-mock", false);
        let ctrl_port = free_loopback_port();
        let mut settings = AppSettings::default();
        settings.mihomo_path = Some(mock_bin.to_string_lossy().to_string());
        settings.controller_port = ctrl_port;
        settings.controller_secret = "test-secret".to_string();

        // 1. Healthy startup -> probes /version, fills CoreStatus.version, captures stdout logs
        let cfg_path = runtime_config_path(&tmp);
        fs::write(
            &cfg_path,
            format!(
                "mixed-port: {}\nexternal-controller: 127.0.0.1:{}\nsecret: \"{}\"\n",
                settings.mixed_port, settings.controller_port, settings.controller_secret
            ),
        )
        .unwrap();

        let mgr = MihomoManager::default();
        let st = mgr.start_async(&tmp, &settings).await.unwrap();
        assert!(st.running);
        assert!(st.pid.is_some());
        assert_eq!(st.version.as_deref(), Some("v1.19.33-mock"));
        let logs = mgr.log_buffer.lock().unwrap().clone();
        assert!(logs.iter().any(|l| l.contains("RESTful API listening")));

        mgr.stop().unwrap();
        let after_stop = mgr.status(&tmp, &settings);
        assert!(!after_stop.running);
        assert!(after_stop.version.is_none());

        // 2. Startup crash -> cleans child, records last_error with stderr
        fs::write(
            &cfg_path,
            format!(
                "# MOCK_CRASH_ON_START\nexternal-controller: 127.0.0.1:{}\n",
                ctrl_port
            ),
        )
        .unwrap();
        let crash_res = mgr.start_async(&tmp, &settings).await;
        assert!(crash_res.is_err());
        let st_crash = mgr.status(&tmp, &settings);
        assert!(!st_crash.running);
        assert!(st_crash.pid.is_none());
        let err_text = st_crash.last_error.unwrap_or_default();
        assert!(err_text.contains("simulated crash on start"), "unexpected err: {}", err_text);

        // 3. Startup /version probe timeout -> kills hung child, records timeout last_error
        fs::write(
            &cfg_path,
            format!(
                "# MOCK_NO_CONTROLLER\nexternal-controller: 127.0.0.1:{}\n",
                ctrl_port
            ),
        )
        .unwrap();
        let timeout_res = mgr
            .start_async_with_timeout(&tmp, &settings, Duration::from_millis(350))
            .await;
        assert!(timeout_res.is_err());
        let st_timeout = mgr.status(&tmp, &settings);
        assert!(!st_timeout.running);
        assert!(st_timeout.pid.is_none());
        assert!(
            st_timeout
                .last_error
                .unwrap_or_default()
                .contains("就绪超时")
        );
    }

    #[test]
    fn sync_managed_binary_overwrites_existing_copy_when_mihomo_path_changes() {
        let tmp = std::env::temp_dir().join(format!("sparklex-bin-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(tmp.join("bin")).unwrap();
        let own_bin = tmp.join("bin").join("mihomo.exe");
        fs::write(&own_bin, b"OLD_BINARY_V1").unwrap();

        let ext_bin = tmp.join("external-mihomo.exe");
        fs::write(&ext_bin, b"NEW_BINARY_V2").unwrap();

        let resolved = MihomoManager::sync_managed_binary(&tmp, ext_bin.to_str()).unwrap();
        assert_eq!(resolved, own_bin);
        assert_eq!(fs::read(&own_bin).unwrap(), b"NEW_BINARY_V2");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn fetch_proxies_preserves_preferred_group_order() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf);
            let body = r#"{
              "proxies": {
                "A-Second": { "type": "Selector", "now": "N1", "all": ["N1"] },
                "GLOBAL": { "type": "Selector", "now": "Z-First", "all": ["Z-First", "A-Second", "⛓ 链式代理"] },
                "N1": { "type": "Shadowsocks", "udp": true },
                "Z-First": { "type": "Selector", "now": "A-Second", "all": ["A-Second", "N1"] },
                "⛓ 链式代理": { "type": "Selector", "now": "N1", "all": ["N1"] }
              }
            }"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = port;
        let preferred = vec![
            "Z-First".to_string(),
            "A-Second".to_string(),
            "⛓ 链式代理".to_string(),
        ];

        let snap = fetch_proxies(&client, &settings, &preferred).await.unwrap();
        let names: Vec<&str> = snap.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, vec!["Z-First", "A-Second", "⛓ 链式代理"]);

        server.join().unwrap();
    }

    #[test]
    fn encode_path_segment_uses_percent_20_and_preserves_utf8_bytes() {
        let encoded = encode_path_segment("⛓ 链式代理");
        assert!(!encoded.contains('+'));
        assert!(encoded.contains("%20"));
        assert_eq!(encoded, "%E2%9B%93%20%E9%93%BE%E5%BC%8F%E4%BB%A3%E7%90%86");

        let node_encoded = encode_path_segment("SG|SG-HY2 · 自有+节点");
        assert!(!node_encoded.contains('+'));
        assert!(node_encoded.contains("%20"));
        assert!(node_encoded.contains("%2B"));
    }

    #[tokio::test]
    async fn select_and_delay_send_percent_20_and_surface_non_2xx_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("");
                assert!(
                    !first_line.split_whitespace().nth(1).unwrap_or("").contains('+'),
                    "path segment must not use '+' encoding: {}",
                    first_line
                );
                assert!(
                    first_line.contains("%20"),
                    "path segment must encode space as %20: {}",
                    first_line
                );

                let resp = if idx == 0 {
                    "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 504 Gateway Timeout\r\nContent-Type: application/json\r\nContent-Length: 21\r\nConnection: close\r\n\r\n{\"message\":\"Timeout\"}"
                };
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = port;

        select_proxy_node(&client, &settings, "⛓ 链式代理", "Node A")
            .await
            .expect("PUT with %20 should succeed");

        let delay_res = test_proxy_delay(&client, &settings, "Node A").await;
        assert!(delay_res.is_err(), "non-2xx delay must return Err, not 0ms");
        let err = delay_res.unwrap_err();
        assert!(err.contains("504"), "error should mention HTTP status: {}", err);
        assert!(err.contains("Timeout"), "error should include server body: {}", err);

        server.join().unwrap();
    }

    #[test]
    fn build_close_connection_request_encodes_id_sets_auth_and_rejects_empty() {
        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = 17999;
        settings.controller_secret = "token-abc".to_string();

        assert!(build_close_connection_url(17999, "   ").is_err());

        let url = build_close_connection_url(17999, "conn id/中文").unwrap();
        assert_eq!(
            url,
            "http://127.0.0.1:17999/connections/conn%20id%2F%E4%B8%AD%E6%96%87"
        );

        let req = build_close_connection_request(&client, &settings, "uuid-123")
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(req.method(), Method::DELETE);
        assert_eq!(req.url().as_str(), "http://127.0.0.1:17999/connections/uuid-123");
        assert_eq!(
            req.headers().get(AUTHORIZATION).unwrap().to_str().unwrap(),
            "Bearer token-abc"
        );
    }

    #[tokio::test]
    async fn close_connection_and_batch_for_process_isolates_paths_and_sends_delete() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("").to_string();
                requests.push(first_line.clone());

                if first_line.starts_with("GET /connections") {
                    let body = r#"{
                      "connections": [
                        {
                          "id": "c-work",
                          "metadata": {
                            "host": "api.openai.com",
                            "destinationIP": "1.1.1.1",
                            "destinationPort": "443",
                            "network": "tcp",
                            "process": "node.exe",
                            "processPath": "D:\\Work\\node.exe"
                          },
                          "rule": "MATCH",
                          "rulePayload": "",
                          "chains": ["PROXY"],
                          "upload": 10,
                          "download": 20,
                          "start": "2026-12-17T05:00:00Z"
                        },
                        {
                          "id": "c-other",
                          "metadata": {
                            "host": "example.com",
                            "destinationIP": "2.2.2.2",
                            "destinationPort": "443",
                            "network": "tcp",
                            "process": "node.exe",
                            "processPath": "C:\\Other\\node.exe"
                          },
                          "rule": "MATCH",
                          "rulePayload": "",
                          "chains": ["DIRECT"],
                          "upload": 10,
                          "download": 20,
                          "start": "2026-12-17T05:00:00Z"
                        }
                      ]
                    }"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(resp.as_bytes()).unwrap();
                } else if first_line.starts_with("DELETE /connections/") {
                    stream
                        .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                } else {
                    stream
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                }
            }
            requests
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = port;

        // 1. Batch close must only close D:\Work\node.exe (c-work) and NOT C:\Other\node.exe (c-other)
        let (res, _) = close_connections_for_process(
            &client,
            &settings,
            "node.exe",
            Some(r"D:\Work\node.exe"),
        )
        .await
        .unwrap();
        assert_eq!(res, CloseConnectionsResult { matched: 1, closed: 1 });

        // 2. Direct single close_connection sends DELETE /connections/{id}
        close_connection(&client, &settings, "c-other").await.unwrap();

        let requests = server.join().unwrap();
        assert!(requests[0].starts_with("GET /connections "));
        assert!(requests[1].starts_with("DELETE /connections/c-work "));
        assert!(requests[2].starts_with("DELETE /connections/c-other "));
    }

    #[tokio::test]
    async fn group_delay_encodes_group_name_parses_map_and_handles_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("");
                assert!(first_line.starts_with("GET /group/%E2%9B%93%20%E9%93%BE%E5%BC%8F%E4%BB%A3%E7%90%86/delay?"));
                assert!(!first_line.contains('+'));

                let resp = if idx == 0 {
                    let body = r#"{"Node-A":118,"Node-B":245}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                } else {
                    "HTTP/1.1 504 Gateway Timeout\r\nContent-Type: application/json\r\nContent-Length: 21\r\nConnection: close\r\n\r\n{\"message\":\"Timeout\"}".to_string()
                };
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = port;

        let map = test_group_delay(&client, &settings, "⛓ 链式代理").await.unwrap();
        assert_eq!(map.get("Node-A").copied(), Some(118));
        assert_eq!(map.get("Node-B").copied(), Some(245));

        let err = test_group_delay(&client, &settings, "⛓ 链式代理").await.unwrap_err();
        assert!(err.contains("504"));

        server.join().unwrap();
    }

    #[tokio::test]
    async fn fetch_memory_inuse_reads_first_ndjson_line_without_waiting_for_stream_eof() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf);
            let line = "{\"inuse\":25690112,\"oslimit\":0}\n";
            let chunk = format!("{:x}\r\n{}\r\n", line.len(), line);
            let headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
            stream.write_all(headers.as_bytes()).unwrap();
            stream.write_all(chunk.as_bytes()).unwrap();
            stream.flush().unwrap();
            // Intentionally keep stream open until client returns (proves we don't hang waiting for EOF)
            let _ = done_rx.recv_timeout(Duration::from_secs(3));
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = port;

        let inuse = fetch_memory_inuse(&client, &settings).await.unwrap();
        assert_eq!(inuse, 25_690_112);
        let _ = done_tx.send(());
        server.join().unwrap();
    }

    #[tokio::test]
    async fn rejects_dot_segments_in_controller_urls() {
        let settings = AppSettings::default();
        let client = Client::builder().no_proxy().build().unwrap();
        for bad in [".", "..", " .. ", " . "] {
            assert!(build_group_delay_url(&settings, bad).is_err());
            assert!(build_close_connection_url(settings.controller_port, bad).is_err());
            assert!(select_proxy_node(&client, &settings, bad, "Node").await.is_err());
            assert!(test_proxy_delay(&client, &settings, bad).await.is_err());
            assert!(update_rule_provider(&client, &settings, bad).await.is_err());
            assert!(update_proxy_provider(&client, &settings, bad).await.is_err());
            assert!(healthcheck_proxy_provider(&client, &settings, bad).await.is_err());
        }
    }

    #[tokio::test]
    async fn proxy_providers_fetch_update_and_healthcheck_work_with_percent_20() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for idx in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("").to_string();
                seen.push(first_line);
                if idx == 0 {
                    let body = r#"{
                      "providers": {
                        "default": { "vehicleType": "Compatible", "proxies": [] },
                        "My Pool": {
                          "type": "Proxy",
                          "vehicleType": "HTTP",
                          "updatedAt": "2026-12-22T00:00:00Z",
                          "subscriptionInfo": { "Upload": 100, "Download": 200, "Total": 1000, "Expire": 1893456000 },
                          "proxies": [{ "name": "SG-1" }, { "name": "JP-1" }]
                        }
                      }
                    }"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(resp.as_bytes()).unwrap();
                } else {
                    stream
                        .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .unwrap();
                }
            }
            seen
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let mut settings = AppSettings::default();
        settings.controller_port = port;

        let list = fetch_proxy_providers(&client, &settings).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "My Pool");
        assert_eq!(list[0].proxy_count, 2);
        assert_eq!(list[0].total_bytes, Some(1000));
        update_proxy_provider(&client, &settings, "My Pool").await.unwrap();
        healthcheck_proxy_provider(&client, &settings, "My Pool").await.unwrap();

        let seen = server.join().unwrap();
        assert!(seen[0].starts_with("GET /providers/proxies "));
        assert!(seen[1].starts_with("PUT /providers/proxies/My%20Pool "));
        assert!(seen[2].starts_with("GET /providers/proxies/My%20Pool/healthcheck?"));
    }

    #[test]
    fn scan_geo_assets_and_parse_mihomo_release_json_work() {
        let tmp = std::env::temp_dir().join(format!("sparklex-geo-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(tmp.join("work")).unwrap();
        let _guard = TempDirGuard(tmp.clone());
        fs::write(tmp.join("work").join("geoip.dat"), b"12345").unwrap();
        fs::write(tmp.join("work").join("Country.mmdb"), b"abcdef").unwrap();

        let assets = scan_geo_assets(&tmp);
        assert_eq!(assets.len(), 4);
        let geoip = assets.iter().find(|a| a.key == "geoip").unwrap();
        assert!(geoip.exists);
        assert_eq!(geoip.size_bytes, 5);
        let mmdb = assets.iter().find(|a| a.key == "mmdb").unwrap();
        assert!(mmdb.exists);
        assert_eq!(mmdb.file_name, "Country.mmdb");
        let asn = assets.iter().find(|a| a.key == "asn").unwrap();
        assert!(!asn.exists);

        assert!(compare_semver_newer(Some("v1.19.32"), "v1.19.33"));
        assert!(!compare_semver_newer(Some("v1.19.33"), "v1.19.33"));
        assert!(!compare_semver_newer(Some("Mihomo Meta v1.19.34"), "v1.19.33"));

        let json = serde_json::json!({
            "tag_name": "v1.19.35",
            "published_at": "2026-12-20T00:00:00Z",
            "html_url": "https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.35",
            "assets": [
                {
                    "name": "mihomo-windows-amd64-v3-v1.19.35.zip",
                    "browser_download_url": "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.35/mihomo-windows-amd64-v3-v1.19.35.zip"
                },
                {
                    "name": "mihomo-windows-amd64-compatible-v1.19.35.zip",
                    "browser_download_url": "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.35/mihomo-windows-amd64-compatible-v1.19.35.zip"
                }
            ]
        });
        let rel = parse_mihomo_release_json(&json, Some("v1.19.33".into()), "stable").unwrap();
        assert!(rel.has_update);
        assert_eq!(
            rel.asset_name.as_deref(),
            Some("mihomo-windows-amd64-compatible-v1.19.35.zip")
        );

        let evil_json = serde_json::json!({
            "tag_name": "Prerelease-Alpha",
            "html_url": "https://evil.example.invalid/phish",
            "assets": [
                {
                    "name": "mihomo-windows-amd64-compatible-alpha.zip",
                    "browser_download_url": "https://evil.example.invalid/payload.zip"
                }
            ]
        });
        let alpha_rel = parse_mihomo_release_json(&evil_json, Some("v1.19.33".into()), "alpha").unwrap();
        assert!(!alpha_rel.has_update);
        assert_eq!(alpha_rel.release_url, "https://github.com/MetaCubeX/mihomo/releases");
        assert!(alpha_rel.download_url.is_none());
    }

    #[test]
    fn dns_query_validates_inputs_and_parses_mihomo_json() {
        assert_eq!(validate_dns_query_name("Example.COM.").unwrap(), "example.com");
        assert!(validate_dns_query_name("").is_err());
        assert!(validate_dns_query_name("bad domain").is_err());
        assert!(validate_dns_query_name("-bad.example.com").is_err());
        assert!(validate_dns_query_name("a/b?c=1").is_err());
        assert_eq!(validate_dns_qtype("aaaa").unwrap(), "AAAA");
        assert!(validate_dns_qtype("ANY").is_err());
        assert!(validate_dns_qtype("AXFR").is_err());

        let json = serde_json::json!({
            "Status": 0,
            "Answer": [
                { "name": "example.com.", "type": 1, "TTL": 120, "data": "93.184.216.34" },
                { "name": "example.com.", "type": 28, "TTL": 120, "data": "2606:2800:220:1:248:1893:25c8:1946" }
            ]
        });
        let parsed = parse_mihomo_dns_json(&json, "example.com", "A", 14);
        assert_eq!(parsed.status, 0);
        assert_eq!(parsed.answers.len(), 2);
        assert_eq!(parsed.answers[0].rtype, "A");
        assert_eq!(parsed.answers[1].rtype, "AAAA");
        assert_eq!(parsed.elapsed_ms, 14);
    }
}
