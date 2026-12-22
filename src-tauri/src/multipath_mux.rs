use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream, UdpSocket};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::models::{
    AppSettings, LinkAggregationConfig, LinkAggregationLeg, LinkAggregationLegRuntime,
    LinkAggregationSelftestResult, LinkAggregationSnapshot, LiveNicTelemetry, ProxyPoolConfig,
};
use crate::net_monitor::collect_physical_nic_counters;
use crate::socks5_udp::{
    bind_loopback_udp_matching, check_proxy_udp_target_allowed, encode_socks5_udp_datagram,
    is_transient_udp_recv_err, parse_socks5_udp_datagram, resolve_safe_udp_target_cached,
    socks5_upstream_udp_associate, Socks5UdpAddr, MAX_SOCKS5_UDP_DATAGRAM_BYTES,
};
use crate::storage::atomic_write_str;
use crate::yaml_engine::validate_rule_token;

pub const LINK_AGGREGATION_FILE: &str = "link-aggregation.json";
pub const MUX_OUTBOUND_NAME: &str = "_sx_multipath_mux";
pub const MUX_LEG_LISTENER_PREFIX: &str = "_sx_mux_leg_";
pub const DEFAULT_MUX_LISTEN_PORT: u16 = 17901;
pub const HEAVY_FLOW_THRESHOLD_BYTES: u64 = 64 * 1024;
pub const QUARANTINE_FAILURE_THRESHOLD: u32 = 3;

const DIAL_TIMEOUT: Duration = Duration::from_secs(4);
const DNS_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
const RELAY_BUF_SIZE: usize = 16 * 1024;
const UDP_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub(crate) struct LegState {
    pub config: LinkAggregationLeg,
    pub upstream_port: Option<u16>,
    pub active_flows: u32,
    pub heavy_flows: u32,
    pub heavy_flows_by_target: HashMap<String, u32>,
    pub ewma_rtt_ms: Option<u64>,
    pub consecutive_failures: u32,
    pub quarantined_until_ms: u64,
    pub assigned_streams: u64,
    pub swrr_current: i64,
    pub tx_bytes: Arc<AtomicU64>,
    pub rx_bytes: Arc<AtomicU64>,
    pub last_rate_ts_ms: i64,
    pub last_rate_tx: u64,
    pub last_rate_rx: u64,
    pub up_bps: u64,
    pub down_bps: u64,
}

impl LegState {
    fn from_config(config: LinkAggregationLeg, upstream_port: Option<u16>) -> Self {
        Self {
            config,
            upstream_port,
            active_flows: 0,
            heavy_flows: 0,
            heavy_flows_by_target: HashMap::new(),
            ewma_rtt_ms: None,
            consecutive_failures: 0,
            quarantined_until_ms: 0,
            assigned_streams: 0,
            swrr_current: 0,
            tx_bytes: Arc::new(AtomicU64::new(0)),
            rx_bytes: Arc::new(AtomicU64::new(0)),
            last_rate_ts_ms: 0,
            last_rate_tx: 0,
            last_rate_rx: 0,
            up_bps: 0,
            down_bps: 0,
        }
    }

    fn is_routable(&self) -> bool {
        if !self.config.enabled {
            return false;
        }
        if self.config.mode == "proxy" {
            self.upstream_port.is_some()
        } else {
            true
        }
    }

    fn record_rtt_ms(&mut self, rtt_ms: u64) {
        let clamped = rtt_ms.max(1);
        self.ewma_rtt_ms = Some(match self.ewma_rtt_ms {
            Some(prev) => ((prev as f64) * 0.7 + (clamped as f64) * 0.3).round() as u64,
            None => clamped,
        });
    }
}

#[derive(Debug)]
pub(crate) struct MuxSchedulerState {
    pub scheduler_mode: String,
    pub failover_retries: u8,
    pub quarantine_secs: u64,
    pub legs: Vec<LegState>,
    pub allow_loopback_targets_for_test: bool,
    pub blocked_ports: HashSet<u16>,
}

impl MuxSchedulerState {
    pub(crate) fn new(
        cfg: &LinkAggregationConfig,
        leg_ports: &HashMap<String, u16>,
        blocked_ports: HashSet<u16>,
        allow_loopback_targets_for_test: bool,
    ) -> Self {
        let legs = cfg
            .legs
            .iter()
            .cloned()
            .map(|leg| {
                let up = leg_ports.get(&leg.id).copied();
                LegState::from_config(leg, up)
            })
            .collect();
        Self {
            scheduler_mode: cfg.scheduler.clone(),
            failover_retries: cfg.failover_retries.clamp(1, 3),
            quarantine_secs: cfg.quarantine_secs.clamp(3, 120),
            legs,
            allow_loopback_targets_for_test,
            blocked_ports,
        }
    }

    pub(crate) fn update_config(
        &mut self,
        cfg: &LinkAggregationConfig,
        leg_ports: &HashMap<String, u16>,
        blocked_ports: HashSet<u16>,
    ) {
        self.scheduler_mode = cfg.scheduler.clone();
        self.failover_retries = cfg.failover_retries.clamp(1, 3);
        self.quarantine_secs = cfg.quarantine_secs.clamp(3, 120);
        self.blocked_ports = blocked_ports;

        let mut existing: HashMap<String, LegState> = self
            .legs
            .drain(..)
            .map(|st| (st.config.id.clone(), st))
            .collect();
        let prev_avg_assigned = if !existing.is_empty() {
            let sum: u64 = existing.values().map(|l| l.assigned_streams).sum();
            sum / (existing.len() as u64)
        } else {
            0
        };
        let mut next_legs = Vec::with_capacity(cfg.legs.len());
        for leg in &cfg.legs {
            let up = leg_ports.get(&leg.id).copied();
            if let Some(mut old) = existing.remove(&leg.id) {
                old.config = leg.clone();
                old.upstream_port = up;
                next_legs.push(old);
            } else {
                let mut fresh = LegState::from_config(leg.clone(), up);
                fresh.assigned_streams = prev_avg_assigned;
                next_legs.push(fresh);
            }
        }
        self.legs = next_legs;
    }

    pub(crate) fn pick_candidate(
        &mut self,
        target_origin: &str,
        excluded: &HashSet<String>,
        now_ms: u64,
    ) -> Option<(String, LinkAggregationLeg, Option<u16>, Arc<AtomicU64>, Arc<AtomicU64>)> {
        let candidate_indices: Vec<usize> = self
            .legs
            .iter()
            .enumerate()
            .filter(|(_, l)| l.is_routable() && !excluded.contains(&l.config.id))
            .map(|(i, _)| i)
            .collect();
        if candidate_indices.is_empty() {
            return None;
        }

        let healthy: Vec<usize> = candidate_indices
            .iter()
            .copied()
            .filter(|&i| now_ms >= self.legs[i].quarantined_until_ms)
            .collect();

        let chosen_idx = if healthy.is_empty() {
            // All enabled legs quarantined: probe earliest-expiring leg to recover cleanly.
            *candidate_indices
                .iter()
                .min_by_key(|&&i| self.legs[i].quarantined_until_ms)
                .unwrap()
        } else if self.scheduler_mode == "weighted_rr" {
            self.pick_swrr(&healthy)
        } else {
            // Anti-starvation dynamic scheduler:
            // 1. Avoid legs already carrying heavy flows to the same target origin.
            // Skip per-origin hard exclusion for the shared "udp:assoc" bucket so one >=64 KiB
            // UDP session does not override weighted scheduling across unrelated UDP clients.
            let pool: Vec<usize> = if target_origin == "udp:assoc" {
                healthy.clone()
            } else {
                let min_target_heavy = healthy
                    .iter()
                    .map(|&i| {
                        self.legs[i]
                            .heavy_flows_by_target
                            .get(target_origin)
                            .copied()
                            .unwrap_or(0)
                    })
                    .min()
                    .unwrap_or(0);
                healthy
                    .iter()
                    .copied()
                    .filter(|&i| {
                        self.legs[i]
                            .heavy_flows_by_target
                            .get(target_origin)
                            .copied()
                            .unwrap_or(0)
                            == min_target_heavy
                    })
                    .collect()
            };

            // 2. Enforce 1 / (2 * N) minimum probe share floor across healthy legs when not in heavy collision fallback.
            let n = healthy.len() as u64;
            let total_assigned: u64 = healthy.iter().map(|&i| self.legs[i].assigned_streams).sum();
            let starved_opt = if pool.len() > 1 && total_assigned >= n {
                pool.iter()
                    .copied()
                    .filter(|&i| self.legs[i].assigned_streams.saturating_mul(2 * n) < total_assigned)
                    .min_by_key(|&i| {
                        (
                            self.legs[i].assigned_streams,
                            self.legs[i].ewma_rtt_ms.unwrap_or(200),
                            i,
                        )
                    })
            } else {
                None
            };

            if let Some(starved) = starved_opt {
                let pool_total_weight: i64 = pool
                    .iter()
                    .map(|&i| self.legs[i].config.weight.max(1) as i64)
                    .sum();
                for &i in &pool {
                    self.legs[i].swrr_current += self.legs[i].config.weight.max(1) as i64;
                }
                self.legs[starved].swrr_current -= pool_total_weight;
                starved
            } else if pool.iter().any(|&i| self.legs[i].heavy_flows > 0) {
                // 3. When any candidate carries elephant flows, minimize weighted load score.
                let pool_total_weight: i64 = pool
                    .iter()
                    .map(|&i| self.legs[i].config.weight.max(1) as i64)
                    .sum();
                for &i in &pool {
                    self.legs[i].swrr_current += self.legs[i].config.weight.max(1) as i64;
                }
                let winner = *pool
                    .iter()
                    .min_by(|&&a, &&b| {
                        let la = &self.legs[a];
                        let lb = &self.legs[b];
                        let ca = ((la.active_flows as f64) + 3.0 * (la.heavy_flows as f64))
                            / (la.config.weight.max(1) as f64);
                        let cb = ((lb.active_flows as f64) + 3.0 * (lb.heavy_flows as f64))
                            / (lb.config.weight.max(1) as f64);
                        ca.total_cmp(&cb)
                            .then_with(|| lb.swrr_current.cmp(&la.swrr_current))
                            .then_with(|| {
                                la.ewma_rtt_ms
                                    .unwrap_or(200)
                                    .cmp(&lb.ewma_rtt_ms.unwrap_or(200))
                            })
                            .then_with(|| a.cmp(&b))
                    })
                    .unwrap();
                self.legs[winner].swrr_current -= pool_total_weight;
                winner
            } else {
                // 4. Exact smooth weighted round-robin with RTT tie-break.
                self.pick_swrr(&pool)
            }
        };

        let leg = &mut self.legs[chosen_idx];
        leg.active_flows = leg.active_flows.saturating_add(1);
        leg.assigned_streams = leg.assigned_streams.saturating_add(1);
        Some((
            leg.config.id.clone(),
            leg.config.clone(),
            leg.upstream_port,
            Arc::clone(&leg.tx_bytes),
            Arc::clone(&leg.rx_bytes),
        ))
    }

    fn pick_swrr(&mut self, pool: &[usize]) -> usize {
        let total_weight: i64 = pool
            .iter()
            .map(|&i| self.legs[i].config.weight.max(1) as i64)
            .sum();
        for &i in pool {
            self.legs[i].swrr_current += self.legs[i].config.weight.max(1) as i64;
        }
        let winner = *pool
            .iter()
            .max_by(|&&a, &&b| {
                let la = &self.legs[a];
                let lb = &self.legs[b];
                la.swrr_current
                    .cmp(&lb.swrr_current)
                    .then_with(|| {
                        let ca = (la.active_flows as f64) / (la.config.weight.max(1) as f64);
                        let cb = (lb.active_flows as f64) / (lb.config.weight.max(1) as f64);
                        cb.total_cmp(&ca)
                    })
                    .then_with(|| {
                        lb.ewma_rtt_ms
                            .unwrap_or(200)
                            .cmp(&la.ewma_rtt_ms.unwrap_or(200))
                    })
                    .then_with(|| b.cmp(&a))
            })
            .unwrap();
        self.legs[winner].swrr_current -= total_weight;
        winner
    }

    pub(crate) fn record_success_opt(&mut self, leg_id: &str, rtt_ms: Option<u64>) {
        if let Some(leg) = self.legs.iter_mut().find(|l| l.config.id == leg_id) {
            leg.consecutive_failures = 0;
            leg.quarantined_until_ms = 0;
            if let Some(rtt) = rtt_ms {
                leg.record_rtt_ms(rtt);
            }
        }
    }

    pub(crate) fn record_success(&mut self, leg_id: &str, rtt_ms: u64) {
        self.record_success_opt(leg_id, Some(rtt_ms));
    }

    pub(crate) fn record_failure(&mut self, leg_id: &str, now_ms: u64) {
        let q_ms = self.quarantine_secs.saturating_mul(1000);
        if let Some(leg) = self.legs.iter_mut().find(|l| l.config.id == leg_id) {
            leg.consecutive_failures = leg.consecutive_failures.saturating_add(1);
            if leg.consecutive_failures >= QUARANTINE_FAILURE_THRESHOLD {
                leg.quarantined_until_ms = now_ms.saturating_add(q_ms);
            }
        }
    }

    pub(crate) fn promote_heavy(&mut self, leg_id: &str, target_origin: &str) {
        if let Some(leg) = self.legs.iter_mut().find(|l| l.config.id == leg_id) {
            leg.heavy_flows = leg.heavy_flows.saturating_add(1);
            if target_origin != "udp:assoc" {
                *leg.heavy_flows_by_target
                    .entry(target_origin.to_string())
                    .or_insert(0) += 1;
            }
        }
    }

    pub(crate) fn release_lease(&mut self, leg_id: &str, target_origin: &str, was_heavy: bool) {
        if let Some(leg) = self.legs.iter_mut().find(|l| l.config.id == leg_id) {
            leg.active_flows = leg.active_flows.saturating_sub(1);
            if was_heavy {
                leg.heavy_flows = leg.heavy_flows.saturating_sub(1);
                if target_origin != "udp:assoc" {
                    if let Some(cnt) = leg.heavy_flows_by_target.get_mut(target_origin) {
                        if *cnt <= 1 {
                            leg.heavy_flows_by_target.remove(target_origin);
                        } else {
                            *cnt -= 1;
                        }
                    }
                }
            }
        }
    }
}

/// RAII lease guard ensuring active/heavy flow counters always unwind on cancellation or drop.
pub(crate) struct MuxFlowLease {
    scheduler: Arc<Mutex<MuxSchedulerState>>,
    leg_id: String,
    target_origin: String,
    heavy: bool,
}

impl MuxFlowLease {
    fn new(
        scheduler: Arc<Mutex<MuxSchedulerState>>,
        leg_id: String,
        target_origin: String,
    ) -> Self {
        Self {
            scheduler,
            leg_id,
            target_origin,
            heavy: false,
        }
    }

    fn promote_heavy(&mut self) {
        if self.heavy {
            return;
        }
        self.heavy = true;
        if let Ok(mut st) = self.scheduler.lock() {
            st.promote_heavy(&self.leg_id, &self.target_origin);
        }
    }
}

impl Drop for MuxFlowLease {
    fn drop(&mut self) {
        if let Ok(mut st) = self.scheduler.lock() {
            st.release_lease(&self.leg_id, &self.target_origin, self.heavy);
        }
    }
}

pub fn load_link_aggregation_config(base: &Path) -> LinkAggregationConfig {
    let p = base.join(LINK_AGGREGATION_FILE);
    let mut cfg = fs::read_to_string(&p)
        .ok()
        .and_then(|raw| serde_json::from_str::<LinkAggregationConfig>(&raw).ok())
        .unwrap_or_default();
    cfg.normalize();
    cfg
}

pub fn save_link_aggregation_config(
    base: &Path,
    mut cfg: LinkAggregationConfig,
) -> Result<LinkAggregationConfig, String> {
    cfg.normalize();
    let json = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("序列化链路聚合配置失败: {}", e))?;
    atomic_write_str(&base.join(LINK_AGGREGATION_FILE), &json)?;
    Ok(cfg)
}

pub fn is_forbidden_mux_proxy_target(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed == MUX_OUTBOUND_NAME {
        return true;
    }
    matches!(
        trimmed.to_ascii_uppercase().as_str(),
        "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE" | "GLOBAL"
    )
}

pub fn validate_link_aggregation_config(
    cfg: &LinkAggregationConfig,
    settings: &AppSettings,
    pool_cfg: Option<&ProxyPoolConfig>,
    extra_blocked_ports: &[u16],
) -> Result<(), String> {
    if cfg.listen_port < 1024 || cfg.listen_port == 65535 {
        return Err("链路聚合监听端口必须位于 1024–65534 之间".to_string());
    }
    if cfg.enabled
        && (cfg.listen_port == settings.mixed_port
            || cfg.listen_port == settings.controller_port
            || (settings.effective_system_proxy_mode() == "pac"
                && settings.pac_port >= 1024
                && cfg.listen_port == settings.pac_port)
            || cfg.listen_port == 7890
            || cfg.listen_port == 7891
            || cfg.listen_port == 7897
            || extra_blocked_ports.contains(&cfg.listen_port))
    {
        return Err(format!(
            "链路聚合监听端口 {} 与代理、控制器或限速中继端口冲突",
            cfg.listen_port
        ));
    }
    if cfg.enabled {
        if let Some(pool) = pool_cfg.filter(|p| p.enabled) {
            if pool.entries.iter().any(|e| e.enabled && e.port == cfg.listen_port) {
                return Err(format!(
                    "链路聚合监听端口 {} 与代理池入口端口冲突",
                    cfg.listen_port
                ));
            }
        }
    }
    let mut seen_ids = HashSet::new();
    for leg in &cfg.legs {
        if leg.id.trim().is_empty() || !seen_ids.insert(leg.id.clone()) {
            return Err(format!("链路线路 ID 无效或重复: {}", leg.id));
        }
        if leg.mode == "proxy" {
            let pname = validate_rule_token("代理分流目标节点", &leg.proxy_name)?;
            if pname == MUX_OUTBOUND_NAME {
                return Err("代理线路不能指向 _sx_multipath_mux 自身（防自环）".to_string());
            }
            if is_forbidden_mux_proxy_target(&pname) {
                return Err(format!(
                    "代理线路不能指向内置出口 {}（直连请使用物理网卡直出模式）",
                    pname
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn is_blocked_target_ip(ip: IpAddr, allow_loopback: bool) -> bool {
    if allow_loopback {
        return false;
    }
    crate::socks5_udp::is_loopback_or_unspecified_ip(ip)
}

pub(crate) fn is_blocked_target_host(
    host: &str,
    port: u16,
    allow_loopback: bool,
    blocked_ports: &HashSet<u16>,
) -> bool {
    if port == 0 {
        return true;
    }
    let trimmed = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if trimmed.is_empty() {
        return true;
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        if is_blocked_target_ip(ip, allow_loopback) {
            return true;
        }
        if blocked_ports.contains(&port) && is_loopback_ip(ip) {
            return true;
        }
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !allow_loopback && (lower == "localhost" || lower.ends_with(".localhost")) {
        return true;
    }
    false
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    crate::socks5_udp::is_loopback_ip_strict(ip)
}

#[cfg(target_os = "windows")]
fn bind_socket_to_interface(socket: &TcpSocket, if_index: u32, is_ipv6: bool) -> Result<(), String> {
    if if_index == 0 {
        return Ok(());
    }
    use std::os::windows::io::AsRawSocket;
    use windows::Win32::Networking::WinSock::{
        setsockopt, IPPROTO_IP, IPPROTO_IPV6, IPV6_UNICAST_IF, IP_UNICAST_IF, SOCKET,
    };

    let raw = SOCKET(socket.as_raw_socket() as usize);
    let (level, optname, optval) = if is_ipv6 {
        // Windows IPV6_UNICAST_IF expects host byte order.
        (IPPROTO_IPV6.0, IPV6_UNICAST_IF, if_index.to_ne_bytes())
    } else {
        // Windows IP_UNICAST_IF expects network byte order (big-endian).
        (IPPROTO_IP.0, IP_UNICAST_IF, if_index.to_be_bytes())
    };
    let rc = unsafe { setsockopt(raw, level, optname, Some(&optval)) };
    if rc != 0 {
        let wsa_err = unsafe { windows::Win32::Networking::WinSock::WSAGetLastError().0 };
        return Err(format!(
            "setsockopt 绑定网卡 if_index={} 失败 (rc={}, wsa={})",
            if_index, rc, wsa_err
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn bind_udp_socket_to_interface(
    socket: &UdpSocket,
    if_index: u32,
    is_ipv6: bool,
) -> Result<(), String> {
    if if_index == 0 {
        return Ok(());
    }
    use std::os::windows::io::AsRawSocket;
    use windows::Win32::Networking::WinSock::{
        setsockopt, IPPROTO_IP, IPPROTO_IPV6, IPV6_UNICAST_IF, IP_UNICAST_IF, SOCKET,
    };

    let raw = SOCKET(socket.as_raw_socket() as usize);
    let (level, optname, optval) = if is_ipv6 {
        (IPPROTO_IPV6.0, IPV6_UNICAST_IF, if_index.to_ne_bytes())
    } else {
        (IPPROTO_IP.0, IP_UNICAST_IF, if_index.to_be_bytes())
    };
    let rc = unsafe { setsockopt(raw, level, optname, Some(&optval)) };
    if rc != 0 {
        let wsa_err = unsafe { windows::Win32::Networking::WinSock::WSAGetLastError().0 };
        return Err(format!(
            "setsockopt 绑定 UDP 网卡 if_index={} 失败 (rc={}, wsa={})",
            if_index, rc, wsa_err
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn bind_udp_socket_to_interface(
    _socket: &UdpSocket,
    _if_index: u32,
    _is_ipv6: bool,
) -> Result<(), String> {
    Ok(())
}

enum MuxUdpBackend {
    Proxy {
        control: TcpStream,
        relay_addr: SocketAddr,
        socket: UdpSocket,
    },
    Direct {
        if_index: u32,
        out_v4: UdpSocket,
        out_v6: Option<UdpSocket>,
    },
}

struct MuxUdpOpenErr {
    message: String,
    leg_unhealthy: bool,
}

async fn open_mux_udp_backend_with_failover(
    scheduler: &Arc<Mutex<MuxSchedulerState>>,
) -> Result<(MuxUdpBackend, MuxFlowLease, Arc<AtomicU64>, Arc<AtomicU64>, bool, HashSet<u16>), String>
{
    let target_origin = "udp:assoc".to_string();
    let (max_attempts, allow_loopback, blocked_ports) = {
        let st = scheduler.lock().map_err(|_| "调度器锁异常".to_string())?;
        let routable = st.legs.iter().filter(|l| l.is_routable()).count();
        let retries = (st.failover_retries as usize).saturating_add(1);
        (
            routable.min(retries).max(1),
            st.allow_loopback_targets_for_test,
            st.blocked_ports.clone(),
        )
    };

    let mut excluded = HashSet::new();
    let mut last_err = String::new();
    for _ in 0..max_attempts {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        let picked = {
            let mut st = scheduler.lock().map_err(|_| "调度器锁异常".to_string())?;
            st.pick_candidate(&target_origin, &excluded, now_ms)
        };
        let Some((leg_id, leg_cfg, upstream_port, tx_counter, rx_counter)) = picked else {
            break;
        };
        excluded.insert(leg_id.clone());
        let lease = MuxFlowLease::new(Arc::clone(scheduler), leg_id.clone(), target_origin.clone());
        let start = Instant::now();

        let opened: Result<(MuxUdpBackend, Option<u64>), MuxUdpOpenErr> = if leg_cfg.mode == "proxy" {
            match upstream_port {
                Some(up_port) => match socks5_upstream_udp_associate(up_port).await {
                    Ok((control, relay_addr)) => {
                        match bind_loopback_udp_matching(relay_addr).await {
                            Ok(socket) => Ok((
                                MuxUdpBackend::Proxy {
                                    control,
                                    relay_addr,
                                    socket,
                                },
                                Some(start.elapsed().as_millis().max(1) as u64),
                            )),
                            Err(e) => Err(MuxUdpOpenErr {
                                message: format!("绑定聚合代理 UDP 套接字失败: {}", e),
                                leg_unhealthy: false,
                            }),
                        }
                    }
                    Err(e) => Err(MuxUdpOpenErr {
                        leg_unhealthy: !e.command_unsupported,
                        message: e.message,
                    }),
                },
                None => Err(MuxUdpOpenErr {
                    message: "代理支路未分配本地监听端口".to_string(),
                    leg_unhealthy: true,
                }),
            }
        } else {
            match UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await {
                Ok(out_v4) => match bind_udp_socket_to_interface(&out_v4, leg_cfg.if_index, false) {
                    Ok(()) => Ok((
                        MuxUdpBackend::Direct {
                            if_index: leg_cfg.if_index,
                            out_v4,
                            out_v6: None,
                        },
                        // Do not pollute shared TCP EWMA RTT with local UDP bind latency.
                        None,
                    )),
                    Err(e) => Err(MuxUdpOpenErr {
                        message: e,
                        leg_unhealthy: true,
                    }),
                },
                Err(e) => Err(MuxUdpOpenErr {
                    message: format!("绑定聚合直连 UDP 套接字失败: {}", e),
                    leg_unhealthy: false,
                }),
            }
        };

        match opened {
            Ok((backend, rtt_opt)) => {
                if let Ok(mut st) = scheduler.lock() {
                    st.record_success_opt(&leg_id, rtt_opt);
                }
                return Ok((
                    backend,
                    lease,
                    tx_counter,
                    rx_counter,
                    allow_loopback,
                    blocked_ports,
                ));
            }
            Err(fail) => {
                if fail.leg_unhealthy {
                    let fail_ts = Utc::now().timestamp_millis().max(0) as u64;
                    if let Ok(mut st) = scheduler.lock() {
                        st.record_failure(&leg_id, fail_ts);
                    }
                }
                drop(lease);
                last_err = fail.message;
            }
        }
    }

    Err(if last_err.is_empty() {
        "没有可用的聚合 UDP 链路".to_string()
    } else {
        last_err
    })
}

async fn handle_socks5_udp_associate(
    mut client: TcpStream,
    scheduler: Arc<Mutex<MuxSchedulerState>>,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), String> {
    let client_udp = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|e| format!("绑定聚合客户端 UDP 端口失败: {}", e))?;
    let local_addr = client_udp
        .local_addr()
        .map_err(|e| format!("读取聚合客户端 UDP 端口失败: {}", e))?;
    let open_res = tokio::select! {
        _ = shutdown.changed() => return Ok(()),
        r = open_mux_udp_backend_with_failover(&scheduler) => r,
    };
    let (mut backend, mut lease, tx_counter, rx_counter, allow_loopback, blocked_ports) =
        match open_res {
            Ok(ok) => ok,
            Err(err) => {
                let _ = client
                    .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await;
                return Err(err);
            }
        };

    let pb = local_addr.port().to_be_bytes();
    client
        .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, pb[0], pb[1]])
        .await
        .map_err(|e| e.to_string())?;

    let mut client_peer: Option<SocketAddr> = None;
    let mut total_bytes: u64 = 0;
    let mut cbuf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
    let mut ubuf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
    let mut ctrl_buf = [0u8; 64];
    let mut up_ctrl_buf = [0u8; 64];
    let idle = tokio::time::sleep(UDP_IDLE_TIMEOUT);
    tokio::pin!(idle);

    match &mut backend {
        MuxUdpBackend::Proxy {
            control,
            relay_addr,
            socket,
        } => {
            let up_relay = *relay_addr;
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
                    res = control.read(&mut up_ctrl_buf) => {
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
                        if !check_proxy_udp_target_allowed(&pkt.addr, pkt.port, allow_loopback, &blocked_ports) {
                            continue;
                        }
                        if client_peer.is_none() {
                            client_peer = Some(peer);
                        }
                        idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                        if socket.send_to(&cbuf[..n], up_relay).await.is_ok() {
                            let len = pkt.payload.len() as u64;
                            tx_counter.fetch_add(len, Ordering::Relaxed);
                            total_bytes = total_bytes.saturating_add(len);
                            if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                                lease.promote_heavy();
                            }
                        }
                    }
                    res = socket.recv_from(&mut ubuf) => {
                        let (n, src) = match res {
                            Ok(v) => v,
                            Err(e) if is_transient_udp_recv_err(&e) => continue,
                            Err(_) => break,
                        };
                        if src != up_relay {
                            continue;
                        }
                        let Some(peer) = client_peer else {
                            continue;
                        };
                        let Ok(pkt) = parse_socks5_udp_datagram(&ubuf[..n]) else {
                            continue;
                        };
                        idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                        if client_udp.send_to(&ubuf[..n], peer).await.is_ok() {
                            let len = pkt.payload.len() as u64;
                            rx_counter.fetch_add(len, Ordering::Relaxed);
                            total_bytes = total_bytes.saturating_add(len);
                            if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                                lease.promote_heavy();
                            }
                        }
                    }
                }
            }
        }
        MuxUdpBackend::Direct {
            if_index,
            out_v4,
            out_v6,
        } => {
            let nic_if_index = *if_index;
            let mut dns_cache = HashMap::new();
            let mut v6buf: Vec<u8> = Vec::new();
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
                            None,
                            &blocked_ports,
                            allow_loopback,
                            &mut dns_cache,
                        ).await else {
                            continue;
                        };
                        if client_peer.is_none() {
                            client_peer = Some(peer);
                        }
                        idle.as_mut().reset(tokio::time::Instant::now() + UDP_IDLE_TIMEOUT);
                        let sent = if dest.is_ipv6() {
                            if out_v6.is_none() {
                                if let Ok(s6) = UdpSocket::bind((Ipv6Addr::UNSPECIFIED, 0)).await {
                                    if bind_udp_socket_to_interface(&s6, nic_if_index, true).is_ok() {
                                        *out_v6 = Some(s6);
                                        v6buf = vec![0u8; MAX_SOCKS5_UDP_DATAGRAM_BYTES];
                                    }
                                }
                            }
                            if let Some(ref s6) = out_v6 {
                                s6.send_to(&pkt.payload, dest).await.is_ok()
                            } else {
                                false
                            }
                        } else {
                            out_v4.send_to(&pkt.payload, dest).await.is_ok()
                        };
                        if sent {
                            let len = pkt.payload.len() as u64;
                            tx_counter.fetch_add(len, Ordering::Relaxed);
                            total_bytes = total_bytes.saturating_add(len);
                            if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                                lease.promote_heavy();
                            }
                        }
                    }
                    res = out_v4.recv_from(&mut ubuf) => {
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
                            &ubuf[..n],
                        ) {
                            if client_udp.send_to(&wire, peer).await.is_ok() {
                                let len = n as u64;
                                rx_counter.fetch_add(len, Ordering::Relaxed);
                                total_bytes = total_bytes.saturating_add(len);
                                if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                                    lease.promote_heavy();
                                }
                            }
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
                                *out_v6 = None;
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
                            if client_udp.send_to(&wire, peer).await.is_ok() {
                                let len = n as u64;
                                rx_counter.fetch_add(len, Ordering::Relaxed);
                                total_bytes = total_bytes.saturating_add(len);
                                if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                                    lease.promote_heavy();
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    drop(lease);
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn bind_socket_to_interface(_socket: &TcpSocket, _if_index: u32, _is_ipv6: bool) -> Result<(), String> {
    Ok(())
}

struct DialFailure {
    message: String,
    leg_unhealthy: bool,
}

async fn dial_direct_bound(
    host: &str,
    port: u16,
    if_index: u32,
    allow_loopback: bool,
    blocked_ports: &HashSet<u16>,
) -> Result<(TcpStream, u64), DialFailure> {
    let trimmed = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    let addrs: Vec<SocketAddr> = if let Ok(ip) = trimmed.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        let lookup = tokio::time::timeout(DNS_TIMEOUT, tokio::net::lookup_host((trimmed, port)))
            .await
            .map_err(|_| DialFailure {
                message: format!("DNS 解析超时: {}", trimmed),
                leg_unhealthy: false,
            })?
            .map_err(|e| DialFailure {
                message: format!("DNS 解析失败 ({}): {}", trimmed, e),
                leg_unhealthy: false,
            })?;
        lookup.collect()
    };

    if addrs.is_empty() {
        return Err(DialFailure {
            message: format!("未解析到可用 IP: {}", trimmed),
            leg_unhealthy: false,
        });
    }

    let mut last_err = String::new();
    let mut saw_leg_error = false;
    let mut saw_policy_block = false;
    for addr in addrs {
        if is_blocked_target_ip(addr.ip(), allow_loopback) {
            last_err = format!("拦截目标地址 {}", addr.ip());
            saw_policy_block = true;
            continue;
        }
        if blocked_ports.contains(&addr.port()) && is_loopback_ip(addr.ip()) {
            last_err = format!("拦截内部回环端口 {}", addr.port());
            saw_policy_block = true;
            continue;
        }
        let socket = if addr.is_ipv6() {
            TcpSocket::new_v6().map_err(|e| DialFailure {
                message: format!("创建 IPv6 Socket 失败: {}", e),
                leg_unhealthy: true,
            })?
        } else {
            TcpSocket::new_v4().map_err(|e| DialFailure {
                message: format!("创建 IPv4 Socket 失败: {}", e),
                leg_unhealthy: true,
            })?
        };
        if let Err(e) = bind_socket_to_interface(&socket, if_index, addr.is_ipv6()) {
            last_err = e;
            saw_leg_error = true;
            continue;
        }
        let start = Instant::now();
        match tokio::time::timeout(DIAL_TIMEOUT, socket.connect(addr)).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                let rtt = start.elapsed().as_millis().max(1) as u64;
                return Ok((stream, rtt));
            }
            Ok(Err(e)) => {
                last_err = format!("直连 {} 失败: {}", addr, e);
                saw_leg_error = true;
            }
            Err(_) => {
                last_err = format!("直连 {} 超时", addr);
                saw_leg_error = true;
            }
        }
    }
    Err(DialFailure {
        message: if last_err.is_empty() {
            format!("无法连接 {}:{}", trimmed, port)
        } else {
            last_err
        },
        leg_unhealthy: saw_leg_error && !saw_policy_block,
    })
}

async fn dial_via_socks5_leg(
    upstream_port: u16,
    host: &str,
    port: u16,
) -> Result<(TcpStream, u64), String> {
    let start = Instant::now();
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, upstream_port));
    let mut stream = tokio::time::timeout(DIAL_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| format!("连接代理支路 127.0.0.1:{} 超时", upstream_port))?
        .map_err(|e| format!("连接代理支路 127.0.0.1:{} 失败: {}", upstream_port, e))?;
    let _ = stream.set_nodelay(true);

    let handshake = async {
        // Greeting: SOCKS5, 1 method, NO AUTH
        stream.write_all(&[0x05, 0x01, 0x00]).await?;
        let mut resp = [0u8; 2];
        stream.read_exact(&mut resp).await?;
        if resp[0] != 0x05 || resp[1] != 0x00 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "SOCKS5 认证协商失败",
            ));
        }

        let trimmed = host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .trim_end_matches('.');
        let mut req = Vec::with_capacity(7 + trimmed.len());
        req.extend_from_slice(&[0x05, 0x01, 0x00]);
        if let Ok(v4) = trimmed.parse::<Ipv4Addr>() {
            req.push(0x01);
            req.extend_from_slice(&v4.octets());
        } else if let Ok(v6) = trimmed.parse::<Ipv6Addr>() {
            req.push(0x04);
            req.extend_from_slice(&v6.octets());
        } else {
            let hb = trimmed.as_bytes();
            if hb.is_empty() || hb.len() > 255 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "无效域名长度",
                ));
            }
            req.push(0x03);
            req.push(hb.len() as u8);
            req.extend_from_slice(hb);
        }
        req.extend_from_slice(&port.to_be_bytes());
        stream.write_all(&req).await?;

        let mut hdr = [0u8; 4];
        stream.read_exact(&mut hdr).await?;
        if hdr[0] != 0x05 || hdr[1] != 0x00 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                format!("代理支路 SOCKS5 CONNECT 拒绝 (rep=0x{:02x})", hdr[1]),
            ));
        }
        match hdr[3] {
            0x01 => {
                let mut skip = [0u8; 6];
                stream.read_exact(&mut skip).await?;
            }
            0x04 => {
                let mut skip = [0u8; 18];
                stream.read_exact(&mut skip).await?;
            }
            0x03 => {
                let mut len = [0u8; 1];
                stream.read_exact(&mut len).await?;
                let mut skip = vec![0u8; len[0] as usize + 2];
                stream.read_exact(&mut skip).await?;
            }
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "未知 SOCKS5 ATYP",
                ));
            }
        }
        Ok(())
    };

    tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake)
        .await
        .map_err(|_| "代理支路 SOCKS5 握手超时".to_string())?
        .map_err(|e| e.to_string())?;

    let rtt = start.elapsed().as_millis().max(1) as u64;
    Ok((stream, rtt))
}

async fn try_connect_with_failover(
    scheduler: &Arc<Mutex<MuxSchedulerState>>,
    host: &str,
    port: u16,
) -> Result<(TcpStream, MuxFlowLease, Arc<AtomicU64>, Arc<AtomicU64>), String> {
    let norm_host = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let target_origin = format!("{}:{}", norm_host, port);
    let (max_attempts, allow_loopback, blocked_ports) = {
        let st = scheduler.lock().map_err(|_| "调度器锁异常".to_string())?;
        let routable = st.legs.iter().filter(|l| l.is_routable()).count();
        let retries = (st.failover_retries as usize).saturating_add(1);
        (
            routable.min(retries).max(1),
            st.allow_loopback_targets_for_test,
            st.blocked_ports.clone(),
        )
    };

    let mut excluded = HashSet::new();
    let mut last_err = String::new();
    for _ in 0..max_attempts {
        let now_ms = Utc::now().timestamp_millis().max(0) as u64;
        let picked = {
            let mut st = scheduler.lock().map_err(|_| "调度器锁异常".to_string())?;
            st.pick_candidate(&target_origin, &excluded, now_ms)
        };
        let Some((leg_id, leg_cfg, upstream_port, tx_counter, rx_counter)) = picked else {
            break;
        };
        excluded.insert(leg_id.clone());
        let lease = MuxFlowLease::new(Arc::clone(scheduler), leg_id.clone(), target_origin.clone());

        let dial_res: Result<(TcpStream, u64), DialFailure> = if leg_cfg.mode == "proxy" {
            match upstream_port {
                Some(up_port) => dial_via_socks5_leg(up_port, host, port)
                    .await
                    .map_err(|message| DialFailure {
                        message,
                        leg_unhealthy: true,
                    }),
                None => Err(DialFailure {
                    message: "代理支路未分配本地监听端口".to_string(),
                    leg_unhealthy: true,
                }),
            }
        } else {
            dial_direct_bound(host, port, leg_cfg.if_index, allow_loopback, &blocked_ports).await
        };

        match dial_res {
            Ok((stream, rtt_ms)) => {
                if let Ok(mut st) = scheduler.lock() {
                    st.record_success(&leg_id, rtt_ms);
                }
                return Ok((stream, lease, tx_counter, rx_counter));
            }
            Err(fail) => {
                if fail.leg_unhealthy {
                    let fail_ts = Utc::now().timestamp_millis().max(0) as u64;
                    if let Ok(mut st) = scheduler.lock() {
                        st.record_failure(&leg_id, fail_ts);
                    }
                }
                drop(lease);
                last_err = fail.message;
                if !fail.leg_unhealthy {
                    // Policy/DNS blocks apply uniformly to target, no need to retry other legs.
                    break;
                }
            }
        }
    }

    Err(if last_err.is_empty() {
        "没有可用的聚合链路".to_string()
    } else {
        last_err
    })
}

async fn bidirectional_copy_with_accounting(
    mut client: TcpStream,
    mut upstream: TcpStream,
    mut lease: MuxFlowLease,
    tx_counter: Arc<AtomicU64>,
    rx_counter: Arc<AtomicU64>,
    initial_bytes: u64,
    mut shutdown: watch::Receiver<bool>,
) {
    let (mut cr, mut cw) = client.split();
    let (mut ur, mut uw) = upstream.split();
    let mut cbuf = vec![0u8; RELAY_BUF_SIZE];
    let mut ubuf = vec![0u8; RELAY_BUF_SIZE];
    let mut total_bytes: u64 = initial_bytes;
    if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
        lease.promote_heavy();
    }
    let mut client_eof = false;
    let mut upstream_eof = false;

    loop {
        if client_eof && upstream_eof {
            break;
        }
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            res = cr.read(&mut cbuf), if !client_eof => {
                match res {
                    Ok(0) => {
                        client_eof = true;
                        let _ = uw.shutdown().await;
                    }
                    Ok(n) => {
                        if uw.write_all(&cbuf[..n]).await.is_err() {
                            break;
                        }
                        tx_counter.fetch_add(n as u64, Ordering::Relaxed);
                        total_bytes = total_bytes.saturating_add(n as u64);
                        if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                            lease.promote_heavy();
                        }
                    }
                    Err(_) => break,
                }
            }
            res = ur.read(&mut ubuf), if !upstream_eof => {
                match res {
                    Ok(0) => {
                        upstream_eof = true;
                        let _ = cw.shutdown().await;
                    }
                    Ok(n) => {
                        if cw.write_all(&ubuf[..n]).await.is_err() {
                            break;
                        }
                        rx_counter.fetch_add(n as u64, Ordering::Relaxed);
                        total_bytes = total_bytes.saturating_add(n as u64);
                        if total_bytes >= HEAVY_FLOW_THRESHOLD_BYTES {
                            lease.promote_heavy();
                        }
                    }
                    Err(_) => break,
                }
            }
        }
    }
    drop(lease);
}

async fn handle_socks5_client(
    mut client: TcpStream,
    scheduler: Arc<Mutex<MuxSchedulerState>>,
    shutdown: watch::Receiver<bool>,
) -> Result<(), String> {
    let parsed = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let mut hdr = [0u8; 2];
        client.read_exact(&mut hdr).await.map_err(|e| e.to_string())?;
        if hdr[0] != 0x05 {
            return Err("非 SOCKS5 协议版本".to_string());
        }
        let nmethods = hdr[1] as usize;
        let mut methods = vec![0u8; nmethods];
        client.read_exact(&mut methods).await.map_err(|e| e.to_string())?;
        if !methods.contains(&0x00) {
            let _ = client.write_all(&[0x05, 0xFF]).await;
            return Err("不支持的 SOCKS5 认证方式".to_string());
        }
        client.write_all(&[0x05, 0x00]).await.map_err(|e| e.to_string())?;

        let mut req_hdr = [0u8; 4];
        client.read_exact(&mut req_hdr).await.map_err(|e| e.to_string())?;
        let cmd = req_hdr[1];
        if req_hdr[0] != 0x05 || (cmd != 0x01 && cmd != 0x03) {
            let _ = client
                .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return Err("仅支持 SOCKS5 CONNECT 或 UDP ASSOCIATE".to_string());
        }
        let host = match req_hdr[3] {
            0x01 => {
                let mut ip = [0u8; 4];
                client.read_exact(&mut ip).await.map_err(|e| e.to_string())?;
                Ipv4Addr::from(ip).to_string()
            }
            0x03 => {
                let mut len = [0u8; 1];
                client.read_exact(&mut len).await.map_err(|e| e.to_string())?;
                let mut domain = vec![0u8; len[0] as usize];
                client.read_exact(&mut domain).await.map_err(|e| e.to_string())?;
                String::from_utf8(domain).map_err(|_| "无效域名编码".to_string())?
            }
            0x04 => {
                let mut ip = [0u8; 16];
                client.read_exact(&mut ip).await.map_err(|e| e.to_string())?;
                Ipv6Addr::from(ip).to_string()
            }
            _ => {
                let _ = client
                    .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await;
                return Err("不支持的 SOCKS5 地址类型".to_string());
            }
        };
        let mut port_buf = [0u8; 2];
        client.read_exact(&mut port_buf).await.map_err(|e| e.to_string())?;
        let port = u16::from_be_bytes(port_buf);
        Ok((cmd, host, port))
    })
    .await
    .map_err(|_| "SOCKS5 握手超时".to_string())??;

    let (cmd, host, port) = parsed;
    if cmd == 0x03 {
        return handle_socks5_udp_associate(client, scheduler, shutdown).await;
    }
    let (allow_loopback, blocked_ports) = {
        let st = scheduler.lock().map_err(|_| "调度器锁异常".to_string())?;
        (st.allow_loopback_targets_for_test, st.blocked_ports.clone())
    };
    if is_blocked_target_host(&host, port, allow_loopback, &blocked_ports) {
        let _ = client
            .write_all(&[0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return Err(format!("拦截非法目标 {}:{}", host, port));
    }

    match try_connect_with_failover(&scheduler, &host, port).await {
        Ok((upstream, lease, tx_counter, rx_counter)) => {
            client
                .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .map_err(|e| e.to_string())?;
            bidirectional_copy_with_accounting(client, upstream, lease, tx_counter, rx_counter, 0, shutdown).await;
            Ok(())
        }
        Err(err) => {
            let _ = client
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            Err(err)
        }
    }
}

fn parse_host_port(raw: &str, default_port: u16) -> Option<(String, u16)> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = rest[..end].to_string();
        let tail = &rest[end + 1..];
        let port = if tail.is_empty() {
            default_port
        } else if let Some(pstr) = tail.strip_prefix(':') {
            pstr.parse::<u16>().ok()?
        } else {
            return None;
        };
        return Some((host, port));
    }
    if trimmed.parse::<Ipv6Addr>().is_ok() {
        return Some((trimmed.to_string(), default_port));
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        if !h.contains(':') {
            if let Ok(port) = p.parse::<u16>() {
                return Some((h.to_string(), port));
            }
        }
    }
    if trimmed.is_empty() {
        None
    } else {
        Some((trimmed.to_string(), default_port))
    }
}

async fn handle_http_client(
    mut client: TcpStream,
    scheduler: Arc<Mutex<MuxSchedulerState>>,
    shutdown: watch::Receiver<bool>,
) -> Result<(), String> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    let header_end = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        loop {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                return Ok(pos + 4);
            }
            let remaining = MAX_HTTP_HEADER_BYTES.saturating_sub(buf.len());
            if remaining == 0 {
                return Err("HTTP 请求头超过 32 KiB 限制".to_string());
            }
            let read_len = remaining.min(tmp.len());
            let n = client
                .read(&mut tmp[..read_len])
                .await
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("HTTP 客户端提前断开".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
    })
    .await
    .map_err(|_| "HTTP 请求头读取超时".to_string())??;

    let head_bytes = &buf[..header_end];
    let extra_body = buf[header_end..].to_vec();
    let head_text = String::from_utf8_lossy(head_bytes);
    let mut lines = head_text.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 3 {
        let _ = client
            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
            .await;
        return Err("无效 HTTP 请求行".to_string());
    }
    let method = parts[0];
    let target = parts[1];
    let version = parts[2];

    let (allow_loopback, blocked_ports) = {
        let st = scheduler.lock().map_err(|_| "调度器锁异常".to_string())?;
        (st.allow_loopback_targets_for_test, st.blocked_ports.clone())
    };

    if method.eq_ignore_ascii_case("CONNECT") {
        let Some((host, port)) = parse_host_port(target, 443) else {
            let _ = client
                .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                .await;
            return Err("无效 CONNECT 目标".to_string());
        };
        if is_blocked_target_host(&host, port, allow_loopback, &blocked_ports) {
            let _ = client
                .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                .await;
            return Err(format!("拦截非法目标 {}:{}", host, port));
        }
        match try_connect_with_failover(&scheduler, &host, port).await {
            Ok((mut upstream, lease, tx_counter, rx_counter)) => {
                client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await
                    .map_err(|e| e.to_string())?;
                let mut initial_bytes = 0u64;
                if !extra_body.is_empty() {
                    upstream
                        .write_all(&extra_body)
                        .await
                        .map_err(|e| e.to_string())?;
                    initial_bytes = extra_body.len() as u64;
                    tx_counter.fetch_add(initial_bytes, Ordering::Relaxed);
                }
                bidirectional_copy_with_accounting(
                    client,
                    upstream,
                    lease,
                    tx_counter,
                    rx_counter,
                    initial_bytes,
                    shutdown,
                )
                .await;
                Ok(())
            }
            Err(err) => {
                let _ = client
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                    .await;
                Err(err)
            }
        }
    } else if let Ok(parsed_url) = url::Url::parse(target) {
        if parsed_url.scheme() != "http" {
            let _ = client
                .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                .await;
            return Err("仅支持 HTTP 明文转发或 CONNECT 隧道".to_string());
        }
        let Some(host) = parsed_url.host_str().map(|s| s.to_string()) else {
            let _ = client
                .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                .await;
            return Err("缺少 HTTP 目标主机".to_string());
        };
        let port = parsed_url.port().unwrap_or(80);
        if is_blocked_target_host(&host, port, allow_loopback, &blocked_ports) {
            let _ = client
                .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                .await;
            return Err(format!("拦截非法目标 {}:{}", host, port));
        }
        let mut path_q = parsed_url.path().to_string();
        if path_q.is_empty() {
            path_q.push('/');
        }
        if let Some(q) = parsed_url.query() {
            path_q.push('?');
            path_q.push_str(q);
        }
        let mut rebuilt = format!("{} {} {}\r\n", method, path_q, version);
        for line in lines {
            if line.is_empty() {
                continue;
            }
            if line
                .split(':')
                .next()
                .is_some_and(|k| k.trim().eq_ignore_ascii_case("proxy-connection"))
            {
                continue;
            }
            rebuilt.push_str(line);
            rebuilt.push_str("\r\n");
        }
        rebuilt.push_str("\r\n");

        match try_connect_with_failover(&scheduler, &host, port).await {
            Ok((mut upstream, lease, tx_counter, rx_counter)) => {
                upstream
                    .write_all(rebuilt.as_bytes())
                    .await
                    .map_err(|e| e.to_string())?;
                let mut initial_bytes = rebuilt.len() as u64;
                tx_counter.fetch_add(initial_bytes, Ordering::Relaxed);
                if !extra_body.is_empty() {
                    upstream
                        .write_all(&extra_body)
                        .await
                        .map_err(|e| e.to_string())?;
                    let extra_len = extra_body.len() as u64;
                    tx_counter.fetch_add(extra_len, Ordering::Relaxed);
                    initial_bytes = initial_bytes.saturating_add(extra_len);
                }
                bidirectional_copy_with_accounting(
                    client,
                    upstream,
                    lease,
                    tx_counter,
                    rx_counter,
                    initial_bytes,
                    shutdown,
                )
                .await;
                Ok(())
            }
            Err(err) => {
                let _ = client
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                    .await;
                Err(err)
            }
        }
    } else {
        let _ = client
            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
            .await;
        Err("不支持的 HTTP 代理请求目标".to_string())
    }
}

async fn handle_client_conn(
    client: TcpStream,
    scheduler: Arc<Mutex<MuxSchedulerState>>,
    shutdown: watch::Receiver<bool>,
) {
    let _ = client.set_nodelay(true);
    let mut first = [0u8; 1];
    let peeked = tokio::time::timeout(HANDSHAKE_TIMEOUT, client.peek(&mut first)).await;
    if !matches!(peeked, Ok(Ok(1))) {
        return;
    }
    if first[0] == 0x05 {
        let _ = handle_socks5_client(client, scheduler, shutdown).await;
    } else {
        let _ = handle_http_client(client, scheduler, shutdown).await;
    }
}

pub(crate) struct EphemeralMuxServer {
    pub listen_addr: SocketAddr,
    shutdown_tx: Option<watch::Sender<bool>>,
    accept_handle: Option<JoinHandle<()>>,
}

impl EphemeralMuxServer {
    pub(crate) async fn bind(
        port: u16,
        scheduler: Arc<Mutex<MuxSchedulerState>>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .await
            .map_err(|e| format!("绑定链路聚合监听端口 127.0.0.1:{} 失败: {}", port, e))?;
        let listen_addr = listener
            .local_addr()
            .map_err(|e| format!("读取监听地址失败: {}", e))?;
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let child_shutdown = shutdown_rx.clone();
        let conn_sem = Arc::new(tokio::sync::Semaphore::new(256));
        let sched_clone = Arc::clone(&scheduler);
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
                                let sc = Arc::clone(&sched_clone);
                                let sd = child_shutdown.clone();
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    handle_client_conn(stream, sc, sd).await;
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
        Ok(Self {
            listen_addr,
            shutdown_tx: Some(shutdown_tx),
            accept_handle: Some(accept_handle),
        })
    }

    pub(crate) fn into_parts(mut self) -> (SocketAddr, Option<watch::Sender<bool>>, Option<JoinHandle<()>>) {
        (self.listen_addr, self.shutdown_tx.take(), self.accept_handle.take())
    }

    pub(crate) fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(h) = self.accept_handle.take() {
            h.abort();
        }
    }
}

impl Drop for EphemeralMuxServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(h) = self.accept_handle.take() {
            h.abort();
        }
    }
}

struct MuxRuntimeInner {
    running: bool,
    active_listen_port: Option<u16>,
    shutdown_tx: Option<watch::Sender<bool>>,
    accept_handle: Option<JoinHandle<()>>,
    scheduler: Arc<Mutex<MuxSchedulerState>>,
    leg_ports: HashMap<String, u16>,
    last_error: Option<String>,
}

pub struct MultipathMuxManager {
    reconcile_lock: tokio::sync::Mutex<()>,
    stop_gen: std::sync::atomic::AtomicU64,
    inner: Mutex<MuxRuntimeInner>,
}

impl Default for MultipathMuxManager {
    fn default() -> Self {
        let default_cfg = LinkAggregationConfig::default();
        Self {
            reconcile_lock: tokio::sync::Mutex::new(()),
            stop_gen: std::sync::atomic::AtomicU64::new(0),
            inner: Mutex::new(MuxRuntimeInner {
                running: false,
                active_listen_port: None,
                shutdown_tx: None,
                accept_handle: None,
                scheduler: Arc::new(Mutex::new(MuxSchedulerState::new(
                    &default_cfg,
                    &HashMap::new(),
                    HashSet::new(),
                    false,
                ))),
                leg_ports: HashMap::new(),
                last_error: None,
            }),
        }
    }
}

impl Drop for MultipathMuxManager {
    fn drop(&mut self) {
        self.stop();
    }
}

impl MultipathMuxManager {
    pub async fn reconcile(
        &self,
        cfg: &LinkAggregationConfig,
        leg_ports: HashMap<String, u16>,
        blocked_ports: HashSet<u16>,
    ) -> Result<(), String> {
        let _guard = self.reconcile_lock.lock().await;
        let mut norm = cfg.clone();
        norm.normalize();
        let has_routable = norm.legs.iter().any(|l| {
            l.enabled && (l.mode == "direct" || leg_ports.contains_key(&l.id))
        });
        if !norm.enabled || !has_routable {
            self.stop();
            if let Ok(mut inner) = self.inner.lock() {
                inner.leg_ports = leg_ports.clone();
                if let Ok(mut st) = inner.scheduler.lock() {
                    st.update_config(&norm, &leg_ports, blocked_ports);
                }
                inner.last_error = if norm.enabled && !has_routable {
                    Some("当前没有可用的启用链路，聚合引擎保持待机".to_string())
                } else {
                    None
                };
            }
            return Ok(());
        }

        let mut all_blocked = blocked_ports;
        all_blocked.insert(norm.listen_port);

        let same_port_running = self
            .inner
            .lock()
            .ok()
            .map(|inner| inner.running && inner.active_listen_port == Some(norm.listen_port))
            .unwrap_or(false);

        if same_port_running {
            if let Ok(mut inner) = self.inner.lock() {
                inner.leg_ports = leg_ports.clone();
                if let Ok(mut st) = inner.scheduler.lock() {
                    st.update_config(&norm, &leg_ports, all_blocked);
                }
                inner.last_error = None;
            }
            return Ok(());
        }

        // Bind new listener BEFORE tearing down the previous active listener so bind errors keep existing traffic alive.
        let sched = self
            .inner
            .lock()
            .map_err(|_| "链路聚合状态锁异常".to_string())
            .map(|inner| Arc::clone(&inner.scheduler))?;

        let expected_gen = self.stop_gen.load(std::sync::atomic::Ordering::SeqCst);
        let server = match EphemeralMuxServer::bind(norm.listen_port, Arc::clone(&sched)).await {
            Ok(s) => s,
            Err(err) => {
                if let Ok(mut inner) = self.inner.lock() {
                    inner.last_error = Some(err.clone());
                }
                return Err(err);
            }
        };

        if let Ok(mut inner) = self.inner.lock() {
            if self.stop_gen.load(std::sync::atomic::Ordering::SeqCst) != expected_gen {
                server.stop();
                return Ok(());
            }
            if let Some(old_tx) = inner.shutdown_tx.take() {
                let _ = old_tx.send(true);
            }
            if let Some(old_h) = inner.accept_handle.take() {
                old_h.abort();
            }
            inner.leg_ports = leg_ports.clone();
            if let Ok(mut st) = sched.lock() {
                st.update_config(&norm, &leg_ports, all_blocked);
            }
            let (listen_addr, shutdown_tx, accept_handle) = server.into_parts();
            inner.running = true;
            inner.active_listen_port = Some(listen_addr.port());
            inner.shutdown_tx = shutdown_tx;
            inner.accept_handle = accept_handle;
            inner.last_error = None;
        } else {
            server.stop();
        }
        Ok(())
    }

    pub fn stop(&self) {
        self.stop_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(tx) = inner.shutdown_tx.take() {
                let _ = tx.send(true);
            }
            if let Some(h) = inner.accept_handle.take() {
                h.abort();
            }
            inner.running = false;
            inner.active_listen_port = None;
        }
    }

    pub fn snapshot(&self, base: &Path) -> LinkAggregationSnapshot {
        let cfg = load_link_aggregation_config(base);
        let samples = collect_physical_nic_counters();
        let now_ms = Utc::now().timestamp_millis();

        let available_nics: Vec<LiveNicTelemetry> = samples
            .iter()
            .filter(|s| s.is_physical && s.connected)
            .map(|s| LiveNicTelemetry {
                if_index: s.if_index,
                alias: s.alias.clone(),
                is_physical: s.is_physical,
                connected: s.connected,
                up_bps: 0,
                down_bps: 0,
                rx_bytes: s.rx_bytes,
                tx_bytes: s.tx_bytes,
                history: Vec::new(),
                minute_history: Vec::new(),
            })
            .collect();

        let nic_by_alias: HashMap<String, &crate::net_monitor::PhysicalNicSample> = samples
            .iter()
            .map(|s| (s.alias.to_ascii_lowercase(), s))
            .collect();
        let nic_by_idx: HashMap<u32, &crate::net_monitor::PhysicalNicSample> =
            samples.iter().map(|s| (s.if_index, s)).collect();

        let (running, active_listen_port, last_error, sched, leg_ports) = match self.inner.lock() {
            Ok(inner) => (
                inner.running,
                inner.active_listen_port,
                inner.last_error.clone(),
                Arc::clone(&inner.scheduler),
                inner.leg_ports.clone(),
            ),
            Err(_) => {
                return LinkAggregationSnapshot {
                    config: cfg,
                    running: false,
                    active_listen_port: None,
                    outbound_proxy_name: MUX_OUTBOUND_NAME.to_string(),
                    total_active_flows: 0,
                    total_heavy_flows: 0,
                    legs: Vec::new(),
                    available_nics,
                    last_error: Some("链路聚合状态锁异常".to_string()),
                }
            }
        };

        let mut total_active_flows = 0u32;
        let mut total_heavy_flows = 0u32;
        let mut runtime_legs = Vec::with_capacity(cfg.legs.len());

        if let Ok(mut st) = sched.lock() {
            for leg_cfg in &cfg.legs {
                let sample_opt = if leg_cfg.if_index > 0 {
                    nic_by_idx.get(&leg_cfg.if_index).copied()
                } else {
                    None
                }
                .or_else(|| nic_by_alias.get(&leg_cfg.nic_alias.to_ascii_lowercase()).copied());

                let (active_flows, heavy_flows, ewma_rtt_ms, consecutive_failures, quarantined_until_ms, assigned_streams, total_tx, total_rx, up_bps, down_bps) =
                    if let Some(ls) = st.legs.iter_mut().find(|l| l.config.id == leg_cfg.id) {
                        let tx = ls.tx_bytes.load(Ordering::Relaxed);
                        let rx = ls.rx_bytes.load(Ordering::Relaxed);
                        if ls.last_rate_ts_ms > 0 && now_ms > ls.last_rate_ts_ms {
                            let dt_ms = (now_ms - ls.last_rate_ts_ms).max(100) as u64;
                            ls.up_bps = tx.saturating_sub(ls.last_rate_tx).saturating_mul(1000) / dt_ms;
                            ls.down_bps = rx.saturating_sub(ls.last_rate_rx).saturating_mul(1000) / dt_ms;
                        }
                        ls.last_rate_ts_ms = now_ms;
                        ls.last_rate_tx = tx;
                        ls.last_rate_rx = rx;
                        (
                            ls.active_flows,
                            ls.heavy_flows,
                            ls.ewma_rtt_ms,
                            ls.consecutive_failures,
                            ls.quarantined_until_ms,
                            ls.assigned_streams,
                            tx,
                            rx,
                            ls.up_bps,
                            ls.down_bps,
                        )
                    } else {
                        (0, 0, None, 0, 0, 0, 0, 0, 0, 0)
                    };

                total_active_flows = total_active_flows.saturating_add(active_flows);
                total_heavy_flows = total_heavy_flows.saturating_add(heavy_flows);
                let connected = if leg_cfg.mode == "proxy" {
                    leg_ports.contains_key(&leg_cfg.id)
                } else {
                    sample_opt.map(|s| s.connected).unwrap_or(false)
                };

                runtime_legs.push(LinkAggregationLegRuntime {
                    id: leg_cfg.id.clone(),
                    label: leg_cfg.label.clone(),
                    nic_alias: leg_cfg.nic_alias.clone(),
                    if_index: leg_cfg.if_index,
                    mode: leg_cfg.mode.clone(),
                    proxy_name: leg_cfg.proxy_name.clone(),
                    weight: leg_cfg.weight,
                    enabled: leg_cfg.enabled,
                    connected,
                    ipv4: None,
                    ipv6: None,
                    up_bps,
                    down_bps,
                    total_tx_bytes: total_tx,
                    total_rx_bytes: total_rx,
                    active_flows,
                    heavy_flows,
                    ewma_rtt_ms,
                    consecutive_failures,
                    quarantined_until_ms,
                    assigned_streams,
                    effective_upstream_port: leg_ports.get(&leg_cfg.id).copied(),
                });
            }
        }

        LinkAggregationSnapshot {
            config: cfg,
            running,
            active_listen_port,
            outbound_proxy_name: MUX_OUTBOUND_NAME.to_string(),
            total_active_flows,
            total_heavy_flows,
            legs: runtime_legs,
            available_nics,
            last_error,
        }
    }

    pub async fn run_selftest(
        &self,
        cfg: &LinkAggregationConfig,
    ) -> Result<LinkAggregationSelftestResult, String> {
        run_isolated_loopback_selftest(cfg, 8).await
    }
}

async fn spawn_echo_target() -> Result<(SocketAddr, JoinHandle<()>), String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|e| format!("启动回环测试目标失败: {}", e))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if s.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    Ok((addr, handle))
}

async fn spawn_mock_socks5_leg(
    counter: Arc<AtomicU64>,
    hold_ms: u64,
) -> Result<(u16, JoinHandle<()>), String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|e| format!("启动测试 SOCKS5 支路失败: {}", e))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut c, _)) = listener.accept().await else {
                break;
            };
            let cnt = Arc::clone(&counter);
            tokio::spawn(async move {
                let mut hdr = [0u8; 2];
                if c.read_exact(&mut hdr).await.is_err() {
                    return;
                }
                let mut methods = vec![0u8; hdr[1] as usize];
                if c.read_exact(&mut methods).await.is_err() {
                    return;
                }
                if c.write_all(&[0x05, 0x00]).await.is_err() {
                    return;
                }
                let mut req = [0u8; 4];
                if c.read_exact(&mut req).await.is_err() {
                    return;
                }
                let host = match req[3] {
                    0x01 => {
                        let mut ip = [0u8; 4];
                        if c.read_exact(&mut ip).await.is_err() {
                            return;
                        }
                        Ipv4Addr::from(ip).to_string()
                    }
                    0x03 => {
                        let mut l = [0u8; 1];
                        if c.read_exact(&mut l).await.is_err() {
                            return;
                        }
                        let mut d = vec![0u8; l[0] as usize];
                        if c.read_exact(&mut d).await.is_err() {
                            return;
                        }
                        String::from_utf8_lossy(&d).to_string()
                    }
                    0x04 => {
                        let mut ip = [0u8; 16];
                        if c.read_exact(&mut ip).await.is_err() {
                            return;
                        }
                        Ipv6Addr::from(ip).to_string()
                    }
                    _ => return,
                };
                let mut pbuf = [0u8; 2];
                if c.read_exact(&mut pbuf).await.is_err() {
                    return;
                }
                let port = u16::from_be_bytes(pbuf);
                let Ok(mut up) = TcpStream::connect((host.as_str(), port)).await else {
                    let _ = c
                        .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                        .await;
                    return;
                };
                cnt.fetch_add(1, Ordering::SeqCst);
                if c.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_err()
                {
                    return;
                }
                if hold_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(hold_ms)).await;
                }
                let _ = tokio::io::copy_bidirectional(&mut c, &mut up).await;
            });
        }
    });
    Ok((port, handle))
}

async fn socks5_roundtrip(mux_addr: SocketAddr, target: SocketAddr, payload: &[u8]) -> Result<Vec<u8>, String> {
    let mut s = TcpStream::connect(mux_addr).await.map_err(|e| e.to_string())?;
    s.write_all(&[0x05, 0x01, 0x00]).await.map_err(|e| e.to_string())?;
    let mut resp = [0u8; 2];
    s.read_exact(&mut resp).await.map_err(|e| e.to_string())?;
    if resp != [0x05, 0x00] {
        return Err("SOCKS5 协商失败".to_string());
    }
    let IpAddr::V4(v4) = target.ip() else {
        return Err("测试仅使用 IPv4 回环".to_string());
    };
    let mut req = vec![0x05, 0x01, 0x00, 0x01];
    req.extend_from_slice(&v4.octets());
    req.extend_from_slice(&target.port().to_be_bytes());
    s.write_all(&req).await.map_err(|e| e.to_string())?;
    let mut rep = [0u8; 10];
    s.read_exact(&mut rep).await.map_err(|e| e.to_string())?;
    if rep[1] != 0x00 {
        return Err(format!("SOCKS5 CONNECT 失败 rep={}", rep[1]));
    }
    s.write_all(payload).await.map_err(|e| e.to_string())?;
    let mut out = vec![0u8; payload.len()];
    s.read_exact(&mut out).await.map_err(|e| e.to_string())?;
    Ok(out)
}

struct AbortHandlesGuard(Vec<JoinHandle<()>>);

impl Drop for AbortHandlesGuard {
    fn drop(&mut self) {
        for h in self.0.drain(..) {
            h.abort();
        }
    }
}

pub async fn run_isolated_loopback_selftest(
    cfg: &LinkAggregationConfig,
    total_streams: u32,
) -> Result<LinkAggregationSelftestResult, String> {
    let start = Instant::now();
    let mut guard = AbortHandlesGuard(Vec::new());
    let (target_addr, target_handle) = spawn_echo_target().await?;
    guard.0.push(target_handle);

    let mut norm = cfg.clone();
    norm.normalize();
    let enabled_legs: Vec<LinkAggregationLeg> =
        norm.legs.iter().filter(|l| l.enabled).cloned().collect();
    let (test_legs, simulated) = if enabled_legs.len() >= 2 {
        (enabled_legs, false)
    } else {
        (
            vec![
                LinkAggregationLeg {
                    id: "sim_a".to_string(),
                    label: "模拟支路 A".to_string(),
                    nic_alias: String::new(),
                    if_index: 0,
                    mode: "proxy".to_string(),
                    proxy_name: "SIM-A".to_string(),
                    weight: 10,
                    enabled: true,
                },
                LinkAggregationLeg {
                    id: "sim_b".to_string(),
                    label: "模拟支路 B".to_string(),
                    nic_alias: String::new(),
                    if_index: 0,
                    mode: "proxy".to_string(),
                    proxy_name: "SIM-B".to_string(),
                    weight: 10,
                    enabled: true,
                },
            ],
            true,
        )
    };

    let mut leg_ports = HashMap::new();
    let mut leg_counters = Vec::new();
    let mut proxy_legs = Vec::with_capacity(test_legs.len());
    for l in &test_legs {
        let cnt = Arc::new(AtomicU64::new(0));
        let (p, h) = spawn_mock_socks5_leg(Arc::clone(&cnt), 25).await?;
        guard.0.push(h);
        leg_ports.insert(l.id.clone(), p);
        leg_counters.push((l.id.clone(), cnt));
        let mut cloned = l.clone();
        cloned.mode = "proxy".to_string();
        proxy_legs.push(cloned);
    }

    let test_cfg = LinkAggregationConfig {
        enabled: true,
        listen_port: 0,
        scheduler: norm.scheduler.clone(),
        failover_retries: norm.failover_retries,
        quarantine_secs: norm.quarantine_secs,
        legs: proxy_legs,
    };
    let sched = Arc::new(Mutex::new(MuxSchedulerState::new(
        &test_cfg,
        &leg_ports,
        HashSet::new(),
        true,
    )));
    let mux = EphemeralMuxServer::bind(0, sched).await?;
    let mux_addr = mux.listen_addr;

    let mut tasks = Vec::new();
    for i in 0..total_streams {
        let msg = format!("sparklex-mux-stream-{}", i).into_bytes();
        tasks.push(tokio::spawn(async move {
            let echoed = socks5_roundtrip(mux_addr, target_addr, &msg).await?;
            if echoed != msg {
                return Err("回环数据校验不一致".to_string());
            }
            Ok::<(), String>(())
        }));
    }

    let mut succeeded = 0u32;
    for t in tasks {
        if matches!(t.await, Ok(Ok(()))) {
            succeeded += 1;
        }
    }

    mux.stop();
    drop(guard);

    let mut per_leg_streams = HashMap::new();
    let mut summary_parts = Vec::new();
    for (id, cnt) in leg_counters {
        let v = cnt.load(Ordering::SeqCst) as u32;
        per_leg_streams.insert(id.clone(), v);
        summary_parts.push(format!("{}: {}", id, v));
    }
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let detail = if simulated {
        format!(
            "已使用双路模拟支路完成 {} 线程隔离回环自检（成功 {}/{}，分发：{}）",
            total_streams,
            succeeded,
            total_streams,
            summary_parts.join("，")
        )
    } else {
        format!(
            "已按当前启用线路权重完成 {} 线程隔离回环自检（成功 {}/{}，分发：{}）",
            total_streams,
            succeeded,
            total_streams,
            summary_parts.join("，")
        )
    };

    Ok(LinkAggregationSelftestResult {
        total_streams,
        succeeded_streams: succeeded,
        elapsed_ms,
        per_leg_streams,
        detail,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_proxy_leg(id: &str, weight: u32) -> LinkAggregationLeg {
        LinkAggregationLeg {
            id: id.to_string(),
            label: id.to_string(),
            nic_alias: String::new(),
            if_index: 0,
            mode: "proxy".to_string(),
            proxy_name: id.to_string(),
            weight,
            enabled: true,
        }
    }

    #[tokio::test]
    async fn eight_streams_equal_weight_split_four_four() {
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 17901,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![mk_proxy_leg("a", 10), mk_proxy_leg("b", 10)],
        };
        let res = run_isolated_loopback_selftest(&cfg, 8).await.unwrap();
        assert_eq!(res.succeeded_streams, 8);
        assert_eq!(res.per_leg_streams.get("a").copied(), Some(4));
        assert_eq!(res.per_leg_streams.get("b").copied(), Some(4));
    }

    #[tokio::test]
    async fn eight_streams_three_to_one_weight_split_six_two() {
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 17901,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![mk_proxy_leg("a", 3), mk_proxy_leg("b", 1)],
        };
        let res = run_isolated_loopback_selftest(&cfg, 8).await.unwrap();
        assert_eq!(res.succeeded_streams, 8);
        assert_eq!(res.per_leg_streams.get("a").copied(), Some(6));
        assert_eq!(res.per_leg_streams.get("b").copied(), Some(2));
    }

    #[test]
    fn elephant_flow_anti_collision_routes_same_target_to_other_leg() {
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 17901,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![mk_proxy_leg("heavy_fast", 20), mk_proxy_leg("other", 1)],
        };
        let mut ports = HashMap::new();
        ports.insert("heavy_fast".to_string(), 19001);
        ports.insert("other".to_string(), 19002);
        let mut st = MuxSchedulerState::new(&cfg, &ports, HashSet::new(), true);
        let origin = "cdn.example.com:443";
        st.legs[0].active_flows = 1;
        st.promote_heavy("heavy_fast", origin);

        let picked = st.pick_candidate(origin, &HashSet::new(), 1000).unwrap();
        assert_eq!(picked.0, "other", "must avoid leg carrying elephant flow to same target");
    }

    #[tokio::test]
    async fn dead_leg_quarantines_after_three_failures_and_fails_over_pre_first_byte() {
        let (target_addr, target_handle) = spawn_echo_target().await.unwrap();
        let healthy_cnt = Arc::new(AtomicU64::new(0));
        let (healthy_port, healthy_handle) =
            spawn_mock_socks5_leg(Arc::clone(&healthy_cnt), 0).await.unwrap();

        // Bind then drop a listener to guarantee a closed dead port.
        let closed_port = {
            let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            l.local_addr().unwrap().port()
        };

        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 0,
            scheduler: "weighted_rr".to_string(),
            failover_retries: 2,
            quarantine_secs: 15,
            legs: vec![mk_proxy_leg("dead", 20), mk_proxy_leg("ok", 1)],
        };
        let mut ports = HashMap::new();
        ports.insert("dead".to_string(), closed_port);
        ports.insert("ok".to_string(), healthy_port);

        let sched = Arc::new(Mutex::new(MuxSchedulerState::new(
            &cfg,
            &ports,
            HashSet::new(),
            true,
        )));
        let mux = EphemeralMuxServer::bind(0, Arc::clone(&sched)).await.unwrap();

        for i in 0..4 {
            let payload = format!("failover-{}", i).into_bytes();
            let got = socks5_roundtrip(mux.listen_addr, target_addr, &payload)
                .await
                .expect("pre-first-byte failover must succeed");
            assert_eq!(got, payload);
        }
        assert_eq!(healthy_cnt.load(Ordering::SeqCst), 4);
        {
            let st = sched.lock().unwrap();
            assert!(st.legs[0].consecutive_failures >= QUARANTINE_FAILURE_THRESHOLD);
            assert!(st.legs[0].quarantined_until_ms > 0);
        }

        mux.stop();
        target_handle.abort();
        healthy_handle.abort();
    }

    #[test]
    fn loopback_ssrf_guard_blocks_loopback_when_test_flag_false() {
        let blocked = HashSet::from([17901u16, 17890u16]);
        assert!(is_blocked_target_host("127.0.0.1", 443, false, &blocked));
        assert!(is_blocked_target_host("::1", 443, false, &blocked));
        assert!(is_blocked_target_host("localhost", 80, false, &blocked));
        assert!(is_blocked_target_host("localhost.", 80, false, &blocked));
        assert!(is_blocked_target_host("sub.localhost.", 80, false, &blocked));
        assert!(is_blocked_target_host("0.0.0.0", 443, false, &blocked));
        assert!(is_blocked_target_host("1.1.1.1", 0, false, &blocked));
        assert!(!is_blocked_target_host("1.1.1.1", 443, false, &blocked));
        assert!(!is_blocked_target_host("127.0.0.1", 54321, true, &blocked));
        assert!(is_blocked_target_host("127.0.0.1", 17901, true, &blocked));
    }

    #[test]
    fn all_quarantined_legs_pick_earliest_expiring_recovery_probe() {
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 17901,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![mk_proxy_leg("late", 20), mk_proxy_leg("soon", 1)],
        };
        let mut ports = HashMap::new();
        ports.insert("late".to_string(), 19001);
        ports.insert("soon".to_string(), 19002);
        let mut st = MuxSchedulerState::new(&cfg, &ports, HashSet::new(), true);
        st.legs[0].quarantined_until_ms = 50_000;
        st.legs[1].quarantined_until_ms = 10_000;
        let picked = st.pick_candidate("example.com:443", &HashSet::new(), 1_000).unwrap();
        assert_eq!(picked.0, "soon");
    }

    #[tokio::test]
    async fn ssrf_block_on_direct_leg_does_not_poison_leg_health() {
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 0,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![LinkAggregationLeg {
                id: "direct_a".to_string(),
                label: "Direct".to_string(),
                nic_alias: String::new(),
                if_index: 0,
                mode: "direct".to_string(),
                proxy_name: String::new(),
                weight: 10,
                enabled: true,
            }],
        };
        let sched = Arc::new(Mutex::new(MuxSchedulerState::new(
            &cfg,
            &HashMap::new(),
            HashSet::new(),
            false,
        )));
        for _ in 0..4 {
            assert!(try_connect_with_failover(&sched, "127.0.0.1", 443).await.is_err());
        }
        let st = sched.lock().unwrap();
        assert_eq!(st.legs[0].consecutive_failures, 0);
        assert_eq!(st.legs[0].quarantined_until_ms, 0);
    }

    #[tokio::test]
    async fn direct_udp_associate_echoes_accounts_bytes_and_tears_down() {
        let echo_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let echo_addr = echo_sock.local_addr().unwrap();
        let echo_task = tokio::spawn(async move {
            let mut b = [0u8; 2048];
            if let Ok((n, peer)) = echo_sock.recv_from(&mut b).await {
                let _ = echo_sock.send_to(&b[..n], peer).await;
            }
        });
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 0,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![LinkAggregationLeg {
                id: "direct_u".to_string(),
                label: "Direct UDP".to_string(),
                nic_alias: String::new(),
                if_index: 0,
                mode: "direct".to_string(),
                proxy_name: String::new(),
                weight: 10,
                enabled: true,
            }],
        };
        let sched = Arc::new(Mutex::new(MuxSchedulerState::new(
            &cfg,
            &HashMap::new(),
            HashSet::new(),
            true,
        )));
        let mux = EphemeralMuxServer::bind(0, Arc::clone(&sched)).await.unwrap();
        let (ctrl, relay) = socks5_upstream_udp_associate(mux.listen_addr.port())
            .await
            .unwrap();
        let cli = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let wire = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv4(Ipv4Addr::LOCALHOST),
            echo_addr.port(),
            b"mux-direct-udp",
        )
        .unwrap();
        cli.send_to(&wire, relay).await.unwrap();
        let mut rbuf = [0u8; 2048];
        let (n, _) = tokio::time::timeout(Duration::from_secs(2), cli.recv_from(&mut rbuf))
            .await
            .unwrap()
            .unwrap();
        let parsed = parse_socks5_udp_datagram(&rbuf[..n]).unwrap();
        assert_eq!(parsed.payload, b"mux-direct-udp");
        {
            let st = sched.lock().unwrap();
            assert_eq!(st.legs[0].tx_bytes.load(Ordering::Relaxed), 14);
            assert_eq!(st.legs[0].rx_bytes.load(Ordering::Relaxed), 14);
            assert_eq!(st.legs[0].active_flows, 1);
            assert!(st.legs[0].ewma_rtt_ms.is_none(), "direct UDP bind must not skew TCP EWMA RTT");
        }
        drop(ctrl);
        tokio::time::sleep(Duration::from_millis(80)).await;
        {
            let st = sched.lock().unwrap();
            assert_eq!(st.legs[0].active_flows, 0);
        }
        mux.stop();
        echo_task.await.unwrap();
    }

    #[tokio::test]
    async fn proxy_udp_associate_fails_over_when_first_leg_dead() {
        let closed_port = {
            let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            l.local_addr().unwrap().port()
        };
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
            let mut b = [0u8; 2048];
            if let Ok((n, peer)) = up_udp.recv_from(&mut b).await {
                let _ = up_udp.send_to(&b[..n], peer).await;
            }
            let mut eof = [0u8; 1];
            let _ = sock.read(&mut eof).await;
        });

        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 0,
            scheduler: "weighted_rr".to_string(),
            failover_retries: 2,
            quarantine_secs: 15,
            legs: vec![mk_proxy_leg("dead", 20), mk_proxy_leg("ok", 1)],
        };
        let mut ports = HashMap::new();
        ports.insert("dead".to_string(), closed_port);
        ports.insert("ok".to_string(), up_port);

        let sched = Arc::new(Mutex::new(MuxSchedulerState::new(
            &cfg,
            &ports,
            HashSet::new(),
            true,
        )));
        let mux = EphemeralMuxServer::bind(0, Arc::clone(&sched)).await.unwrap();
        let (ctrl, relay) = socks5_upstream_udp_associate(mux.listen_addr.port())
            .await
            .unwrap();
        let cli = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let wire = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv4(Ipv4Addr::new(1, 1, 1, 1)),
            53,
            b"mux-proxy-udp",
        )
        .unwrap();
        cli.send_to(&wire, relay).await.unwrap();
        let mut rbuf = [0u8; 2048];
        let (n, _) = tokio::time::timeout(Duration::from_secs(2), cli.recv_from(&mut rbuf))
            .await
            .unwrap()
            .unwrap();
        let parsed = parse_socks5_udp_datagram(&rbuf[..n]).unwrap();
        assert_eq!(parsed.payload, b"mux-proxy-udp");
        {
            let st = sched.lock().unwrap();
            assert_eq!(st.legs[0].consecutive_failures, 1);
            assert_eq!(st.legs[1].tx_bytes.load(Ordering::Relaxed), 13);
            assert_eq!(st.legs[1].rx_bytes.load(Ordering::Relaxed), 13);
        }
        drop(ctrl);
        mux.stop();
        up_task.await.unwrap();
    }

    #[test]
    fn udp_assoc_heavy_flow_keeps_weighted_scheduling_without_global_collision() {
        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 17901,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![mk_proxy_leg("fast", 100), mk_proxy_leg("slow", 1)],
        };
        let mut ports = HashMap::new();
        ports.insert("fast".to_string(), 19001);
        ports.insert("slow".to_string(), 19002);
        let mut st = MuxSchedulerState::new(&cfg, &ports, HashSet::new(), true);
        st.legs[0].assigned_streams = 2;
        st.legs[1].assigned_streams = 2;
        st.promote_heavy("fast", "udp:assoc");
        assert!(
            st.legs[0].heavy_flows_by_target.is_empty(),
            "udp:assoc must not populate heavy_flows_by_target"
        );
        // Weighted load score keeps heavy high-weight leg favored over loaded low-weight leg.
        st.legs[1].active_flows = 1;
        let picked = st.pick_candidate("udp:assoc", &HashSet::new(), 1000).unwrap();
        assert_eq!(picked.0, "fast");
        st.release_lease("fast", "udp:assoc", true);
        assert_eq!(st.legs[0].heavy_flows, 0);
    }

    #[tokio::test]
    async fn mux_stop_terminates_idle_udp_session_and_ipv6_proxy_relay_works() {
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
            if let Ok((n, peer)) = up_udp.recv_from(&mut ub).await {
                let _ = up_udp.send_to(&ub[..n], peer).await;
            }
            let mut eof = [0u8; 1];
            let _ = sock.read(&mut eof).await;
        });

        let cfg = LinkAggregationConfig {
            enabled: true,
            listen_port: 0,
            scheduler: "weighted_rr".to_string(),
            failover_retries: 1,
            quarantine_secs: 10,
            legs: vec![mk_proxy_leg("v6", 10)],
        };
        let mut ports = HashMap::new();
        ports.insert("v6".to_string(), up_port);
        let sched = Arc::new(Mutex::new(MuxSchedulerState::new(
            &cfg,
            &ports,
            HashSet::from([17897u16]),
            false,
        )));
        let mux = EphemeralMuxServer::bind(0, Arc::clone(&sched)).await.unwrap();
        let (ctrl, relay) = socks5_upstream_udp_associate(mux.listen_addr.port())
            .await
            .unwrap();
        let cli = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();

        // Proxy UDP blocks loopback blocked_port when allow_loopback=false
        let blocked_wire = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv4(Ipv4Addr::LOCALHOST),
            17897,
            b"no",
        )
        .unwrap();
        cli.send_to(&blocked_wire, relay).await.unwrap();
        let mut rbuf = [0u8; 2048];
        assert!(
            tokio::time::timeout(Duration::from_millis(80), cli.recv_from(&mut rbuf))
                .await
                .is_err()
        );

        // Allowed public IPv6 target echoes via IPv6 upstream [::1]:port
        let ok_wire = encode_socks5_udp_datagram(
            &Socks5UdpAddr::Ipv6("2001:db8::7".parse().unwrap()),
            53,
            b"mux-v6",
        )
        .unwrap();
        cli.send_to(&ok_wire, relay).await.unwrap();
        let (n, _) = tokio::time::timeout(Duration::from_secs(2), cli.recv_from(&mut rbuf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(parse_socks5_udp_datagram(&rbuf[..n]).unwrap().payload, b"mux-v6");
        assert_eq!(sched.lock().unwrap().legs[0].active_flows, 1);

        // mux.stop() must release active_flows promptly even while TCP ctrl stays open!
        mux.stop();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(sched.lock().unwrap().legs[0].active_flows, 0);
        drop(ctrl);
        up_task.await.unwrap();
    }
}
