use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::net::{lookup_host, TcpStream};

use crate::egress_probe::{build_pinned_custom_probe_client, validate_custom_probe_url};
use crate::models::ChainedProxyRule;
use crate::net_probes::{is_blocked_local_hostname, is_public_unicast_ip, validate_probe_host};
use crate::storage::{atomic_write_str, read_json_or_default};

pub const NODE_MONITOR_FILE: &str = "node-monitor.json";
pub const MAX_MONITOR_TARGETS: usize = 64;
pub const MAX_MONITOR_HISTORY: usize = 60;
pub const MAX_SWITCH_LOGS: usize = 50;
pub const MAX_BANDWIDTH_BYTES: u64 = 8 * 1024 * 1024;
pub const MIN_BANDWIDTH_BYTES: u64 = 64 * 1024;
pub const BANDWIDTH_TIMEOUT_SECS: u64 = 6;
pub const DEFAULT_BANDWIDTH_URL: &str = "https://speed.cloudflare.com/__down?bytes=4194304";
pub const EPHEMERAL_HOP_PREFIX: &str = "_sx_mon_hop_";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorTargetConfig {
    pub id: String,
    pub name: String,
    /// `"node"` (subscription proxy) or `"vps"` (custom self-hosted TCP endpoint).
    pub kind: String,
    #[serde(default)]
    pub proxy_name: Option<String>,
    #[serde(default)]
    pub first_hop_node: Option<String>,
    #[serde(default)]
    pub vps_host: Option<String>,
    #[serde(default)]
    pub vps_port: Option<u16>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub note: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorPolicy {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_interval_secs")]
    pub interval_secs: u64,
    #[serde(default = "default_sample_count")]
    pub sample_count: usize,
    #[serde(default = "default_bandwidth_url")]
    pub bandwidth_test_url: String,
    #[serde(default = "default_bandwidth_bytes")]
    pub bandwidth_max_bytes: u64,
    #[serde(default)]
    pub auto_switch_enabled: bool,
    #[serde(default)]
    pub target_group: Option<String>,
    #[serde(default = "default_fail_streak")]
    pub fail_streak_threshold: u32,
    #[serde(default = "default_score_margin")]
    pub score_margin: u32,
    #[serde(default = "default_cooldown_secs")]
    pub cooldown_secs: u64,
}

fn default_interval_secs() -> u64 {
    60
}
fn default_sample_count() -> usize {
    3
}
fn default_bandwidth_url() -> String {
    DEFAULT_BANDWIDTH_URL.to_string()
}
fn default_bandwidth_bytes() -> u64 {
    4 * 1024 * 1024
}
fn default_fail_streak() -> u32 {
    2
}
fn default_score_margin() -> u32 {
    12
}
fn default_cooldown_secs() -> u64 {
    60
}

impl Default for MonitorPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_secs: default_interval_secs(),
            sample_count: default_sample_count(),
            bandwidth_test_url: default_bandwidth_url(),
            bandwidth_max_bytes: default_bandwidth_bytes(),
            auto_switch_enabled: false,
            target_group: None,
            fail_streak_threshold: default_fail_streak(),
            score_margin: default_score_margin(),
            cooldown_secs: default_cooldown_secs(),
        }
    }
}

impl MonitorPolicy {
    pub fn normalize(&mut self) {
        self.interval_secs = self.interval_secs.clamp(15, 3600);
        self.sample_count = self.sample_count.clamp(1, 5);
        self.bandwidth_max_bytes = self
            .bandwidth_max_bytes
            .clamp(MIN_BANDWIDTH_BYTES, MAX_BANDWIDTH_BYTES);
        self.fail_streak_threshold = self.fail_streak_threshold.clamp(2, 10);
        self.score_margin = self.score_margin.clamp(5, 40);
        self.cooldown_secs = self.cooldown_secs.clamp(30, 3600);
        self.target_group = self
            .target_group
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let url_trimmed = self.bandwidth_test_url.trim();
        self.bandwidth_test_url = match validate_custom_probe_url(url_trimmed) {
            Ok(valid) => valid,
            Err(_) => default_bandwidth_url(),
        };
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeMonitorConfig {
    #[serde(default)]
    pub targets: Vec<MonitorTargetConfig>,
    #[serde(default)]
    pub policy: MonitorPolicy,
}

impl NodeMonitorConfig {
    pub fn normalize(&mut self) {
        self.policy.normalize();
        let mut seen = HashSet::new();
        self.targets.retain_mut(|t| {
            t.id = t.id.trim().to_string();
            t.name = t.name.trim().to_string();
            t.kind = if t.kind.trim().eq_ignore_ascii_case("vps") {
                "vps".to_string()
            } else {
                "node".to_string()
            };
            if t.id.is_empty()
                || t.id.len() > 80
                || !t
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return false;
            }
            if t.name.is_empty() || !seen.insert(t.id.clone()) {
                return false;
            }
            t.name = t.name.chars().take(64).collect();
            t.note = t
                .note
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(120).collect());

            if t.kind == "vps" {
                let host = match t.vps_host.as_deref() {
                    Some(h) => match validate_vps_host(h) {
                        Ok(clean) => clean,
                        Err(_) => return false,
                    },
                    None => return false,
                };
                let port = match t.vps_port {
                    Some(p) if p > 0 => p,
                    _ => return false,
                };
                t.vps_host = Some(host);
                t.vps_port = Some(port);
                t.proxy_name = None;
                t.first_hop_node = None;
            } else {
                let pn = match t
                    .proxy_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(s) => s.to_string(),
                    None => return false,
                };
                t.first_hop_node = t
                    .first_hop_node
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != pn)
                    .map(ToOwned::to_owned);
                t.proxy_name = Some(pn);
                t.vps_host = None;
                t.vps_port = None;
            }
            true
        });
        if self.targets.len() > MAX_MONITOR_TARGETS {
            self.targets.truncate(MAX_MONITOR_TARGETS);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorSamplePoint {
    pub ts_ms: i64,
    #[serde(default)]
    pub avg_rtt_ms: Option<u64>,
    #[serde(default)]
    pub jitter_ms: Option<u64>,
    pub loss_pct: f64,
    #[serde(default)]
    pub down_mbps: Option<f64>,
    pub score: u32,
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorTargetState {
    pub target_id: String,
    pub online: bool,
    #[serde(default)]
    pub avg_rtt_ms: Option<u64>,
    #[serde(default)]
    pub p95_rtt_ms: Option<u64>,
    #[serde(default)]
    pub jitter_ms: Option<u64>,
    pub loss_pct: f64,
    #[serde(default)]
    pub down_mbps: Option<f64>,
    pub score: u32,
    pub fail_streak: u32,
    pub last_checked_ms: i64,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub ippure_country_code: Option<String>,
    #[serde(default)]
    pub ippure_risk_score: Option<u8>,
    #[serde(default)]
    pub history: Vec<MonitorSamplePoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorSwitchLogEntry {
    pub ts_ms: i64,
    pub group: String,
    #[serde(default)]
    pub from_node: Option<String>,
    pub to_node: String,
    pub reason: String,
    #[serde(default)]
    pub score_from: Option<u32>,
    pub score_to: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeMonitorSnapshot {
    pub config: NodeMonitorConfig,
    pub states: Vec<MonitorTargetState>,
    pub switch_logs: Vec<MonitorSwitchLogEntry>,
    #[serde(default)]
    pub last_auto_switch_ms: Option<i64>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoSwitchDecision {
    pub group: String,
    pub from_node: Option<String>,
    pub to_node: String,
    pub reason: String,
    pub score_from: Option<u32>,
    pub score_to: u32,
}

#[derive(Debug, Default)]
struct NodeMonitorRuntime {
    states: HashMap<String, MonitorTargetState>,
    switch_logs: Vec<MonitorSwitchLogEntry>,
    last_auto_switch_ms: Option<i64>,
    updated_at_ms: i64,
}

#[derive(Debug, Default)]
pub struct NodeMonitorManager {
    runtime: Mutex<NodeMonitorRuntime>,
}

impl NodeMonitorManager {
    pub fn snapshot(&self, base: &Path) -> NodeMonitorSnapshot {
        let cfg = load_node_monitor_config(base);
        let guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let mut states = Vec::with_capacity(cfg.targets.len());
        for t in &cfg.targets {
            if let Some(st) = guard.states.get(&t.id) {
                states.push(st.clone());
            } else {
                states.push(MonitorTargetState {
                    target_id: t.id.clone(),
                    online: false,
                    avg_rtt_ms: None,
                    p95_rtt_ms: None,
                    jitter_ms: None,
                    loss_pct: 0.0,
                    down_mbps: None,
                    score: 0,
                    fail_streak: 0,
                    last_checked_ms: 0,
                    last_error: None,
                    ippure_country_code: None,
                    ippure_risk_score: None,
                    history: Vec::new(),
                });
            }
        }
        NodeMonitorSnapshot {
            config: cfg,
            states,
            switch_logs: guard.switch_logs.clone(),
            last_auto_switch_ms: guard.last_auto_switch_ms,
            updated_at_ms: guard.updated_at_ms,
        }
    }

    pub fn record_probe_result(
        &self,
        target_id: &str,
        ts_ms: i64,
        samples: &[Option<u64>],
        down_mbps: Option<f64>,
        last_error: Option<String>,
        ippure_cc: Option<String>,
        ippure_risk: Option<u8>,
    ) -> MonitorTargetState {
        let (avg_rtt_ms, p95_rtt_ms, jitter_ms, loss_pct) = compute_rtt_metrics(samples);
        let online = avg_rtt_ms.is_some() && loss_pct < 100.0;
        let mut guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let prev = guard.states.get(target_id).cloned();
        let eff_mbps = down_mbps.or_else(|| prev.as_ref().and_then(|p| p.down_mbps));
        let score = compute_health_score(avg_rtt_ms, jitter_ms, loss_pct, eff_mbps);
        let fail_streak = if online {
            0
        } else {
            prev.as_ref().map(|p| p.fail_streak).unwrap_or(0).saturating_add(1)
        };
        let mut history = prev.as_ref().map(|p| p.history.clone()).unwrap_or_default();
        history.push(MonitorSamplePoint {
            ts_ms,
            avg_rtt_ms,
            jitter_ms,
            loss_pct,
            down_mbps: eff_mbps,
            score,
            ok: online,
        });
        if history.len() > MAX_MONITOR_HISTORY {
            let drain = history.len() - MAX_MONITOR_HISTORY;
            history.drain(0..drain);
        }
        let next = MonitorTargetState {
            target_id: target_id.to_string(),
            online,
            avg_rtt_ms,
            p95_rtt_ms,
            jitter_ms,
            loss_pct,
            down_mbps: eff_mbps,
            score,
            fail_streak,
            last_checked_ms: ts_ms,
            last_error: if online { None } else { last_error },
            ippure_country_code: ippure_cc,
            ippure_risk_score: ippure_risk,
            history,
        };
        guard.states.insert(target_id.to_string(), next.clone());
        guard.updated_at_ms = ts_ms;
        next
    }

    pub fn record_bandwidth_only(
        &self,
        target_id: &str,
        ts_ms: i64,
        down_mbps: f64,
    ) -> Option<MonitorTargetState> {
        let mut guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        let st = guard.states.get_mut(target_id)?;
        st.down_mbps = Some(down_mbps);
        st.score = compute_health_score(st.avg_rtt_ms, st.jitter_ms, st.loss_pct, Some(down_mbps));
        st.last_checked_ms = ts_ms;
        let cloned = st.clone();
        guard.updated_at_ms = ts_ms;
        Some(cloned)
    }

    pub fn prune_removed_targets(&self, keep_ids: &HashSet<String>) {
        let mut guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        guard.states.retain(|id, _| keep_ids.contains(id));
    }

    pub fn record_switch_log(&self, entry: MonitorSwitchLogEntry) {
        let mut guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        guard.last_auto_switch_ms = Some(entry.ts_ms);
        guard.switch_logs.insert(0, entry);
        if guard.switch_logs.len() > MAX_SWITCH_LOGS {
            guard.switch_logs.truncate(MAX_SWITCH_LOGS);
        }
    }

    pub fn clear_switch_logs(&self) {
        let mut guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        guard.switch_logs.clear();
    }

    pub fn last_auto_switch_ms(&self) -> Option<i64> {
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_auto_switch_ms
    }
}

pub fn load_node_monitor_config(base: &Path) -> NodeMonitorConfig {
    let mut cfg: NodeMonitorConfig = read_json_or_default(&base.join(NODE_MONITOR_FILE));
    cfg.normalize();
    cfg
}

pub fn save_node_monitor_config(
    base: &Path,
    mut cfg: NodeMonitorConfig,
) -> Result<NodeMonitorConfig, String> {
    cfg.normalize();
    let json = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("序列化节点监控配置失败: {}", e))?;
    atomic_write_str(&base.join(NODE_MONITOR_FILE), &json)?;
    Ok(cfg)
}

pub fn validate_vps_host(raw: &str) -> Result<String, String> {
    let clean = validate_probe_host(raw)?;
    let bare = clean.trim_matches(['[', ']']);
    if is_blocked_local_hostname(bare) {
        return Err("VPS 主机名不能指向本机或局域网域名".to_string());
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !is_public_unicast_ip(ip) {
            return Err(format!("VPS 地址必须为公网单播 IP（已拦截 {}）", ip));
        }
    }
    Ok(clean)
}

pub fn build_ephemeral_hop_chain(target: &MonitorTargetConfig) -> Option<ChainedProxyRule> {
    if target.kind != "node" {
        return None;
    }
    let landing = target.proxy_name.as_deref()?.trim();
    let hop = target.first_hop_node.as_deref()?.trim();
    if landing.is_empty() || hop.is_empty() || landing == hop {
        return None;
    }
    let safe_id: String = target
        .id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(36)
        .collect();
    let chain_name = format!("{}{}", EPHEMERAL_HOP_PREFIX, safe_id);
    Some(ChainedProxyRule {
        id: chain_name.clone(),
        name: chain_name,
        dialer_proxy: hop.to_string(),
        landing_node: landing.to_string(),
        dialer_group: None,
        landing_group: None,
        enabled: true,
        note: "节点监控临时首跳链路（不写入 chains.json）".to_string(),
    })
}

pub fn compute_rtt_metrics(
    samples: &[Option<u64>],
) -> (Option<u64>, Option<u64>, Option<u64>, f64) {
    if samples.is_empty() {
        return (None, None, None, 100.0);
    }
    let mut ok_vals: Vec<u64> = samples.iter().filter_map(|v| *v).collect();
    let lost = samples.len() - ok_vals.len();
    let loss_pct = ((lost as f64 / samples.len() as f64) * 1000.0).round() / 10.0;
    if ok_vals.is_empty() {
        return (None, None, None, 100.0);
    }
    let sum: u128 = ok_vals.iter().map(|v| *v as u128).sum();
    let avg = (sum / ok_vals.len() as u128) as u64;

    let jitter = if ok_vals.len() >= 2 {
        let mut diff_sum: u128 = 0;
        let mut prev: Option<u64> = None;
        let mut pairs = 0u64;
        for s in samples.iter().flatten() {
            if let Some(p) = prev {
                diff_sum = diff_sum.saturating_add(s.abs_diff(p) as u128);
                pairs += 1;
            }
            prev = Some(*s);
        }
        if pairs > 0 {
            Some((diff_sum / pairs as u128) as u64)
        } else {
            None
        }
    } else {
        Some(0)
    };

    ok_vals.sort_unstable();
    let p95_idx = ((ok_vals.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(ok_vals.len() - 1);
    let p95 = ok_vals[p95_idx];
    (Some(avg), Some(p95), jitter, loss_pct)
}

pub fn compute_health_score(
    avg_rtt_ms: Option<u64>,
    jitter_ms: Option<u64>,
    loss_pct: f64,
    down_mbps: Option<f64>,
) -> u32 {
    let Some(rtt) = avg_rtt_ms else {
        return 0;
    };
    if loss_pct >= 100.0 {
        return 0;
    }
    let rtt_penalty = if rtt <= 40 {
        0.0
    } else {
        ((rtt - 40) as f64 / 560.0).min(1.0) * 45.0
    };
    let jitter_penalty = (jitter_ms.unwrap_or(0) as f64 / 100.0).min(1.0) * 15.0;
    let loss_penalty = (loss_pct.clamp(0.0, 100.0)) * 0.6;
    let bw_bonus = down_mbps
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|mbps| (mbps / 100.0).min(1.0) * 8.0)
        .unwrap_or(0.0);
    let raw = 100.0 - rtt_penalty - jitter_penalty - loss_penalty + bw_bonus;
    raw.round().clamp(0.0, 100.0) as u32
}

pub fn evaluate_auto_switch_decision(
    config: &NodeMonitorConfig,
    states: &[MonitorTargetState],
    current_node: Option<&str>,
    allowed_group_members: Option<&HashSet<String>>,
    last_auto_switch_ms: Option<i64>,
    now_ms: i64,
) -> Option<AutoSwitchDecision> {
    if !config.policy.auto_switch_enabled {
        return None;
    }
    let group = config.policy.target_group.as_deref()?.trim();
    if group.is_empty() {
        return None;
    }
    let fail_threshold = config.policy.fail_streak_threshold.max(2);
    let score_margin = config.policy.score_margin.max(5);
    let cooldown_secs = config.policy.cooldown_secs.clamp(30, 3600);
    if let Some(last) = last_auto_switch_ms {
        let min_gap_ms = cooldown_secs.saturating_mul(1000) as i64;
        if now_ms.saturating_sub(last) < min_gap_ms {
            return None;
        }
    }
    let state_by_id: HashMap<&str, &MonitorTargetState> =
        states.iter().map(|s| (s.target_id.as_str(), s)).collect();

    let mut best: Option<(&str, &MonitorTargetState)> = None;
    let mut current_state: Option<&MonitorTargetState> = None;
    for t in &config.targets {
        if !t.enabled || t.kind != "node" {
            continue;
        }
        let Some(proxy_name) = t.proxy_name.as_deref() else {
            continue;
        };
        if let Some(members) = allowed_group_members {
            if !members.contains(proxy_name) {
                continue;
            }
        }
        let Some(st) = state_by_id.get(t.id.as_str()).copied() else {
            continue;
        };
        if current_node == Some(proxy_name) {
            current_state = Some(st);
        }
        if st.online && st.fail_streak == 0 {
            match best {
                None => best = Some((proxy_name, st)),
                Some((_, prev_st)) if st.score > prev_st.score => {
                    best = Some((proxy_name, st));
                }
                _ => {}
            }
        }
    }
    let (best_node, best_st) = best?;
    if current_node == Some(best_node) {
        return None;
    }

    match current_state {
        Some(cur) if !cur.online && cur.fail_streak >= fail_threshold => {
            Some(AutoSwitchDecision {
                group: group.to_string(),
                from_node: current_node.map(ToOwned::to_owned),
                to_node: best_node.to_string(),
                reason: format!(
                    "连续 {} 次离线，切换至最高分健康节点（{} 分）",
                    cur.fail_streak, best_st.score
                ),
                score_from: Some(cur.score),
                score_to: best_st.score,
            })
        }
        Some(cur)
            if cur.online && best_st.score >= cur.score.saturating_add(score_margin) =>
        {
            Some(AutoSwitchDecision {
                group: group.to_string(),
                from_node: current_node.map(ToOwned::to_owned),
                to_node: best_node.to_string(),
                reason: format!(
                    "评分领先 {} 分（{} -> {}），触发抗抖动择优切换",
                    best_st.score.saturating_sub(cur.score),
                    cur.score,
                    best_st.score
                ),
                score_from: Some(cur.score),
                score_to: best_st.score,
            })
        }
        None => None,
        _ => None,
    }
}

pub async fn probe_vps_tcp(
    host: &str,
    port: u16,
    sample_count: usize,
    timeout: Duration,
) -> (Vec<Option<u64>>, Option<String>) {
    if port == 0 {
        return (
            vec![None; sample_count.max(1)],
            Some("VPS 端口必须为 1–65535".to_string()),
        );
    }
    let clean = match validate_vps_host(host) {
        Ok(h) => h,
        Err(e) => return (vec![None; sample_count.max(1)], Some(e)),
    };
    let bare = clean.trim_matches(['[', ']']);
    let addr = if let Ok(ip) = bare.parse::<IpAddr>() {
        if !is_public_unicast_ip(ip) {
            return (
                vec![None; sample_count.max(1)],
                Some(format!("VPS 地址非公网单播 IP: {}", ip)),
            );
        }
        SocketAddr::new(ip, port)
    } else {
        let resolved = match tokio::time::timeout(
            Duration::from_secs(5),
            lookup_host((bare, port)),
        )
        .await
        {
            Ok(Ok(iter)) => iter.collect::<Vec<_>>(),
            Ok(Err(e)) => {
                return (
                    vec![None; sample_count.max(1)],
                    Some(format!("DNS 解析失败: {}", e)),
                )
            }
            Err(_) => {
                return (
                    vec![None; sample_count.max(1)],
                    Some("DNS 解析超时".to_string()),
                )
            }
        };
        if resolved.is_empty() {
            return (
                vec![None; sample_count.max(1)],
                Some("DNS 未返回可用地址".to_string()),
            );
        }
        for sa in &resolved {
            if !is_public_unicast_ip(sa.ip()) {
                return (
                    vec![None; sample_count.max(1)],
                    Some(format!("DNS 解析命中非公网 IP（已拦截 {}）", sa.ip())),
                );
            }
        }
        resolved[0]
    };

    let count = sample_count.clamp(1, 5);
    let mut out = Vec::with_capacity(count);
    let mut last_err = None;
    for _ in 0..count {
        let started = Instant::now();
        match tokio::time::timeout(timeout, TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                let ms = started.elapsed().as_millis() as u64;
                drop(stream);
                out.push(Some(ms.max(1)));
            }
            Ok(Err(e)) => {
                last_err = Some(format!("TCP 连接失败: {}", e));
                out.push(None);
            }
            Err(_) => {
                last_err = Some("TCP 连接超时".to_string());
                out.push(None);
            }
        }
    }
    (out, last_err)
}

pub async fn run_bounded_bandwidth_test(
    url_raw: &str,
    max_bytes: u64,
    proxy_url: Option<&str>,
) -> Result<f64, String> {
    let valid_url = validate_custom_probe_url(url_raw)?;
    let byte_cap = max_bytes.clamp(MIN_BANDWIDTH_BYTES, MAX_BANDWIDTH_BYTES);
    let deadline = Instant::now() + Duration::from_secs(BANDWIDTH_TIMEOUT_SECS);
    let (client, pinned_url) = tokio::time::timeout(
        Duration::from_secs(5),
        build_pinned_custom_probe_client(
            &valid_url,
            proxy_url,
            Duration::from_secs(BANDWIDTH_TIMEOUT_SECS),
        ),
    )
    .await
    .map_err(|_| "带宽测速 DNS 解析超时".to_string())??;

    let started = Instant::now();
    let mut resp = tokio::time::timeout(
        Duration::from_secs(BANDWIDTH_TIMEOUT_SECS),
        client.get(&pinned_url).send(),
    )
    .await
    .map_err(|_| "带宽测速请求超时".to_string())?
    .map_err(|e| format!("带宽测速失败: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("测速端点返回 HTTP {}", resp.status().as_u16()));
    }

    let mut downloaded: u64 = 0;
    while downloaded < byte_cap {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let rem = deadline.saturating_duration_since(now);
        match tokio::time::timeout(rem, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                let take = (byte_cap - downloaded).min(chunk.len() as u64);
                downloaded = downloaded.saturating_add(take);
            }
            Ok(Err(e)) => {
                if downloaded > 0 {
                    break;
                }
                return Err(format!("读取测速数据流失败: {}", e));
            }
            Ok(Ok(None)) | Err(_) => break,
        }
    }
    if downloaded == 0 {
        return Err("未收到测速响应字节".to_string());
    }
    let elapsed_secs = started.elapsed().as_secs_f64().max(0.05);
    let mbps = ((downloaded as f64 * 8.0) / elapsed_secs) / 1_000_000.0;
    Ok((mbps * 100.0).round() / 100.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_monitor_config_normalizes_clamps_and_blocks_private_vps() {
        let mut cfg = NodeMonitorConfig {
            targets: vec![
                MonitorTargetConfig {
                    id: "ok-node".into(),
                    name: "SG-01".into(),
                    kind: "node".into(),
                    proxy_name: Some("SG-01".into()),
                    first_hop_node: Some("SG-01".into()), // self hop stripped
                    vps_host: None,
                    vps_port: None,
                    enabled: true,
                    note: None,
                },
                MonitorTargetConfig {
                    id: "bad-vps".into(),
                    name: "LAN".into(),
                    kind: "vps".into(),
                    proxy_name: None,
                    first_hop_node: None,
                    vps_host: Some("192.168.1.1".into()),
                    vps_port: Some(443),
                    enabled: true,
                    note: None,
                },
                MonitorTargetConfig {
                    id: "bad-vps-local".into(),
                    name: "Local".into(),
                    kind: "vps".into(),
                    proxy_name: None,
                    first_hop_node: None,
                    vps_host: Some("localhost.".into()),
                    vps_port: Some(443),
                    enabled: true,
                    note: None,
                },
                MonitorTargetConfig {
                    id: "ok-vps".into(),
                    name: "US-VPS".into(),
                    kind: "vps".into(),
                    proxy_name: None,
                    first_hop_node: None,
                    vps_host: Some("1.1.1.1".into()),
                    vps_port: Some(443),
                    enabled: true,
                    note: None,
                },
            ],
            policy: MonitorPolicy {
                interval_secs: 5,
                sample_count: 20,
                bandwidth_max_bytes: 999_999_999,
                bandwidth_test_url: "http://127.0.0.1:7890/big".into(),
                fail_streak_threshold: 1,
                score_margin: 1,
                cooldown_secs: 5,
                ..MonitorPolicy::default()
            },
        };
        cfg.normalize();
        assert_eq!(cfg.targets.len(), 2);
        assert!(cfg.targets[0].first_hop_node.is_none());
        assert_eq!(cfg.targets[1].id, "ok-vps");
        assert_eq!(cfg.policy.interval_secs, 15);
        assert_eq!(cfg.policy.sample_count, 5);
        assert_eq!(cfg.policy.bandwidth_max_bytes, MAX_BANDWIDTH_BYTES);
        assert_eq!(cfg.policy.bandwidth_test_url, DEFAULT_BANDWIDTH_URL);
        assert_eq!(cfg.policy.fail_streak_threshold, 2);
        assert_eq!(cfg.policy.score_margin, 5);
        assert_eq!(cfg.policy.cooldown_secs, 30);
    }

    #[test]
    fn rtt_metrics_health_score_and_ephemeral_hop_chain() {
        let (avg, p95, jitter, loss) = compute_rtt_metrics(&[Some(80), Some(100), None]);
        assert_eq!(avg, Some(90));
        assert_eq!(p95, Some(100));
        assert_eq!(jitter, Some(20));
        assert!((loss - 33.3).abs() < 0.2);

        let high = compute_health_score(Some(45), Some(5), 0.0, Some(100.0));
        let poor = compute_health_score(Some(400), Some(80), 33.3, None);
        assert!(high > poor + 25);
        assert_eq!(compute_health_score(None, None, 100.0, None), 0);

        let target = MonitorTargetConfig {
            id: "t1".into(),
            name: "US-Chain".into(),
            kind: "node".into(),
            proxy_name: Some("US-Home".into()),
            first_hop_node: Some("SG-Relay".into()),
            vps_host: None,
            vps_port: None,
            enabled: true,
            note: None,
        };
        let hop = build_ephemeral_hop_chain(&target).expect("ephemeral chain");
        assert!(hop.name.starts_with(EPHEMERAL_HOP_PREFIX));
        assert_eq!(hop.dialer_proxy, "SG-Relay");
        assert_eq!(hop.landing_node, "US-Home");
    }

    #[test]
    fn auto_switch_enforces_fail_streak_margin_and_cooldown() {
        let cfg = NodeMonitorConfig {
            targets: vec![
                MonitorTargetConfig {
                    id: "n1".into(),
                    name: "A".into(),
                    kind: "node".into(),
                    proxy_name: Some("Node-A".into()),
                    first_hop_node: None,
                    vps_host: None,
                    vps_port: None,
                    enabled: true,
                    note: None,
                },
                MonitorTargetConfig {
                    id: "n2".into(),
                    name: "B".into(),
                    kind: "node".into(),
                    proxy_name: Some("Node-B".into()),
                    first_hop_node: None,
                    vps_host: None,
                    vps_port: None,
                    enabled: true,
                    note: None,
                },
            ],
            policy: MonitorPolicy {
                auto_switch_enabled: true,
                target_group: Some("Auto".into()),
                fail_streak_threshold: 2,
                score_margin: 12,
                cooldown_secs: 60,
                ..MonitorPolicy::default()
            },
        };
        let mk_state = |id: &str, online: bool, score: u32, streak: u32| MonitorTargetState {
            target_id: id.into(),
            online,
            avg_rtt_ms: online.then_some(80),
            p95_rtt_ms: online.then_some(90),
            jitter_ms: online.then_some(5),
            loss_pct: if online { 0.0 } else { 100.0 },
            down_mbps: None,
            score,
            fail_streak: streak,
            last_checked_ms: 100_000,
            last_error: None,
            ippure_country_code: None,
            ippure_risk_score: None,
            history: Vec::new(),
        };

        // 1. Margin too small (80 vs 88) -> no switch
        let s1 = vec![mk_state("n1", true, 80, 0), mk_state("n2", true, 88, 0)];
        assert!(evaluate_auto_switch_decision(&cfg, &s1, Some("Node-A"), None, None, 100_000).is_none());

        // 2. Margin >= 12 (70 vs 92) -> switch
        let s2 = vec![mk_state("n1", true, 70, 0), mk_state("n2", true, 92, 0)];
        let dec = evaluate_auto_switch_decision(&cfg, &s2, Some("Node-A"), None, None, 100_000)
            .expect("should switch");
        assert_eq!(dec.to_node, "Node-B");

        // 2b. Group membership filter excludes non-member Node-B
        let only_a: HashSet<String> = ["Node-A".to_string()].into_iter().collect();
        assert!(evaluate_auto_switch_decision(&cfg, &s2, Some("Node-A"), Some(&only_a), None, 100_000).is_none());

        // 3. Inside cooldown window -> suppressed
        assert!(
            evaluate_auto_switch_decision(&cfg, &s2, Some("Node-A"), None, Some(70_000), 100_000)
                .is_none()
        );

        // 4. Offline streak 1 < threshold 2 -> suppressed
        let s4 = vec![mk_state("n1", false, 0, 1), mk_state("n2", true, 65, 0)];
        assert!(evaluate_auto_switch_decision(&cfg, &s4, Some("Node-A"), None, None, 100_000).is_none());

        // 5. Offline streak 2 >= threshold 2 -> switches even to lower-scoring online node
        let s5 = vec![mk_state("n1", false, 0, 2), mk_state("n2", true, 65, 0)];
        let dec5 = evaluate_auto_switch_decision(&cfg, &s5, Some("Node-A"), None, None, 100_000)
            .expect("should failover");
        assert_eq!(dec5.to_node, "Node-B");
    }

    #[tokio::test]
    async fn probe_vps_blocks_loopback_and_private_ips() {
        let (samples, err) = probe_vps_tcp("127.0.0.1", 7890, 2, Duration::from_millis(200)).await;
        assert!(samples.iter().all(|s| s.is_none()));
        assert!(err.unwrap_or_default().contains("公网"));
    }
}
