use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::Client;
use serde_yaml::{Mapping, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::egress_probe::probe_exit_ip_rich_for_url;
use crate::mihomo::{select_proxy_node, test_group_delay, test_proxy_delay, MihomoManager};
use crate::models::{AppSettings, ChainedProxyRule, ExitIpInfo};
use crate::yaml_engine::build_runtime_yaml;

pub const PROBE_GROUP_NAME: &str = "__SX_PROBE_SELECT__";
pub const PROBE_LISTENER_NAME: &str = "__SX_NODE_PROBE__";

const IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const REAPER_INTERVAL: Duration = Duration::from_secs(10);
const STARTUP_WAIT: Duration = Duration::from_secs(8);
const IPPURE_CACHE_TTL: Duration = Duration::from_secs(600);
const AUTO_GROUP_WARM_TTL: Duration = Duration::from_secs(120);
const MAX_DIALER_WALK_DEPTH: usize = 8;
const MAX_PROBE_LOG_LINES: usize = 16;
const MAX_PROBE_LINE_BYTES: usize = 4096;

#[derive(Debug, Clone, Default)]
pub struct ProbeGroupMeta {
    pub group_type: String,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ProbeTopology {
    /// node_name -> dialer-proxy target (node or group)
    pub dialer_map: HashMap<String, String>,
    /// group_name -> group metadata (lowercased type + member list)
    pub groups: HashMap<String, ProbeGroupMeta>,
    /// concrete proxy node names
    pub concrete_nodes: HashSet<String>,
    /// true when YAML defines at least one non-empty proxy-providers mapping entry
    pub has_providers: bool,
}

#[derive(Debug, Default)]
struct WorkerSelectionState {
    generation: u64,
    applied_selections: HashMap<String, String>,
    warmed_auto_groups: HashMap<String, Instant>,
}

fn is_builtin_proxy_name(name: &str) -> bool {
    matches!(
        name,
        "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE" | "GLOBAL"
    )
}

fn extract_probe_topology_from_doc(doc: &Value) -> ProbeTopology {
    let mut topo = ProbeTopology::default();
    let Some(root) = doc.as_mapping() else {
        return topo;
    };
    topo.has_providers = root
        .get(&s("proxy-providers"))
        .and_then(|v| v.as_mapping())
        .map(|m| {
            m.keys()
                .filter_map(|k| k.as_str())
                .any(|k| !k.trim().is_empty())
        })
        .unwrap_or(false);
    if let Some(proxies_seq) = root.get(&s("proxies")).and_then(|v| v.as_sequence()) {
        for p in proxies_seq {
            let Some(m) = p.as_mapping() else { continue };
            let Some(name) = m
                .get(&s("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|n| !n.is_empty() && *n != PROBE_GROUP_NAME)
            else {
                continue;
            };
            topo.concrete_nodes.insert(name.to_string());
            if let Some(dialer) = m
                .get(&s("dialer-proxy"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|d| !d.is_empty())
            {
                topo.dialer_map.insert(name.to_string(), dialer.to_string());
            }
        }
    }
    if let Some(groups_seq) = root.get(&s("proxy-groups")).and_then(|v| v.as_sequence()) {
        for g in groups_seq {
            let Some(m) = g.as_mapping() else { continue };
            let Some(name) = m
                .get(&s("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|n| !n.is_empty() && *n != PROBE_GROUP_NAME)
            else {
                continue;
            };
            let group_type = m
                .get(&s("type"))
                .and_then(|v| v.as_str())
                .map(|t| t.trim().to_ascii_lowercase())
                .unwrap_or_default();
            let members = m
                .get(&s("proxies"))
                .and_then(|v| v.as_sequence())
                .map(|seq| {
                    seq.iter()
                        .filter_map(|item| item.as_str().map(str::trim))
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            topo.groups
                .insert(name.to_string(), ProbeGroupMeta { group_type, members });
        }
    }
    topo
}

pub fn extract_probe_topology_from_yaml(yaml_text: &str) -> ProbeTopology {
    let Ok(doc) = serde_yaml::from_str::<Value>(yaml_text) else {
        return ProbeTopology::default();
    };
    extract_probe_topology_from_doc(&doc)
}

/// Returns all nodes and parent groups that transitively depend on `root_group`'s selection
/// (including `root_group` itself, excluding unrelated direct leaf siblings).
pub fn collect_transitive_dependents(
    topology: &ProbeTopology,
    root_group: &str,
) -> HashSet<String> {
    let root = root_group.trim();
    let mut out = HashSet::new();
    if root.is_empty() {
        return out;
    }
    let mut queue = std::collections::VecDeque::new();
    out.insert(root.to_string());
    queue.push_back(root.to_string());
    while let Some(curr) = queue.pop_front() {
        for (node_name, dialer_target) in &topology.dialer_map {
            if dialer_target == &curr && out.insert(node_name.clone()) {
                queue.push_back(node_name.clone());
            }
        }
        for (group_name, meta) in &topology.groups {
            if group_name == "GLOBAL" {
                continue;
            }
            if meta.members.iter().any(|m| m == &curr) && out.insert(group_name.clone()) {
                queue.push_back(group_name.clone());
            }
        }
    }
    out
}

fn collect_upstream_route_plan(
    topology: &ProbeTopology,
    roots: &[String],
    group_selections: &HashMap<String, String>,
    has_providers: bool,
) -> (Vec<(String, String)>, Vec<String>, Vec<String>) {
    #[allow(clippy::too_many_arguments)]
    fn walk(
        name: &str,
        depth: usize,
        via_dialer: bool,
        topology: &ProbeTopology,
        group_selections: &HashMap<String, String>,
        has_providers: bool,
        visited: &mut HashSet<(String, bool)>,
        selectors_to_sync: &mut Vec<(String, String)>,
        synced_seen: &mut HashSet<String>,
        auto_groups: &mut Vec<String>,
        auto_seen: &mut HashSet<String>,
        upstream_selectors: &mut Vec<String>,
        upstream_sel_seen: &mut HashSet<String>,
    ) {
        if depth > MAX_DIALER_WALK_DEPTH || name.is_empty() || name == PROBE_GROUP_NAME {
            return;
        }
        if !visited.insert((name.to_string(), via_dialer)) {
            return;
        }
        if let Some(dialer) = topology.dialer_map.get(name) {
            walk(
                dialer,
                depth + 1,
                true,
                topology,
                group_selections,
                has_providers,
                visited,
                selectors_to_sync,
                synced_seen,
                auto_groups,
                auto_seen,
                upstream_selectors,
                upstream_sel_seen,
            );
        }
        if let Some(meta) = topology.groups.get(name) {
            match meta.group_type.as_str() {
                "select" => {
                    if via_dialer && upstream_sel_seen.insert(name.to_string()) {
                        upstream_selectors.push(name.to_string());
                    }
                    if let Some(selected) = group_selections.get(name) {
                        let sel_trimmed = selected.trim();
                        let allowed = has_providers
                            || meta.members.is_empty()
                            || meta.members.iter().any(|m| m == sel_trimmed);
                        if !sel_trimmed.is_empty() && allowed {
                            walk(
                                sel_trimmed,
                                depth + 1,
                                via_dialer,
                                topology,
                                group_selections,
                                has_providers,
                                visited,
                                selectors_to_sync,
                                synced_seen,
                                auto_groups,
                                auto_seen,
                                upstream_selectors,
                                upstream_sel_seen,
                            );
                            if synced_seen.insert(name.to_string()) {
                                selectors_to_sync.push((name.to_string(), sel_trimmed.to_string()));
                            }
                        }
                    } else if !has_providers {
                        if let Some(first) = meta.members.first() {
                            walk(
                                first,
                                depth + 1,
                                via_dialer,
                                topology,
                                group_selections,
                                has_providers,
                                visited,
                                selectors_to_sync,
                                synced_seen,
                                auto_groups,
                                auto_seen,
                                upstream_selectors,
                                upstream_sel_seen,
                            );
                        }
                    }
                }
                "url-test" | "fallback" | "load-balance" | "relay" => {
                    for member in &meta.members {
                        if topology.groups.contains_key(member)
                            || topology.dialer_map.contains_key(member)
                        {
                            walk(
                                member,
                                depth + 1,
                                via_dialer,
                                topology,
                                group_selections,
                                has_providers,
                                visited,
                                selectors_to_sync,
                                synced_seen,
                                auto_groups,
                                auto_seen,
                                upstream_selectors,
                                upstream_sel_seen,
                            );
                        }
                    }
                    if via_dialer
                        && meta.group_type != "relay"
                        && auto_seen.insert(name.to_string())
                    {
                        auto_groups.push(name.to_string());
                    }
                }
                _ => {}
            }
        }
    }

    let mut visited = HashSet::new();
    let mut selectors_to_sync = Vec::new();
    let mut synced_seen = HashSet::new();
    let mut auto_groups = Vec::new();
    let mut auto_seen = HashSet::new();
    let mut upstream_selectors = Vec::new();
    let mut upstream_sel_seen = HashSet::new();
    for root in roots {
        walk(
            root,
            0,
            false,
            topology,
            group_selections,
            has_providers,
            &mut visited,
            &mut selectors_to_sync,
            &mut synced_seen,
            &mut auto_groups,
            &mut auto_seen,
            &mut upstream_selectors,
            &mut upstream_sel_seen,
        );
    }
    (selectors_to_sync, auto_groups, upstream_selectors)
}

/// Returns upstream auto-test (`url-test`/`fallback`/`load-balance`) dialer groups for a target node or group.
pub fn collect_upstream_auto_groups(
    topology: &ProbeTopology,
    roots: &[String],
    group_selections: &HashMap<String, String>,
    has_providers: bool,
) -> Vec<String> {
    let (_selectors, auto_groups, _upstream) =
        collect_upstream_route_plan(topology, roots, group_selections, has_providers);
    auto_groups
}

fn is_uuid_at(bytes: &[u8], i: usize) -> bool {
    if i + 36 > bytes.len() {
        return false;
    }
    for (offset, b) in bytes[i..i + 36].iter().enumerate() {
        let expect_dash = matches!(offset, 8 | 13 | 18 | 23);
        if expect_dash {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn redact_uuids(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if is_uuid_at(bytes, i) {
            out.push_str("<UUID>");
            i += 36;
        } else if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn sanitize_probe_diag(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    // Redact URI credentials (scheme://user:pass@host) across ALL URIs in the line
    let mut search_from = 0;
    while search_from < s.len() {
        let Some(rel) = s[search_from..].find("://") else {
            break;
        };
        let after = search_from + rel + 3;
        let tail = &s[after..];
        let stop = tail
            .find([' ', '\t', '"', '\'', ',', ')', '>', '/', '?', '#'])
            .unwrap_or(tail.len());
        if let Some(at_rel) = tail[..stop].rfind('@') {
            let start_cred = after;
            let end_cred = after + at_rel;
            s.replace_range(start_cred..end_cred, "<redacted>");
            search_from = after + "<redacted>".len() + 1;
        } else {
            search_from = after + stop;
        }
    }
    let lower = s.to_ascii_lowercase();
    for marker in [
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "uuid",
        "psk",
        "private-key",
        "private_key",
        "short-id",
        "short_id",
        "auth-str",
        "authorization",
        "bearer ",
    ] {
        if let Some(pos) = lower.find(marker) {
            let after = pos + marker.len();
            let prefix_end = if after < s.len()
                && matches!(s.as_bytes()[after], b'=' | b':' | b' ')
            {
                after + 1
            } else {
                pos
            };
            let mut safe = s[..prefix_end].to_string();
            safe.push_str("<redacted>");
            s = safe;
            break;
        }
    }
    let s = redact_uuids(&s);
    let chars: Vec<char> = s.chars().collect();
    if chars.len() > 180 {
        chars[..180].iter().collect::<String>()
    } else {
        s
    }
}

fn spawn_probe_log_reader<R: Read + Send + 'static>(reader: R, buf: Arc<Mutex<Vec<String>>>) {
    std::thread::spawn(move || {
        let mut br = BufReader::new(reader);
        let mut line_bytes = Vec::with_capacity(256);
        let mut discarding = false;
        loop {
            let chunk = match br.fill_buf() {
                Ok([]) | Err(_) => {
                    if !line_bytes.is_empty() {
                        let line = String::from_utf8_lossy(&line_bytes)
                            .trim_end_matches(['\r', '\n'])
                            .to_string();
                        if !line.trim().is_empty() {
                            if let Ok(mut logs) = buf.lock() {
                                logs.push(line);
                                if logs.len() > MAX_PROBE_LOG_LINES {
                                    let overflow = logs.len() - MAX_PROBE_LOG_LINES;
                                    logs.drain(0..overflow);
                                }
                            }
                        }
                    }
                    break;
                }
                Ok(b) => b,
            };
            let consumed = if let Some(nl_pos) = chunk.iter().position(|&b| b == b'\n') {
                if !discarding {
                    let take = nl_pos.min(MAX_PROBE_LINE_BYTES.saturating_sub(line_bytes.len()));
                    line_bytes.extend_from_slice(&chunk[..take]);
                }
                let line = String::from_utf8_lossy(&line_bytes)
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                line_bytes.clear();
                discarding = false;
                if !line.trim().is_empty() {
                    if let Ok(mut logs) = buf.lock() {
                        logs.push(line);
                        if logs.len() > MAX_PROBE_LOG_LINES {
                            let overflow = logs.len() - MAX_PROBE_LOG_LINES;
                            logs.drain(0..overflow);
                        }
                    }
                }
                nl_pos + 1
            } else {
                if !discarding {
                    let avail = MAX_PROBE_LINE_BYTES.saturating_sub(line_bytes.len());
                    if avail > 0 {
                        let take = chunk.len().min(avail);
                        line_bytes.extend_from_slice(&chunk[..take]);
                    }
                    if line_bytes.len() >= MAX_PROBE_LINE_BYTES {
                        discarding = true;
                    }
                }
                chunk.len()
            };
            br.consume(consumed);
        }
    });
}

fn stage_offline_geo_assets(base: &Path, bin_path: &Path, work_dir: &Path) {
    const GEO_FILES: &[&str] = &[
        "geoip.metadb",
        "GeoSite.dat",
        "geosite.dat",
        "country.mmdb",
        "geoip.dat",
    ];
    let primary_work = base.join("work");
    let bin_parent = bin_path.parent();
    for name in GEO_FILES {
        let dst = work_dir.join(name);
        let candidates = [
            Some(primary_work.join(name)),
            bin_parent.map(|p| p.join(name)),
        ];
        for cand in candidates.into_iter().flatten() {
            let Ok(src_meta) = fs::metadata(&cand) else {
                continue;
            };
            if !src_meta.is_file() || src_meta.len() == 0 {
                continue;
            }
            let needs_copy = match fs::metadata(&dst) {
                Ok(dst_meta) if dst_meta.is_file() && dst_meta.len() == src_meta.len() => {
                    match (src_meta.modified(), dst_meta.modified()) {
                        (Ok(sm), Ok(dm)) => sm > dm,
                        _ => false,
                    }
                }
                _ => true,
            };
            if needs_copy {
                let _ = fs::copy(&cand, &dst);
            }
            break;
        }
    }
}

#[derive(Debug)]
struct ActiveProbeMeta {
    ctrl_port: u16,
    probe_port: u16,
    secret: String,
    config_hash: String,
    generation: u64,
    selectable_nodes: HashSet<String>,
    has_providers: bool,
    topology: ProbeTopology,
}

struct ChildSlot {
    child: Option<Child>,
    generation: u64,
    last_used: Instant,
}

type IppureCacheInner = (
    u64,
    HashMap<(String, String), (Instant, ExitIpInfo)>,
    HashMap<(String, String), u64>,
);
type DelayCacheInner = (
    u64,
    HashMap<(String, String), i64>,
    HashMap<(String, String), u64>,
);

/// Isolated, idle-reaped secondary Mihomo worker used for offline node delay tests
/// and per-node IPPure inspection without touching the user's primary proxy or ports.
pub struct ProbeMihomoWorker {
    child_slot: Arc<Mutex<ChildSlot>>,
    meta: tokio::sync::Mutex<Option<ActiveProbeMeta>>,
    selection_state: tokio::sync::Mutex<WorkerSelectionState>,
    ippure_port_lock: tokio::sync::Mutex<()>,
    ippure_cache: Mutex<IppureCacheInner>,
    delay_cache: Mutex<DelayCacheInner>,
    http_client: Client,
}

impl Default for ProbeMihomoWorker {
    fn default() -> Self {
        let http_client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            child_slot: Arc::new(Mutex::new(ChildSlot {
                child: None,
                generation: 0,
                last_used: Instant::now(),
            })),
            meta: tokio::sync::Mutex::new(None),
            selection_state: tokio::sync::Mutex::new(WorkerSelectionState::default()),
            ippure_port_lock: tokio::sync::Mutex::new(()),
            ippure_cache: Mutex::new((0, HashMap::new(), HashMap::new())),
            delay_cache: Mutex::new((0, HashMap::new(), HashMap::new())),
            http_client,
        }
    }
}

impl Drop for ProbeMihomoWorker {
    fn drop(&mut self) {
        self.stop();
    }
}

fn s(v: &str) -> Value {
    Value::String(v.to_string())
}

fn pick_free_loopback_port(exclude: Option<u16>) -> Result<u16, String> {
    for _ in 0..16 {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("分配临时探针端口失败: {}", e))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("读取临时探针端口失败: {}", e))?
            .port();
        drop(listener);
        if port > 0 && Some(port) != exclude {
            return Ok(port);
        }
    }
    Err("未能分配到不冲突的临时环回端口".to_string())
}

fn compute_probe_hash(
    bin_path: &Path,
    raw_yaml: &str,
    chains: &[ChainedProxyRule],
    settings: &AppSettings,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bin_path.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    hasher.update(if settings.advanced.ipv6 { b"ipv6=1" } else { b"ipv6=0" });
    hasher.update(b"\0");
    hasher.update(if settings.advanced.unified_delay { b"ud=1" } else { b"ud=0" });
    hasher.update(b"\0");
    hasher.update(if settings.advanced.tcp_concurrent { b"tc=1" } else { b"tc=0" });
    hasher.update(b"\0");
    hasher.update(if settings.advanced.sniffer_enabled { b"sn=1" } else { b"sn=0" });
    hasher.update(b"\0");
    hasher.update(settings.advanced.find_process_mode.as_bytes());
    hasher.update(b"\0");
    hasher.update(raw_yaml.as_bytes());
    hasher.update(b"\0");
    if let Ok(chains_json) = serde_json::to_vec(chains) {
        hasher.update(&chains_json);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{:02x}", byte));
    }
    hex
}

pub fn build_probe_config_yaml(
    raw_yaml: &str,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    ctrl_port: u16,
    probe_port: u16,
    secret: &str,
) -> Result<(String, HashSet<String>), String> {
    let (yaml, set, _has_prov) = build_probe_config_yaml_for_base(
        None, raw_yaml, settings, chains, ctrl_port, probe_port, secret,
    )?;
    Ok((yaml, set))
}

pub fn build_probe_config_yaml_for_base(
    base: Option<&Path>,
    raw_yaml: &str,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    ctrl_port: u16,
    probe_port: u16,
    secret: &str,
) -> Result<(String, HashSet<String>, bool), String> {
    let synthesized = build_runtime_yaml(Some(raw_yaml), settings, chains, &[])?;
    let mut doc: Value = serde_yaml::from_str(&synthesized.yaml_text)
        .map_err(|e| format!("解析探针配置失败: {}", e))?;
    let root = doc
        .as_mapping_mut()
        .ok_or_else(|| "探针配置 YAML 根节点无效".to_string())?;

    // Rewrite relative proxy-providers paths against <base>/work so file/cached providers work inside probe-work.
    let mut provider_names: Vec<Value> = Vec::new();
    if let Some(providers_map) = root
        .get_mut(&s("proxy-providers"))
        .and_then(|v| v.as_mapping_mut())
    {
        let primary_work = base.map(|b| b.join("work"));
        for (pname, pval) in providers_map.iter_mut() {
            if let Some(name_str) = pname.as_str() {
                if !name_str.trim().is_empty() {
                    provider_names.push(s(name_str));
                }
            }
            if let (Some(ref work_dir), Some(pmap)) = (&primary_work, pval.as_mapping_mut()) {
                if let Some(path_str) = pmap
                    .get(&s("path"))
                    .and_then(|v| v.as_str())
                    .map(|x| x.to_string())
                {
                    let trimmed = path_str.trim();
                    let rel = Path::new(trimmed);
                    let safe_rel = !trimmed.is_empty()
                        && !rel.is_absolute()
                        && rel.components().all(|c| {
                            matches!(
                                c,
                                std::path::Component::Normal(_) | std::path::Component::CurDir
                            )
                        });
                    if safe_rel {
                        let abs = work_dir.join(rel);
                        if abs.starts_with(work_dir) {
                            let abs_norm = abs.to_string_lossy().replace('\\', "/");
                            pmap.insert(s("path"), s(&abs_norm));
                        }
                    }
                }
            }
        }
    }
    let has_providers = !provider_names.is_empty();

    // Disable all primary proxy listeners, TUN, and DNS servers to stay 100% isolated.
    root.insert(s("mixed-port"), Value::Number(0.into()));
    root.insert(s("port"), Value::Number(0.into()));
    root.insert(s("socks-port"), Value::Number(0.into()));
    root.insert(s("redir-port"), Value::Number(0.into()));
    root.insert(s("tproxy-port"), Value::Number(0.into()));
    root.insert(s("allow-lan"), Value::Bool(false));
    root.insert(s("mode"), s("rule"));
    root.insert(s("log-level"), s("warning"));
    root.insert(
        s("external-controller"),
        s(&format!("127.0.0.1:{}", ctrl_port)),
    );
    root.insert(s("secret"), s(secret));

    let mut tun = Mapping::new();
    tun.insert(s("enable"), Value::Bool(false));
    root.insert(s("tun"), Value::Mapping(tun));

    let mut dns = Mapping::new();
    dns.insert(s("enable"), Value::Bool(false));
    root.insert(s("dns"), Value::Mapping(dns));
    // Never reuse cached probe-work/cache.db selections or trigger geo auto-updates inside probe-work.
    let mut profile = Mapping::new();
    profile.insert(s("store-selected"), Value::Bool(false));
    profile.insert(s("store-fake-ip"), Value::Bool(false));
    root.insert(s("profile"), Value::Mapping(profile));
    root.insert(s("geo-auto-update"), Value::Bool(false));
    // Avoid blocking probe startup on remote rule-providers since rules are replaced by MATCH,__SX_PROBE_SELECT__.
    root.remove(&s("rule-providers"));
    // Strip alternate listener, controller, UI, and auth keys from untrusted subscription YAML.
    for key in [
        "tunnels",
        "external-controller-tls",
        "external-controller-unix",
        "external-controller-pipe",
        "external-controller-cors",
        "external-ui",
        "authentication",
        "skip-auth-prefixes",
        "ss-config",
        "vmess-config",
    ] {
        root.remove(&s(key));
    }

    // Collect selectable nodes from proxies and proxy-groups.
    let mut selectable: Vec<String> = Vec::new();
    let mut selectable_set: HashSet<String> = HashSet::new();
    if let Some(proxies_seq) = root.get(&s("proxies")).and_then(|v| v.as_sequence()) {
        for p in proxies_seq {
            if let Some(name) = p
                .as_mapping()
                .and_then(|m| m.get(&s("name")))
                .and_then(|v| v.as_str())
            {
                let trimmed = name.trim();
                if !trimmed.is_empty()
                    && trimmed != PROBE_GROUP_NAME
                    && selectable_set.insert(trimmed.to_string())
                {
                    selectable.push(trimmed.to_string());
                }
            }
        }
    }
    if let Some(groups_seq) = root.get(&s("proxy-groups")).and_then(|v| v.as_sequence()) {
        for g in groups_seq {
            if let Some(name) = g
                .as_mapping()
                .and_then(|m| m.get(&s("name")))
                .and_then(|v| v.as_str())
            {
                let trimmed = name.trim();
                if !trimmed.is_empty()
                    && trimmed != "GLOBAL"
                    && trimmed != PROBE_GROUP_NAME
                    && selectable_set.insert(trimmed.to_string())
                {
                    selectable.push(trimmed.to_string());
                }
            }
        }
    }

    let mut probe_members: Vec<Value> = selectable.iter().map(|n| s(n)).collect();
    probe_members.push(s("DIRECT"));
    selectable_set.insert("DIRECT".to_string());

    let mut probe_group = Mapping::new();
    probe_group.insert(s("name"), s(PROBE_GROUP_NAME));
    probe_group.insert(s("type"), s("select"));
    probe_group.insert(s("hidden"), Value::Bool(true));
    probe_group.insert(s("proxies"), Value::Sequence(probe_members));
    if has_providers {
        probe_group.insert(s("use"), Value::Sequence(provider_names));
    }

    let mut groups_seq = root
        .get(&s("proxy-groups"))
        .and_then(|v| v.as_sequence())
        .cloned()
        .unwrap_or_default();
    groups_seq.retain(|g| {
        g.as_mapping()
            .and_then(|m| m.get(&s("name")))
            .and_then(|v| v.as_str())
            != Some(PROBE_GROUP_NAME)
    });
    groups_seq.push(Value::Mapping(probe_group));
    root.insert(s("proxy-groups"), Value::Sequence(groups_seq));

    let mut listener = Mapping::new();
    listener.insert(s("name"), s(PROBE_LISTENER_NAME));
    listener.insert(s("type"), s("mixed"));
    listener.insert(s("port"), Value::Number(probe_port.into()));
    listener.insert(s("listen"), s("127.0.0.1"));
    listener.insert(s("proxy"), s(PROBE_GROUP_NAME));
    root.insert(s("listeners"), Value::Sequence(vec![Value::Mapping(listener)]));

    root.insert(
        s("rules"),
        Value::Sequence(vec![s(&format!("MATCH,{}", PROBE_GROUP_NAME))]),
    );

    let yaml = serde_yaml::to_string(&doc)
        .map_err(|e| format!("序列化探针 YAML 失败: {}", e))?;
    Ok((yaml, selectable_set, has_providers))
}

fn worker_settings(base_settings: &AppSettings, ctrl_port: u16, secret: &str) -> AppSettings {
    let mut cfg = base_settings.clone();
    cfg.controller_port = ctrl_port;
    cfg.controller_secret = secret.to_string();
    cfg
}

impl ProbeMihomoWorker {
    pub fn stop(&self) {
        if let Ok(mut slot) = self.child_slot.lock() {
            if let Some(mut ch) = slot.child.take() {
                let _ = ch.kill();
                let _ = ch.wait();
            }
            slot.generation = slot.generation.wrapping_add(1);
        }
    }

    pub fn clear_ippure_cache(&self) {
        if let Ok(mut c) = self.ippure_cache.lock() {
            c.0 = c.0.wrapping_add(1);
            c.1.clear();
            c.2.clear();
        }
        if let Ok(mut d) = self.delay_cache.lock() {
            d.0 = d.0.wrapping_add(1);
            d.1.clear();
            d.2.clear();
        }
    }

    pub fn invalidate_nodes(&self, profile_id: &str, node_names: &HashSet<String>) {
        if node_names.is_empty() {
            return;
        }
        if let Ok(mut c) = self.ippure_cache.lock() {
            for name in node_names {
                let key = (profile_id.to_string(), name.clone());
                c.1.remove(&key);
                let seq = c.2.entry(key).or_insert(0);
                *seq = seq.wrapping_add(1);
            }
        }
        if let Ok(mut d) = self.delay_cache.lock() {
            for name in node_names {
                let key = (profile_id.to_string(), name.clone());
                d.1.remove(&key);
                let seq = d.2.entry(key).or_insert(0);
                *seq = seq.wrapping_add(1);
            }
        }
    }

    pub fn delay_epoch(&self) -> u64 {
        self.delay_cache.lock().map(|d| d.0).unwrap_or(0)
    }

    pub fn delay_node_epoch(&self, profile_id: &str, proxy_name: &str) -> u64 {
        self.delay_cache
            .lock()
            .ok()
            .and_then(|d| d.2.get(&(profile_id.to_string(), proxy_name.to_string())).copied())
            .unwrap_or(0)
    }

    pub fn delay_node_epochs_for_profile(&self, profile_id: &str) -> HashMap<String, u64> {
        let mut out = HashMap::new();
        if let Ok(d) = self.delay_cache.lock() {
            for ((pid, name), seq) in d.2.iter() {
                if pid == profile_id {
                    out.insert(name.clone(), *seq);
                }
            }
        }
        out
    }

    pub fn record_delay(
        &self,
        expected_epoch: u64,
        profile_id: &str,
        proxy_name: &str,
        delay_ms: i64,
    ) {
        self.record_delay_with_node_epoch(expected_epoch, None, profile_id, proxy_name, delay_ms);
    }

    pub fn record_delay_with_node_epoch(
        &self,
        expected_epoch: u64,
        expected_node_epoch: Option<u64>,
        profile_id: &str,
        proxy_name: &str,
        delay_ms: i64,
    ) {
        if delay_ms < 0 {
            return;
        }
        if let Ok(mut d) = self.delay_cache.lock() {
            if d.0 != expected_epoch {
                return;
            }
            let key = (profile_id.to_string(), proxy_name.to_string());
            if let Some(exp_node_ep) = expected_node_epoch {
                let cur_node_ep = d.2.get(&key).copied().unwrap_or(0);
                if cur_node_ep != exp_node_ep {
                    return;
                }
            }
            d.1.insert(key, delay_ms);
        }
    }

    pub fn record_group_delays(
        &self,
        expected_epoch: u64,
        profile_id: &str,
        members: &[String],
        results: &HashMap<String, i64>,
    ) {
        self.record_group_delays_with_node_epochs(
            expected_epoch,
            None,
            profile_id,
            members,
            results,
        );
    }

    pub fn record_group_delays_with_node_epochs(
        &self,
        expected_epoch: u64,
        expected_node_epochs: Option<&HashMap<String, u64>>,
        profile_id: &str,
        members: &[String],
        results: &HashMap<String, i64>,
    ) {
        if let Ok(mut d) = self.delay_cache.lock() {
            if d.0 != expected_epoch {
                return;
            }
            let should_write = |d_map: &HashMap<(String, String), u64>, key: &(String, String)| {
                let Some(expected_map) = expected_node_epochs else {
                    return true;
                };
                let exp = expected_map.get(&key.1).copied().unwrap_or(0);
                let cur = d_map.get(key).copied().unwrap_or(0);
                exp == cur
            };
            for m in members {
                if is_builtin_proxy_name(m.as_str()) {
                    continue;
                }
                let key = (profile_id.to_string(), m.clone());
                if !should_write(&d.2, &key) {
                    continue;
                }
                let ms = results.get(m).copied().unwrap_or(0).max(0);
                d.1.insert(key, ms);
            }
            for (k, v) in results {
                if *v >= 0 && !is_builtin_proxy_name(k.as_str()) {
                    let key = (profile_id.to_string(), k.clone());
                    if !should_write(&d.2, &key) {
                        continue;
                    }
                    d.1.insert(key, *v);
                }
            }
        }
    }

    pub fn cached_delays_for_profile(&self, profile_id: &str) -> HashMap<String, i64> {
        let mut out = HashMap::new();
        if let Ok(d) = self.delay_cache.lock() {
            for ((pid, name), ms) in d.1.iter() {
                if pid == profile_id {
                    out.insert(name.clone(), *ms);
                }
            }
        }
        out
    }

    pub fn cached_ippure_for_profile(&self, profile_id: &str) -> HashMap<String, ExitIpInfo> {
        let mut out = HashMap::new();
        if let Ok(c) = self.ippure_cache.lock() {
            for ((pid, name), (ts, info)) in c.1.iter() {
                if pid == profile_id && ts.elapsed() < IPPURE_CACHE_TTL && !info.ip.is_empty() {
                    out.insert(name.clone(), info.clone());
                }
            }
        }
        out
    }

    fn touch(&self) {
        if let Ok(mut slot) = self.child_slot.lock() {
            slot.last_used = Instant::now();
        }
    }

    async fn ensure_started(
        &self,
        base: &Path,
        settings: &AppSettings,
        chains: &[ChainedProxyRule],
        raw_yaml: &str,
    ) -> Result<(u16, u16, String, u64, HashSet<String>, bool, ProbeTopology), String> {
        let bin = MihomoManager::resolve_binary(base, settings.mihomo_path.as_deref())
            .ok_or_else(|| {
                "未找到可用的 mihomo.exe 内核，请在「设置 → 代理与内核」指定内核路径后再测速或探测"
                    .to_string()
            })?;
        let hash = compute_probe_hash(&bin, raw_yaml, chains, settings);

        let mut meta_guard = self.meta.lock().await;
        if let Some(ref existing) = *meta_guard {
            let alive = self
                .child_slot
                .lock()
                .ok()
                .and_then(|mut s| {
                    if s.generation != existing.generation {
                        return Some(false);
                    }
                    let ch = s.child.as_mut()?;
                    matches!(ch.try_wait(), Ok(None)).then_some(true)
                })
                .unwrap_or(false);
            if alive && existing.config_hash == hash {
                self.touch();
                return Ok((
                    existing.ctrl_port,
                    existing.probe_port,
                    existing.secret.clone(),
                    existing.generation,
                    existing.selectable_nodes.clone(),
                    existing.has_providers,
                    existing.topology.clone(),
                ));
            }
        }

        // Stop any stale worker before spawning a refreshed one.
        self.stop();

        let ctrl_port = pick_free_loopback_port(None)?;
        let probe_port = pick_free_loopback_port(Some(ctrl_port))?;
        let secret = Uuid::new_v4().simple().to_string();
        let (yaml, selectable_nodes, has_providers) = build_probe_config_yaml_for_base(
            Some(base),
            raw_yaml,
            settings,
            chains,
            ctrl_port,
            probe_port,
            &secret,
        )?;
        let topology = extract_probe_topology_from_yaml(&yaml);

        let work_dir = base.join("probe-work");
        fs::create_dir_all(&work_dir)
            .map_err(|e| format!("创建临时探针目录失败: {}", e))?;
        stage_offline_geo_assets(base, &bin, &work_dir);
        let cfg_path = work_dir.join("probe-config.yaml");
        fs::write(&cfg_path, yaml.as_bytes())
            .map_err(|e| format!("写入临时探针配置失败: {}", e))?;

        let probe_logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let mut cmd = Command::new(&bin);
        cmd.arg("-d")
            .arg(&work_dir)
            .arg("-f")
            .arg(&cfg_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动离线测速探针进程失败: {}", e))?;
        if let Some(stdout) = child.stdout.take() {
            spawn_probe_log_reader(stdout, Arc::clone(&probe_logs));
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_probe_log_reader(stderr, Arc::clone(&probe_logs));
        }
        crate::startup::assign_child_to_kill_on_close_job(&child);

        let generation = {
            let mut slot = self
                .child_slot
                .lock()
                .map_err(|_| "探针状态锁不可用".to_string())?;
            slot.generation = slot.generation.wrapping_add(1);
            slot.child = Some(child);
            slot.last_used = Instant::now();
            slot.generation
        };

        // Wait until the ephemeral loopback controller responds to /version.
        let version_url = format!("http://127.0.0.1:{}/version", ctrl_port);
        let auth = format!("Bearer {}", secret);
        let deadline = Instant::now() + STARTUP_WAIT;
        loop {
            let exited = self
                .child_slot
                .lock()
                .ok()
                .and_then(|mut s| {
                    let ch = s.child.as_mut()?;
                    Some(!matches!(ch.try_wait(), Ok(None)))
                })
                .unwrap_or(true);
            if exited {
                tokio::time::sleep(Duration::from_millis(80)).await;
                let tail = probe_logs
                    .lock()
                    .ok()
                    .and_then(|lines| {
                        lines
                            .iter()
                            .rev()
                            .find(|l| {
                                let lo = l.to_ascii_lowercase();
                                lo.contains("level=fatal")
                                    || lo.contains("level=error")
                                    || lo.contains("error")
                                    || lo.contains("fatal")
                            })
                            .or_else(|| lines.last())
                            .cloned()
                    })
                    .map(|l| sanitize_probe_diag(&l))
                    .unwrap_or_default();
                self.stop();
                return Err(if tail.is_empty() {
                    "离线测速探针启动后提前退出，请检查订阅配置格式".to_string()
                } else {
                    format!("离线测速探针启动后提前退出：{}", tail)
                });
            }

            if let Ok(resp) = self
                .http_client
                .get(&version_url)
                .header("Authorization", &auth)
                .timeout(Duration::from_millis(600))
                .send()
                .await
            {
                if resp.status().is_success() {
                    break;
                }
            }

            if Instant::now() >= deadline {
                self.stop();
                return Err("离线测速探针就绪超时".to_string());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        *meta_guard = Some(ActiveProbeMeta {
            ctrl_port,
            probe_port,
            secret: secret.clone(),
            config_hash: hash,
            generation,
            selectable_nodes: selectable_nodes.clone(),
            has_providers,
            topology: topology.clone(),
        });
        {
            let mut sel_state = self.selection_state.lock().await;
            sel_state.generation = generation;
            sel_state.applied_selections.clear();
            sel_state.warmed_auto_groups.clear();
        }

        // Spawn idle reaper bound to this worker generation.
        let slot_weak = Arc::downgrade(&self.child_slot);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(REAPER_INTERVAL).await;
                let Some(slot_arc) = slot_weak.upgrade() else {
                    break;
                };
                let mut should_break = false;
                if let Ok(mut slot) = slot_arc.lock() {
                    if slot.generation != generation || slot.child.is_none() {
                        should_break = true;
                    } else if slot.last_used.elapsed() >= IDLE_TIMEOUT {
                        if let Some(mut ch) = slot.child.take() {
                            let _ = ch.kill();
                            let _ = ch.wait();
                        }
                        slot.generation = slot.generation.wrapping_add(1);
                        should_break = true;
                    }
                }
                if should_break {
                    break;
                }
            }
        });

        Ok((
            ctrl_port,
            probe_port,
            secret,
            generation,
            selectable_nodes,
            has_providers,
            topology,
        ))
    }

    async fn prepare_worker_routes(
        &self,
        ws: &AppSettings,
        generation: u64,
        topology: &ProbeTopology,
        has_providers: bool,
        roots: &[String],
        group_selections: &HashMap<String, String>,
    ) -> Vec<String> {
        sync_and_warm_worker_routes(
            &self.http_client,
            ws,
            &self.selection_state,
            generation,
            topology,
            has_providers,
            roots,
            group_selections,
        )
        .await
    }

    pub async fn test_proxy_delay(
        &self,
        base: &Path,
        settings: &AppSettings,
        chains: &[ChainedProxyRule],
        raw_yaml: &str,
        proxy_name: &str,
        group_selections: &HashMap<String, String>,
    ) -> Result<i64, String> {
        // Delay probes are stateless HTTP calls on the controller API; do NOT serialize behind ippure_port_lock.
        let (ctrl_port, _probe_port, secret, generation, _nodes, has_providers, topology) =
            self.ensure_started(base, settings, chains, raw_yaml).await?;
        let ws = worker_settings(settings, ctrl_port, &secret);
        let res = probe_chained_delay_with_first_hop_sync(
            &self.http_client,
            &ws,
            &self.selection_state,
            generation,
            &topology,
            has_providers,
            proxy_name,
            group_selections,
        )
        .await;
        self.touch();
        res
    }

    pub async fn test_group_delay(
        &self,
        base: &Path,
        settings: &AppSettings,
        chains: &[ChainedProxyRule],
        raw_yaml: &str,
        group_name: &str,
        group_selections: &HashMap<String, String>,
    ) -> Result<HashMap<String, i64>, String> {
        // Group delay probes run concurrently without blocking other groups or single-node tests.
        let (ctrl_port, _probe_port, secret, generation, _nodes, has_providers, topology) =
            self.ensure_started(base, settings, chains, raw_yaml).await?;
        let ws = worker_settings(settings, ctrl_port, &secret);
        let res = probe_group_delay_with_first_hop_sync(
            &self.http_client,
            &ws,
            &self.selection_state,
            generation,
            &topology,
            has_providers,
            group_name,
            group_selections,
        )
        .await;
        self.touch();
        res
    }

    pub async fn probe_node_ippure(
        &self,
        base: &Path,
        settings: &AppSettings,
        chains: &[ChainedProxyRule],
        raw_yaml: &str,
        profile_id: &str,
        proxy_name: &str,
        group_selections: &HashMap<String, String>,
        force_refresh: bool,
    ) -> Result<ExitIpInfo, String> {
        let cache_key = (profile_id.to_string(), proxy_name.to_string());
        if !force_refresh {
            if let Ok(c) = self.ippure_cache.lock() {
                if let Some((ts, info)) = c.1.get(&cache_key) {
                    if ts.elapsed() < IPPURE_CACHE_TTL && !info.ip.is_empty() {
                        return Ok(info.clone());
                    }
                }
            }
        }

        // Only IPPure probes share the ephemeral mixed listener port, so lock strictly here.
        let _port_guard = self.ippure_port_lock.lock().await;
        let (cache_epoch, node_epoch) = {
            let c = self
                .ippure_cache
                .lock()
                .map_err(|_| "IPPure 缓存锁不可用".to_string())?;
            if !force_refresh {
                if let Some((ts, info)) = c.1.get(&cache_key) {
                    if ts.elapsed() < IPPURE_CACHE_TTL && !info.ip.is_empty() {
                        return Ok(info.clone());
                    }
                }
            }
            (c.0, c.2.get(&cache_key).copied().unwrap_or(0))
        };

        let (ctrl_port, probe_port, secret, generation, selectable, has_providers, topology) =
            self.ensure_started(base, settings, chains, raw_yaml).await?;
        if !has_providers && !selectable.contains(proxy_name) {
            return Err(format!("节点「{}」不在当前订阅的可探测列表中", proxy_name));
        }
        let ws = worker_settings(settings, ctrl_port, &secret);
        let upstream_selectors = self
            .prepare_worker_routes(
                &ws,
                generation,
                &topology,
                has_providers,
                &[proxy_name.to_string()],
                group_selections,
            )
            .await;
        select_proxy_node(&self.http_client, &ws, PROBE_GROUP_NAME, proxy_name).await?;
        let proxy_url = format!("http://127.0.0.1:{}", probe_port);
        let mut info = probe_exit_ip_rich_for_url(Some(&proxy_url), true).await;
        if info.ip.is_empty() && !upstream_selectors.is_empty() {
            let mut attempted = HashSet::new();
            let mut excluded = HashSet::new();
            excluded.insert(proxy_name.to_string());
            if heal_upstream_selector_group(
                &self.http_client,
                &ws,
                &self.selection_state,
                generation,
                &topology,
                &excluded,
                &upstream_selectors,
                group_selections,
                &mut attempted,
            )
            .await
            .is_some()
            {
                let _ = select_proxy_node(&self.http_client, &ws, PROBE_GROUP_NAME, proxy_name).await;
                info = probe_exit_ip_rich_for_url(Some(&proxy_url), true).await;
            }
        }
        self.touch();

        if !info.ip.is_empty() {
            if let Ok(mut c) = self.ippure_cache.lock() {
                let cur_node_epoch = c.2.get(&cache_key).copied().unwrap_or(0);
                if c.0 == cache_epoch && cur_node_epoch == node_epoch {
                    c.1.insert(cache_key, (Instant::now(), info.clone()));
                }
            }
        }
        Ok(info)
    }

    /// Runs a bounded HTTP download bandwidth test strictly through the requested node
    /// (including optional ephemeral first-hop chain) via the isolated probe listener.
    pub async fn run_node_bandwidth_probe(
        &self,
        base: &Path,
        settings: &AppSettings,
        chains: &[ChainedProxyRule],
        raw_yaml: &str,
        proxy_name: &str,
        group_selections: &HashMap<String, String>,
        url: &str,
        max_bytes: u64,
    ) -> Result<f64, String> {
        let _port_guard = self.ippure_port_lock.lock().await;
        let (ctrl_port, probe_port, secret, generation, selectable, has_providers, topology) =
            self.ensure_started(base, settings, chains, raw_yaml).await?;
        if !has_providers && !selectable.contains(proxy_name) {
            return Err(format!("节点「{}」不在当前订阅的可探测列表中", proxy_name));
        }
        let ws = worker_settings(settings, ctrl_port, &secret);
        let _ = self
            .prepare_worker_routes(
                &ws,
                generation,
                &topology,
                has_providers,
                &[proxy_name.to_string()],
                group_selections,
            )
            .await;
        select_proxy_node(&self.http_client, &ws, PROBE_GROUP_NAME, proxy_name).await?;
        let proxy_url = format!("http://127.0.0.1:{}", probe_port);
        let res =
            crate::node_monitor::run_bounded_bandwidth_test(url, max_bytes, Some(&proxy_url)).await;
        self.touch();
        res
    }
}

async fn heal_upstream_selector_group(
    client: &Client,
    ws: &AppSettings,
    selection_state: &tokio::sync::Mutex<WorkerSelectionState>,
    generation: u64,
    topology: &ProbeTopology,
    excluded_names: &HashSet<String>,
    upstream_selectors: &[String],
    group_selections: &HashMap<String, String>,
    attempted: &mut HashSet<(String, String)>,
) -> Option<(String, String)> {
    // Only auto-heal unselected default-dead selector groups inside the isolated worker;
    // never override an explicit user selection or persist to group_selections.json.
    for group in upstream_selectors.iter().rev() {
        if group_selections.contains_key(group) {
            continue;
        }
        let Ok(delays) = test_group_delay(client, ws, group).await else {
            continue;
        };
        let forbidden_cycles = collect_transitive_dependents(topology, group);
        let mut candidates: Vec<(String, i64)> = delays
            .into_iter()
            .filter(|(name, ms)| {
                *ms > 0
                    && name != group
                    && !excluded_names.contains(name)
                    && !is_builtin_proxy_name(name)
                    && !forbidden_cycles.contains(name)
            })
            .collect();
        candidates.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        let current_applied = {
            let state = selection_state.lock().await;
            if state.generation != generation {
                return None;
            }
            state.applied_selections.get(group).cloned()
        };
        let Some((best_name, _)) = candidates.into_iter().find(|(name, _)| {
            current_applied.as_deref() != Some(name.as_str())
                && !attempted.contains(&(group.clone(), name.clone()))
        }) else {
            continue;
        };
        if select_proxy_node(client, ws, group, &best_name).await.is_ok() {
            attempted.insert((group.clone(), best_name.clone()));
            let mut state = selection_state.lock().await;
            if state.generation == generation {
                state
                    .applied_selections
                    .insert(group.clone(), best_name.clone());
            }
            return Some((group.clone(), best_name));
        }
    }
    None
}

async fn sync_and_warm_worker_routes(
    client: &Client,
    ws: &AppSettings,
    selection_state: &tokio::sync::Mutex<WorkerSelectionState>,
    generation: u64,
    topology: &ProbeTopology,
    has_providers: bool,
    roots: &[String],
    group_selections: &HashMap<String, String>,
) -> Vec<String> {
    let (selectors_to_sync, auto_groups_to_warm, upstream_selectors) =
        collect_upstream_route_plan(topology, roots, group_selections, has_providers);
    if selectors_to_sync.is_empty() && auto_groups_to_warm.is_empty() {
        return upstream_selectors;
    }

    // Snapshot pending work under the lock and release BEFORE network I/O.
    // Never downgrade sel_state.generation when a stale caller arrives after restart.
    let (pending_selectors, pending_auto_groups) = {
        let sel_state = selection_state.lock().await;
        if sel_state.generation != generation {
            return upstream_selectors;
        }
        let pending_sel: Vec<(String, String)> = selectors_to_sync
            .into_iter()
            .filter(|(group, target)| sel_state.applied_selections.get(group) != Some(target))
            .collect();
        let pending_auto: Vec<String> = auto_groups_to_warm
            .into_iter()
            .filter(|auto_group| {
                sel_state
                    .warmed_auto_groups
                    .get(auto_group)
                    .map(|ts| ts.elapsed() >= AUTO_GROUP_WARM_TTL)
                    .unwrap_or(true)
            })
            .collect();
        (pending_sel, pending_auto)
    };

    if pending_selectors.is_empty() && pending_auto_groups.is_empty() {
        return upstream_selectors;
    }

    let mut applied_now: Vec<(String, String)> = Vec::new();
    for (group, target) in pending_selectors {
        if select_proxy_node(client, ws, &group, &target).await.is_ok() {
            applied_now.push((group, target));
        }
    }
    let mut warmed_now: Vec<String> = Vec::new();
    for auto_group in pending_auto_groups {
        if test_group_delay(client, ws, &auto_group).await.is_ok() {
            warmed_now.push(auto_group);
        }
    }

    if !applied_now.is_empty() || !warmed_now.is_empty() {
        let mut sel_state = selection_state.lock().await;
        if sel_state.generation == generation {
            for (group, target) in applied_now {
                sel_state.applied_selections.insert(group, target);
            }
            let now = Instant::now();
            for auto_group in warmed_now {
                sel_state.warmed_auto_groups.insert(auto_group, now);
            }
        }
    }
    upstream_selectors
}

fn is_retryable_probe_timeout(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("http 504")
        || lower.contains("http 503")
        || lower.contains("timeout")
        || lower.contains("超时")
}

#[allow(clippy::too_many_arguments)]
async fn probe_group_delay_with_first_hop_sync(
    client: &Client,
    ws: &AppSettings,
    selection_state: &tokio::sync::Mutex<WorkerSelectionState>,
    generation: u64,
    topology: &ProbeTopology,
    has_providers: bool,
    group_name: &str,
    group_selections: &HashMap<String, String>,
) -> Result<HashMap<String, i64>, String> {
    let mut roots = vec![group_name.to_string()];
    let mut chained_members = Vec::new();
    if let Some(meta) = topology.groups.get(group_name) {
        for member in &meta.members {
            if topology.dialer_map.contains_key(member) {
                roots.push(member.clone());
                chained_members.push(member.clone());
            }
        }
    }
    let upstream_selectors = sync_and_warm_worker_routes(
        client,
        ws,
        selection_state,
        generation,
        topology,
        has_providers,
        &roots,
        group_selections,
    )
    .await;
    let initial = test_group_delay(client, ws, group_name).await;
    let mut excluded: HashSet<String> = chained_members.iter().cloned().collect();
    excluded.insert(group_name.to_string());
    match initial {
        Ok(mut map) => {
            if !chained_members.is_empty()
                && !upstream_selectors.is_empty()
                && chained_members
                    .iter()
                    .all(|m| map.get(m).copied().unwrap_or(0) <= 0)
            {
                let mut attempted = HashSet::new();
                if heal_upstream_selector_group(
                    client,
                    ws,
                    selection_state,
                    generation,
                    topology,
                    &excluded,
                    &upstream_selectors,
                    group_selections,
                    &mut attempted,
                )
                .await
                .is_some()
                {
                    let sem = Arc::new(tokio::sync::Semaphore::new(4));
                    let mut join_set = tokio::task::JoinSet::new();
                    for m in chained_members {
                        let permit = sem.clone().acquire_owned().await.ok();
                        let client_cl = client.clone();
                        let ws_cl = ws.clone();
                        join_set.spawn(async move {
                            let _permit = permit;
                            let ms = test_proxy_delay(&client_cl, &ws_cl, &m).await.ok();
                            (m, ms)
                        });
                    }
                    // Drain the ENTIRE JoinSet so one failed sibling (None / Err) never cancels healthy retries.
                    while let Some(joined) = join_set.join_next().await {
                        if let Ok((m, Some(ms))) = joined {
                            if ms > 0 {
                                map.insert(m, ms);
                            }
                        }
                    }
                }
            }
            Ok(map)
        }
        Err(err) => {
            if !chained_members.is_empty()
                && !upstream_selectors.is_empty()
                && is_retryable_probe_timeout(&err)
            {
                let mut attempted = HashSet::new();
                if heal_upstream_selector_group(
                    client,
                    ws,
                    selection_state,
                    generation,
                    topology,
                    &excluded,
                    &upstream_selectors,
                    group_selections,
                    &mut attempted,
                )
                .await
                .is_some()
                {
                    return test_group_delay(client, ws, group_name).await;
                }
            }
            Err(err)
        }
    }
}

async fn probe_chained_delay_with_first_hop_sync(
    client: &Client,
    ws: &AppSettings,
    selection_state: &tokio::sync::Mutex<WorkerSelectionState>,
    generation: u64,
    topology: &ProbeTopology,
    has_providers: bool,
    proxy_name: &str,
    group_selections: &HashMap<String, String>,
) -> Result<i64, String> {
    let upstream_selectors = sync_and_warm_worker_routes(
        client,
        ws,
        selection_state,
        generation,
        topology,
        has_providers,
        &[proxy_name.to_string()],
        group_selections,
    )
    .await;

    let first_attempt = test_proxy_delay(client, ws, proxy_name).await;
    if first_attempt.is_ok() || upstream_selectors.is_empty() {
        return first_attempt;
    }

    let mut attempted = HashSet::new();
    let mut excluded = HashSet::new();
    excluded.insert(proxy_name.to_string());
    if heal_upstream_selector_group(
        client,
        ws,
        selection_state,
        generation,
        topology,
        &excluded,
        &upstream_selectors,
        group_selections,
        &mut attempted,
    )
    .await
    .is_some()
    {
        return test_proxy_delay(client, ws, proxy_name).await;
    }
    first_attempt
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINIMAL_SUB: &str = r#"
proxies:
  - name: "SG-Test"
    type: ss
    server: 1.2.3.4
    port: 443
    cipher: aes-128-gcm
    password: secret
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - SG-Test
      - DIRECT
rules:
  - MATCH,PROXY
"#;

    #[test]
    fn builds_isolated_probe_config_without_primary_ports_or_tun() {
        let settings = AppSettings::default();
        let (yaml, selectable) = build_probe_config_yaml(
            MINIMAL_SUB,
            &settings,
            &[],
            31234,
            31235,
            "probe-secret",
        )
        .expect("probe yaml");
        let parsed: Value = serde_yaml::from_str(&yaml).unwrap();
        assert_eq!(parsed["mixed-port"].as_u64(), Some(0));
        assert_eq!(parsed["tun"]["enable"].as_bool(), Some(false));
        assert_eq!(parsed["dns"]["enable"].as_bool(), Some(false));
        assert_eq!(
            parsed["external-controller"].as_str(),
            Some("127.0.0.1:31234")
        );
        assert_eq!(parsed["listeners"][0]["port"].as_u64(), Some(31235));
        assert_eq!(parsed["listeners"][0]["proxy"].as_str(), Some(PROBE_GROUP_NAME));
        assert!(selectable.contains("SG-Test"));
        assert!(selectable.contains("PROXY"));
        assert!(parsed.get("rule-providers").is_none());
        assert_eq!(parsed["profile"]["store-selected"].as_bool(), Some(false));
        assert_eq!(parsed["profile"]["store-fake-ip"].as_bool(), Some(false));
        assert_eq!(parsed["geo-auto-update"].as_bool(), Some(false));

        let redacted = sanitize_probe_diag(
            "fatal: proxy vless://alice:s3cr3t@1.2.3.4:443 uuid=12345678-1234-1234-1234-123456789abc token=tok99",
        );
        assert!(!redacted.contains("alice:s3cr3t"));
        assert!(!redacted.contains("12345678-1234-1234-1234-123456789abc"));
        assert!(!redacted.contains("tok99"));
        assert!(redacted.contains("<redacted>"));

        let multi_uri = sanitize_probe_diag(
            "Get \"https://www.gstatic.com/generate_204\": dial tcp: socks5://alice:s3cr3t@1.2.3.4:1080",
        );
        assert!(!multi_uri.contains("alice:s3cr3t"));
        assert!(multi_uri.contains("socks5://<redacted>@1.2.3.4:1080"));

        let two_creds = sanitize_probe_diag(
            "http://u1:p1@a.example -> vless://u2:p2@b.example:443",
        );
        assert!(!two_creds.contains("u1:p1"));
        assert!(!two_creds.contains("u2:p2"));
    }

    #[tokio::test]
    async fn probe_worker_keeps_alive_child_running_and_queries_delays() {
        let tmp = std::env::temp_dir().join(format!("sparklex-probe-e2e-{}", Uuid::new_v4().simple()));
        let work_src = tmp.join("work");
        fs::create_dir_all(&work_src).unwrap();
        fs::write(work_src.join("geoip.metadb"), b"geo-stub").unwrap();
        let mock_bin = crate::mihomo::test_doubles::build_mock_mihomo(
            &tmp,
            "mock-probe-mihomo",
            "v1.19.33-mock",
            false,
        );
        let mut settings = AppSettings::default();
        settings.mihomo_path = Some(mock_bin.to_string_lossy().to_string());

        let worker = ProbeMihomoWorker::default();
        let empty_sel = HashMap::new();
        let delay = worker
            .test_proxy_delay(&tmp, &settings, &[], MINIMAL_SUB, "SG-Test", &empty_sel)
            .await
            .expect("probe worker should stay alive and return delay");
        assert_eq!(delay, 123);

        let group_delays = worker
            .test_group_delay(&tmp, &settings, &[], MINIMAL_SUB, "PROXY", &empty_sel)
            .await
            .expect("group delay should succeed");
        assert_eq!(group_delays.get("SG-Test").copied(), Some(123));
        assert!(tmp.join("probe-work").join("geoip.metadb").is_file());

        let (d1, d2) = tokio::join!(
            worker.test_proxy_delay(&tmp, &settings, &[], MINIMAL_SUB, "SG-Test", &empty_sel),
            worker.test_proxy_delay(&tmp, &settings, &[], MINIMAL_SUB, "SG-Test", &empty_sel),
        );
        assert_eq!(d1.expect("concurrent delay 1"), 123);
        assert_eq!(d2.expect("concurrent delay 2"), 123);

        let ep0 = worker.delay_epoch();
        worker.record_delay(ep0, "p1", "SG-Test", 88);
        worker.record_group_delays(
            ep0,
            "p1",
            &["SG-Test".into(), "JP-Timeout".into(), "DIRECT".into()],
            &group_delays,
        );
        let cached = worker.cached_delays_for_profile("p1");
        assert_eq!(cached.get("SG-Test").copied(), Some(123));
        assert_eq!(cached.get("JP-Timeout").copied(), Some(0));
        assert!(!cached.contains_key("DIRECT"));
        assert!(worker.cached_delays_for_profile("other").is_empty());

        let mut sample_info = ExitIpInfo::default();
        sample_info.ip = "203.0.113.50".to_string();
        if let Ok(mut c) = worker.ippure_cache.lock() {
            c.1.insert(("p1".into(), "SG-Test".into()), (Instant::now(), sample_info));
        }
        assert_eq!(
            worker.cached_ippure_for_profile("p1").get("SG-Test").map(|i| i.ip.as_str()),
            Some("203.0.113.50")
        );
        worker.clear_ippure_cache();
        // Stale epoch writes after clear_ippure_cache() must be ignored
        worker.record_delay(ep0, "p1", "SG-Test", 55);
        assert!(worker.cached_delays_for_profile("p1").is_empty());
        assert!(worker.cached_ippure_for_profile("p1").is_empty());

        worker.stop();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn compute_probe_hash_tracks_runtime_settings_changes() {
        let p = Path::new("mihomo.exe");
        let s1 = AppSettings::default();
        let mut s2 = s1.clone();
        s2.advanced.ipv6 = !s1.advanced.ipv6;
        let mut s3 = s1.clone();
        s3.advanced.unified_delay = !s1.advanced.unified_delay;
        let h1 = compute_probe_hash(p, MINIMAL_SUB, &[], &s1);
        let h2 = compute_probe_hash(p, MINIMAL_SUB, &[], &s2);
        let h3 = compute_probe_hash(p, MINIMAL_SUB, &[], &s3);
        assert_eq!(h1.len(), 64);
        assert_ne!(h1, h2);
        assert_ne!(h1, h3);
    }

    #[test]
    fn strips_untrusted_controller_tunnel_and_auth_keys() {
        let sub = format!(
            "{}\ntunnels:\n  - tcp/127.0.0.1:9999/1.1.1.1:80\nauthentication:\n  - user:pass\nexternal-controller-tls: 0.0.0.0:9099\nexternal-ui: ./ui\n",
            MINIMAL_SUB
        );
        let (yaml, _) = build_probe_config_yaml(&sub, &AppSettings::default(), &[], 31234, 31235, "sec").unwrap();
        let parsed: Value = serde_yaml::from_str(&yaml).unwrap();
        for forbidden in ["tunnels", "authentication", "external-controller-tls", "external-ui"] {
            assert!(parsed.get(forbidden).is_none(), "expected {} removed", forbidden);
        }
    }

    #[test]
    fn extract_probe_topology_and_transitive_dependents_handle_cycles_and_chains() {
        let yaml = r#"
proxies:
  - name: "Direct-A"
    type: ss
    server: 1.1.1.1
    port: 443
    cipher: aes-128-gcm
    password: pw
  - name: "Direct-B"
    type: ss
    server: 2.2.2.2
    port: 443
    cipher: aes-128-gcm
    password: pw
  - name: "Chain-1"
    type: vless
    server: 3.3.3.3
    port: 443
    dialer-proxy: "FirstHop"
  - name: "Chain-2"
    type: vless
    server: 4.4.4.4
    port: 443
    dialer-proxy: "Chain-1"
  - name: "Chain-Parent"
    type: vless
    server: 5.5.5.5
    port: 443
    dialer-proxy: "OuterSel"
  - name: "Cycle-A"
    type: ss
    server: 6.6.6.6
    port: 443
    dialer-proxy: "Cycle-B"
  - name: "Cycle-B"
    type: ss
    server: 7.7.7.7
    port: 443
    dialer-proxy: "Cycle-A"
proxy-groups:
  - name: "FirstHop"
    type: select
    proxies:
      - Direct-A
      - Direct-B
  - name: "OuterSel"
    type: select
    proxies:
      - FirstHop
  - name: "AutoHop"
    type: url-test
    proxies:
      - Direct-A
      - Direct-B
"#;
        let topo = extract_probe_topology_from_yaml(yaml);
        assert_eq!(topo.dialer_map.get("Chain-1").map(String::as_str), Some("FirstHop"));
        assert_eq!(topo.dialer_map.get("Chain-2").map(String::as_str), Some("Chain-1"));
        assert!(topo.concrete_nodes.contains("Direct-A"));
        assert_eq!(topo.groups.get("FirstHop").map(|g| g.group_type.as_str()), Some("select"));

        let deps = collect_transitive_dependents(&topo, "FirstHop");
        assert!(deps.contains("FirstHop"));
        assert!(deps.contains("Chain-1"));
        assert!(deps.contains("Chain-2"));
        assert!(deps.contains("OuterSel"));
        assert!(deps.contains("Chain-Parent"));
        assert!(!deps.contains("Direct-A"));
        assert!(!deps.contains("Direct-B"));

        // Ensure cyclic dialer-proxy walks terminate safely without stack overflow.
        let mut sel = HashMap::new();
        sel.insert("OuterSel".to_string(), "FirstHop".to_string());
        let (_s, _a, _u) =
            collect_upstream_route_plan(&topo, &["Cycle-A".to_string()], &sel, false);
        let cycle_deps = collect_transitive_dependents(&topo, "Cycle-A");
        assert!(cycle_deps.contains("Cycle-A"));
        assert!(cycle_deps.contains("Cycle-B"));
        assert!(!cycle_deps.contains("Direct-A"));
    }

    #[tokio::test]
    async fn mock_controller_replays_first_hop_selection_and_auto_heals_dead_default_for_chained_proxy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener as AsyncTcpListener;

        let listener = AsyncTcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let current_first_hop = Arc::new(Mutex::new("Node-Dead".to_string()));
        let req_log = Arc::new(Mutex::new(Vec::<String>::new()));

        let cur_cl = Arc::clone(&current_first_hop);
        let log_cl = Arc::clone(&req_log);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let cur_inner = Arc::clone(&cur_cl);
                let log_inner = Arc::clone(&log_cl);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = sock.read(&mut buf).await else { return };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let raw_path = parts.next().unwrap_or("");
                    let path = raw_path.split('?').next().unwrap_or("");
                    let body = req.split("\r\n\r\n").nth(1).unwrap_or("");

                    if let Ok(mut logs) = log_inner.lock() {
                        logs.push(format!("{} {}", method, path));
                    }

                    let (status, resp_body) = match (method, path) {
                        ("PUT", "/proxies/FirstHop") => {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
                                if let Some(name) = val.get("name").and_then(|v| v.as_str()) {
                                    if let Ok(mut cur) = cur_inner.lock() {
                                        *cur = name.to_string();
                                    }
                                }
                            }
                            ("204 No Content", "".to_string())
                        }
                        ("GET", "/group/FirstHop/delay") => (
                            "200 OK",
                            r#"{"Node-Dead":0,"Node-Alive":85,"DIRECT":10}"#.to_string(),
                        ),
                        ("GET", "/proxies/Chain-1/delay") => {
                            let cur = cur_inner.lock().map(|c| c.clone()).unwrap_or_default();
                            match cur.as_str() {
                                "Node-B" => ("200 OK", r#"{"delay":142}"#.to_string()),
                                "Node-Alive" => ("200 OK", r#"{"delay":188}"#.to_string()),
                                _ => ("504 Gateway Timeout", r#"{"message":"Timeout"}"#.to_string()),
                            }
                        }
                        _ => ("404 Not Found", r#"{"message":"not found"}"#.to_string()),
                    };

                    let reply = format!(
                        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        resp_body.len(),
                        resp_body
                    );
                    let _ = sock.write_all(reply.as_bytes()).await;
                });
            }
        });

        let yaml = r#"
proxies:
  - name: "Node-Dead"
    type: ss
    server: 1.1.1.1
    port: 443
  - name: "Node-B"
    type: ss
    server: 2.2.2.2
    port: 443
  - name: "Node-Alive"
    type: ss
    server: 3.3.3.3
    port: 443
  - name: "Chain-1"
    type: vless
    server: 4.4.4.4
    port: 443
    dialer-proxy: "FirstHop"
proxy-groups:
  - name: "FirstHop"
    type: select
    proxies:
      - Node-Dead
      - Node-B
      - Node-Alive
      - DIRECT
"#;
        let topo = extract_probe_topology_from_yaml(yaml);
        let client = Client::builder().no_proxy().build().unwrap();
        let ws = worker_settings(&AppSettings::default(), port, "sec");

        // Sub-case 1: explicit selection replays PUT /proxies/FirstHop before probing Chain-1.
        let sel_state_1 = tokio::sync::Mutex::new(WorkerSelectionState {
            generation: 1,
            ..Default::default()
        });
        let mut selections = HashMap::new();
        selections.insert("FirstHop".to_string(), "Node-B".to_string());
        let d_replay = probe_chained_delay_with_first_hop_sync(
            &client,
            &ws,
            &sel_state_1,
            1,
            &topo,
            false,
            "Chain-1",
            &selections,
        )
        .await
        .expect("replayed first-hop chained delay should succeed");
        assert_eq!(d_replay, 142);

        // Sub-case 2: unselected default-dead group auto-heals to fastest non-builtin alive member.
        if let Ok(mut cur) = current_first_hop.lock() {
            *cur = "Node-Dead".to_string();
        }
        if let Ok(mut logs) = req_log.lock() {
            logs.clear();
        }
        let sel_state_2 = tokio::sync::Mutex::new(WorkerSelectionState {
            generation: 2,
            ..Default::default()
        });
        let empty_sel = HashMap::new();
        let d_healed = probe_chained_delay_with_first_hop_sync(
            &client,
            &ws,
            &sel_state_2,
            2,
            &topo,
            false,
            "Chain-1",
            &empty_sel,
        )
        .await
        .expect("auto-healed first-hop chained delay should succeed");
        assert_eq!(d_healed, 188);
        assert_eq!(current_first_hop.lock().unwrap().as_str(), "Node-Alive");
        let logs = req_log.lock().unwrap().clone();
        assert!(logs.iter().any(|l| l == "GET /group/FirstHop/delay"));
        assert!(logs.iter().any(|l| l == "PUT /proxies/FirstHop"));

        // Sub-case 3: explicit selection pointing at a dead node is NOT silently overridden.
        if let Ok(mut cur) = current_first_hop.lock() {
            *cur = "Node-Dead".to_string();
        }
        let mut dead_pin = HashMap::new();
        dead_pin.insert("FirstHop".to_string(), "Node-Dead".to_string());
        let sel_state_3 = tokio::sync::Mutex::new(WorkerSelectionState {
            generation: 3,
            ..Default::default()
        });
        let d_pinned_dead = probe_chained_delay_with_first_hop_sync(
            &client,
            &ws,
            &sel_state_3,
            3,
            &topo,
            false,
            "Chain-1",
            &dead_pin,
        )
        .await;
        assert!(d_pinned_dead.is_err());
        assert_eq!(current_first_hop.lock().unwrap().as_str(), "Node-Dead");

        // Sub-case 4: stale generation caller does NOT downgrade selection_state or wipe gen 2.
        let sel_state_gen = tokio::sync::Mutex::new(WorkerSelectionState {
            generation: 2,
            applied_selections: HashMap::from([("FirstHop".to_string(), "Node-Alive".to_string())]),
            ..Default::default()
        });
        let _ = sync_and_warm_worker_routes(
            &client,
            &ws,
            &sel_state_gen,
            1, // stale gen
            &topo,
            false,
            &["Chain-1".to_string()],
            &selections,
        )
        .await;
        {
            let guard = sel_state_gen.lock().await;
            assert_eq!(guard.generation, 2);
            assert_eq!(
                guard.applied_selections.get("FirstHop").map(String::as_str),
                Some("Node-Alive")
            );
        }

        // Sub-case 5: direct auto-group root does NOT schedule itself into auto_groups_to_warm.
        let auto_yaml = r#"
proxies:
  - name: "A"
    type: ss
    server: 1.1.1.1
    port: 443
  - name: "ChainViaAuto"
    type: ss
    server: 2.2.2.2
    port: 443
    dialer-proxy: "AutoHop"
proxy-groups:
  - name: "AutoHop"
    type: url-test
    proxies:
      - A
"#;
        let auto_topo = extract_probe_topology_from_yaml(auto_yaml);
        assert!(collect_upstream_auto_groups(
            &auto_topo,
            &["AutoHop".to_string()],
            &HashMap::new(),
            false
        )
        .is_empty());
        assert_eq!(
            collect_upstream_auto_groups(
                &auto_topo,
                &["ChainViaAuto".to_string()],
                &HashMap::new(),
                false
            ),
            vec!["AutoHop".to_string()]
        );

        server.abort();
    }

    #[test]
    fn invalidate_nodes_blocks_stale_delay_writes_while_preserving_direct_nodes() {
        let worker = ProbeMihomoWorker::default();
        let ep = worker.delay_epoch();
        let direct_ep = worker.delay_node_epoch("p1", "SG-Direct");
        let chain_ep = worker.delay_node_epoch("p1", "US-Chain");
        let group_eps = worker.delay_node_epochs_for_profile("p1");

        worker.record_delay_with_node_epoch(ep, Some(direct_ep), "p1", "SG-Direct", 70);
        worker.record_delay_with_node_epoch(ep, Some(chain_ep), "p1", "US-Chain", 180);

        let mut drop_set = HashSet::new();
        drop_set.insert("US-Chain".to_string());
        worker.invalidate_nodes("p1", &drop_set);

        // Stale single and group writes for US-Chain must be rejected; SG-Direct stays intact.
        worker.record_delay_with_node_epoch(ep, Some(chain_ep), "p1", "US-Chain", 190);
        let mut group_res = HashMap::new();
        group_res.insert("US-Chain".to_string(), 200);
        group_res.insert("SG-Direct".to_string(), 72);
        worker.record_group_delays_with_node_epochs(
            ep,
            Some(&group_eps),
            "p1",
            &["US-Chain".to_string(), "SG-Direct".to_string()],
            &group_res,
        );
        let cached = worker.cached_delays_for_profile("p1");
        assert_eq!(cached.get("SG-Direct").copied(), Some(72));
        assert!(!cached.contains_key("US-Chain"));
    }

    #[tokio::test]
    async fn test_group_delay_recovers_from_http_504_by_healing_unselected_first_hop() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener as AsyncTcpListener;

        let listener = AsyncTcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let cur_hop = Arc::new(Mutex::new("Dead".to_string()));
        let cur_cl = Arc::clone(&cur_hop);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let cur_inner = Arc::clone(&cur_cl);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = sock.read(&mut buf).await else { return };
                    if n == 0 { return; }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("").split('?').next().unwrap_or("");
                    let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                    let (status, resp_body) = match (method, path) {
                        ("PUT", "/proxies/FirstHop") => {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
                                if let Some(name) = val.get("name").and_then(|v| v.as_str()) {
                                    *cur_inner.lock().unwrap() = name.to_string();
                                }
                            }
                            ("204 No Content", "".to_string())
                        }
                        ("GET", "/group/FirstHop/delay") => {
                            ("200 OK", r#"{"Dead":0,"Alive":60}"#.to_string())
                        }
                        ("GET", "/group/ChainOnly/delay") => {
                            let hop = cur_inner.lock().unwrap().clone();
                            if hop == "Alive" {
                                ("200 OK", r#"{"Chain-1":165}"#.to_string())
                            } else {
                                ("504 Gateway Timeout", r#"{"message":"Timeout"}"#.to_string())
                            }
                        }
                        ("GET", "/group/Mixed/delay") => (
                            "200 OK",
                            r#"{"Direct-1":40,"Chain-Dead":0,"Chain-Ok":0}"#.to_string(),
                        ),
                        ("GET", "/proxies/Chain-Dead/delay") => {
                            ("504 Gateway Timeout", r#"{"message":"Timeout"}"#.to_string())
                        }
                        ("GET", "/proxies/Chain-Ok/delay") => {
                            let hop = cur_inner.lock().unwrap().clone();
                            tokio::time::sleep(Duration::from_millis(60)).await;
                            if hop == "Alive" {
                                ("200 OK", r#"{"delay":177}"#.to_string())
                            } else {
                                ("504 Gateway Timeout", r#"{"message":"Timeout"}"#.to_string())
                            }
                        }
                        _ => ("404 Not Found", r#"{"message":"not found"}"#.to_string()),
                    };
                    let reply = format!(
                        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        resp_body.len(),
                        resp_body
                    );
                    let _ = sock.write_all(reply.as_bytes()).await;
                });
            }
        });

        let yaml = r#"
proxies:
  - name: "Dead"
    type: ss
    server: 1.1.1.1
    port: 443
  - name: "Alive"
    type: ss
    server: 2.2.2.2
    port: 443
  - name: "Direct-1"
    type: ss
    server: 5.5.5.5
    port: 443
  - name: "Chain-1"
    type: vless
    server: 3.3.3.3
    port: 443
    dialer-proxy: "FirstHop"
  - name: "Chain-Dead"
    type: vless
    server: 6.6.6.6
    port: 443
    dialer-proxy: "FirstHop"
  - name: "Chain-Ok"
    type: vless
    server: 7.7.7.7
    port: 443
    dialer-proxy: "FirstHop"
proxy-groups:
  - name: "FirstHop"
    type: select
    proxies:
      - Dead
      - Alive
  - name: "ChainOnly"
    type: select
    proxies:
      - Chain-1
  - name: "Mixed"
    type: select
    proxies:
      - Direct-1
      - Chain-Dead
      - Chain-Ok
"#;
        let topo = extract_probe_topology_from_yaml(yaml);
        assert!(!topo.has_providers);
        let client = Client::builder().no_proxy().build().unwrap();
        let ws = worker_settings(&AppSettings::default(), port, "sec");
        let empty = HashMap::new();

        // Case A: all-chained group returns HTTP 504 -> probe_group_delay_with_first_hop_sync heals & retries.
        let sel_state_a = tokio::sync::Mutex::new(WorkerSelectionState {
            generation: 1,
            ..Default::default()
        });
        let recovered = probe_group_delay_with_first_hop_sync(
            &client,
            &ws,
            &sel_state_a,
            1,
            &topo,
            false,
            "ChainOnly",
            &empty,
        )
        .await
        .expect("HTTP 504 all-chained group should recover via auto-heal");
        assert_eq!(recovered.get("Chain-1").copied(), Some(165));

        // Case B: mixed Ok(map) group where Chain-Dead returns 504 BEFORE Chain-Ok succeeds (drains full JoinSet).
        *cur_hop.lock().unwrap() = "Dead".to_string();
        let sel_state_b = tokio::sync::Mutex::new(WorkerSelectionState {
            generation: 2,
            ..Default::default()
        });
        let mixed = probe_group_delay_with_first_hop_sync(
            &client,
            &ws,
            &sel_state_b,
            2,
            &topo,
            false,
            "Mixed",
            &empty,
        )
        .await
        .expect("mixed group retry must drain entire JoinSet");
        assert_eq!(mixed.get("Direct-1").copied(), Some(40));
        assert_eq!(mixed.get("Chain-Dead").copied(), Some(0));
        assert_eq!(mixed.get("Chain-Ok").copied(), Some(177));
        server.abort();
    }
}
