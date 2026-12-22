use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;

use crate::models::{
    AppProxyRule, AppSettings, ChainedProxyRule, EngineMode, LinkAggregationConfig, MatchKind,
    OverlayMeshConfig, ParsedRuleRow, ProxiesSnapshot, ProxyGroupView, ProxyNodeDetail,
    ProxyPoolConfig, RouteTarget, UserRuleOverride, WinDivertListenerPlan,
};
use crate::multipath_mux::{
    is_forbidden_mux_proxy_target, MUX_LEG_LISTENER_PREFIX, MUX_OUTBOUND_NAME,
};
use crate::overlay_mesh::{
    mesh_domain_to_suffix, parse_strict_cidr, preview_overlay_yaml_rules, OVERLAY_OUTBOUND_NAME,
};
use crate::rate_limiter::RateLimitPorts;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YamlInspectSummary {
    pub proxy_count: usize,
    pub group_count: usize,
    pub chained_count: usize,
    pub rule_count: usize,
    pub provider_count: usize,
}

#[derive(Debug, Clone)]
pub struct SynthesizedOutput {
    pub yaml_text: String,
    pub listener_plans: Vec<WinDivertListenerPlan>,
    pub mux_leg_ports: HashMap<String, u16>,
    pub summary: YamlInspectSummary,
}

fn s(v: &str) -> Value {
    Value::String(v.to_string())
}

fn get_map_mut<'a>(root: &'a mut Mapping, key: &str) -> &'a mut Mapping {
    let k = s(key);
    if !root.contains_key(&k) || !root.get(&k).map(|v| v.is_mapping()).unwrap_or(false) {
        root.insert(k.clone(), Value::Mapping(Mapping::new()));
    }
    root.get_mut(&k)
        .and_then(|v| v.as_mapping_mut())
        .expect("mapping just ensured")
}

fn get_seq_or_empty(root: &Mapping, key: &str) -> Vec<Value> {
    root.get(&s(key))
        .and_then(|v| v.as_sequence())
        .cloned()
        .unwrap_or_default()
}

pub fn validate_rule_token(label: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{} 不能为空", label));
    }
    if trimmed
        .chars()
        .any(|c| matches!(c, ',' | '\r' | '\n' | '\0') || c.is_control())
    {
        return Err(format!(
            "{} 包含非法字符（不允许逗号、换行或控制字符）: {}",
            label, trimmed
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_app_rule_inputs(rule: &AppProxyRule) -> Result<(), String> {
    let has_exe = rule
        .exe_path
        .as_deref()
        .map(|p| !p.trim().is_empty())
        .unwrap_or(false);
    if rule.match_kind == MatchKind::ProcessName || !has_exe {
        validate_rule_token("进程匹配值", &rule.match_value)?;
    }
    if let Some(ref exe) = rule.exe_path {
        if !exe.trim().is_empty() {
            validate_rule_token("可执行文件路径", exe)?;
        }
    }
    match &rule.target {
        RouteTarget::ProxyGroup { group } => {
            validate_rule_token("目标代理组", group)?;
        }
        RouteTarget::ProxyNode { group, node } => {
            validate_rule_token("目标代理组", group)?;
            validate_rule_token("目标节点", node)?;
        }
        RouteTarget::ChainedProxy { chain_id } => {
            validate_rule_token("链式代理 ID", chain_id)?;
        }
        RouteTarget::Direct | RouteTarget::Reject | RouteTarget::FollowRules => {}
    }
    Ok(())
}

fn collect_reserved_ports(root: &Mapping, settings: &AppSettings) -> HashSet<u16> {
    let mut reserved = HashSet::from([
        settings.mixed_port,
        settings.controller_port,
        7890,
        7891,
        7897,
    ]);
    if settings.effective_system_proxy_mode() == "pac" && settings.pac_port >= 1024 {
        reserved.insert(settings.pac_port);
    }
    for key in ["port", "socks-port", "redir-port", "tproxy-port", "mixed-port"] {
        if let Some(p) = root.get(&s(key)).and_then(|v| v.as_u64()) {
            if let Ok(port) = u16::try_from(p) {
                if port > 0 {
                    reserved.insert(port);
                }
            }
        }
    }
    reserved
}

fn allocate_listener_port(preferred_start: u16, reserved: &mut HashSet<u16>) -> Result<u16, String> {
    let start = preferred_start.max(1024);
    for port in (start..=u16::MAX).chain(1024..start) {
        if reserved.insert(port) {
            return Ok(port);
        }
    }
    Err("可用本地监听端口已耗尽".to_string())
}

pub fn inspect_clash_yaml(raw_yaml: &str) -> Result<YamlInspectSummary, String> {
    let parsed: Value =
        serde_yaml::from_str(raw_yaml).map_err(|e| format!("YAML 解析失败: {}", e))?;
    let map = parsed
        .as_mapping()
        .ok_or_else(|| "订阅根节点必须是 YAML Mapping 对象".to_string())?;

    let proxies = get_seq_or_empty(map, "proxies");
    let groups = get_seq_or_empty(map, "proxy-groups");
    let rules = get_seq_or_empty(map, "rules");
    let providers = map
        .get(&s("proxy-providers"))
        .and_then(|v| v.as_mapping())
        .map(|m| m.len())
        .unwrap_or(0);

    let chained_count = proxies
        .iter()
        .filter(|p| {
            p.as_mapping()
                .and_then(|m| m.get(&s("dialer-proxy")))
                .and_then(|v| v.as_str())
                .map(|str_v| !str_v.trim().is_empty())
                .unwrap_or(false)
        })
        .count();

    if proxies.is_empty() && providers == 0 && groups.is_empty() {
        return Err("订阅中未检测到任何 proxies、proxy-providers 或 proxy-groups".to_string());
    }

    Ok(YamlInspectSummary {
        proxy_count: proxies.len(),
        group_count: groups.len(),
        chained_count,
        rule_count: rules.len(),
        provider_count: providers,
    })
}

pub const ALLOWED_USER_RULE_TYPES: &[&str] = &[
    "DOMAIN",
    "DOMAIN-SUFFIX",
    "DOMAIN-KEYWORD",
    "DOMAIN-REGEX",
    "IP-CIDR",
    "IP-CIDR6",
    "GEOIP",
    "GEOSITE",
    "PROCESS-NAME",
    "PROCESS-PATH",
    "SRC-IP-CIDR",
    "DST-PORT",
    "SRC-PORT",
    "NETWORK",
    "MATCH",
];

fn supports_no_resolve(rule_type: &str) -> bool {
    matches!(
        rule_type,
        "IP-CIDR" | "IP-CIDR6" | "SRC-IP-CIDR" | "GEOIP"
    )
}

pub fn validate_user_rule_override(rule: &UserRuleOverride) -> Result<String, String> {
    let rtype = rule.rule_type.trim().to_ascii_uppercase();
    if !ALLOWED_USER_RULE_TYPES.contains(&rtype.as_str()) {
        return Err(format!("不支持的规则类型: {}", rule.rule_type));
    }
    if rule.enabled {
        let target = validate_rule_token("分流出口", &rule.target)?;
        if rtype == "MATCH" {
            return Ok(format!("MATCH,{}", target));
        }
        let payload = validate_rule_token("规则匹配内容", &rule.payload)?;
        if rule.no_resolve && supports_no_resolve(&rtype) {
            Ok(format!("{},{},{},no-resolve", rtype, payload, target))
        } else {
            Ok(format!("{},{},{}", rtype, payload, target))
        }
    } else {
        if !rule.payload.trim().is_empty() {
            let _ = validate_rule_token("规则匹配内容", &rule.payload)?;
        }
        if !rule.target.trim().is_empty() {
            let _ = validate_rule_token("分流出口", &rule.target)?;
        }
        Ok(String::new())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPrivateLanTarget {
    pub is_v6: bool,
    pub cidr: String,
    pub port: Option<u16>,
}

pub fn parse_private_lan_target(raw: &str) -> Option<ParsedPrivateLanTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || matches!(c, ',' | '(' | ')' | ' '))
    {
        return None;
    }

    let (addr_and_prefix, port) = if let Some(rest) = trimmed.strip_prefix('[') {
        let (inside, after) = rest.split_once(']')?;
        let port = if after.is_empty() {
            None
        } else {
            let p_str = after.strip_prefix(':')?;
            if p_str.is_empty() || !p_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let p = p_str.parse::<u16>().ok()?;
            if p == 0 {
                return None;
            }
            Some(p)
        };
        (inside, port)
    } else if trimmed.matches(':').count() == 1 {
        let (left, right) = trimmed.split_once(':')?;
        if right.is_empty() || !right.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let p = right.parse::<u16>().ok()?;
        if p == 0 {
            return None;
        }
        (left, Some(p))
    } else {
        (trimmed, None)
    };

    let (ip_str, prefix_opt) = match addr_and_prefix.split_once('/') {
        Some((ip_s, p_s)) => {
            if p_s.is_empty() || p_s.contains('/') || !p_s.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let p = p_s.parse::<u8>().ok()?;
            (ip_s.trim(), Some(p))
        }
        None => (addr_and_prefix.trim(), None),
    };

    let ip: IpAddr = ip_str.parse().ok()?;
    match ip {
        IpAddr::V4(v4) => {
            let prefix = prefix_opt.unwrap_or(32);
            if prefix > 32 {
                return None;
            }
            let [a, b, _, _] = v4.octets();
            let valid_private = (a == 10 && prefix >= 8)
                || (a == 172 && (16..=31).contains(&b) && prefix >= 12)
                || (a == 192 && b == 168 && prefix >= 16)
                || (a == 169 && b == 254 && prefix >= 16);
            if !valid_private {
                return None;
            }
            Some(ParsedPrivateLanTarget {
                is_v6: false,
                cidr: format!("{}/{}", v4, prefix),
                port,
            })
        }
        IpAddr::V6(v6) => {
            let prefix = prefix_opt.unwrap_or(128);
            if prefix > 128 {
                return None;
            }
            let seg0 = v6.segments()[0];
            // fc00::/7 Unique Local (prefix >= 7), fe80::/10 Link-Local (prefix >= 10)
            let valid_private = ((seg0 & 0xfe00) == 0xfc00 && prefix >= 7)
                || ((seg0 & 0xffc0) == 0xfe80 && prefix >= 10);
            if !valid_private {
                return None;
            }
            Some(ParsedPrivateLanTarget {
                is_v6: true,
                cidr: format!("{}/{}", v6, prefix),
                port,
            })
        }
    }
}

pub fn is_valid_private_lan_target(raw: &str) -> bool {
    parse_private_lan_target(raw).is_some()
}

fn sanitize_untrusted_subscription_yaml(root: &mut Mapping) {
    for key in [
        "port",
        "socks-port",
        "redir-port",
        "tproxy-port",
        "tunnels",
        "external-controller-tls",
        "external-controller-unix",
        "external-controller-pipe",
        "external-controller-cors",
        "external-ui",
        "external-ui-name",
        "external-ui-url",
        "authentication",
        "skip-auth-prefixes",
    ] {
        root.remove(&s(key));
    }
    for (section, fallback_dir) in [
        ("proxy-providers", "providers"),
        ("rule-providers", "ruleset"),
    ] {
        let Some(Value::Mapping(map)) = root.get_mut(&s(section)) else {
            continue;
        };
        let mut used_safe_names: HashSet<String> = HashSet::new();
        let fallback_dir_lower = fallback_dir.to_ascii_lowercase();
        let is_unsafe_path = |trimmed: &str| -> bool {
            let has_ctrl = trimmed.chars().any(|c| c.is_control() || c == '\0');
            let is_abs = trimmed.starts_with('/')
                || trimmed.starts_with('\\')
                || (trimmed.len() >= 2
                    && trimmed.as_bytes()[0].is_ascii_alphabetic()
                    && trimmed.as_bytes()[1] == b':');
            let has_ads_colon = trimmed.contains(':');
            let has_parent = trimmed.split(['/', '\\']).any(|seg| seg == "..");
            has_ctrl || is_abs || has_ads_colon || has_parent
        };
        for (_k, entry) in map.iter() {
            let Some(em) = entry.as_mapping() else {
                continue;
            };
            let Some(raw_path) = em.get(&s("path")).and_then(|v| v.as_str()) else {
                continue;
            };
            let trimmed = raw_path.trim();
            if is_unsafe_path(trimmed) {
                continue;
            }
            let norm_segs: Vec<String> = trimmed
                .split(['/', '\\'])
                .filter(|seg| !seg.is_empty() && *seg != ".")
                .map(|seg| seg.to_ascii_lowercase())
                .collect();
            if norm_segs.len() == 2 && norm_segs[0] == fallback_dir_lower {
                let rel_file = &norm_segs[1];
                let stem = rel_file
                    .rsplit_once('.')
                    .map(|(st, _)| st)
                    .unwrap_or(rel_file);
                if !stem.is_empty() {
                    used_safe_names.insert(stem.to_string());
                }
            }
        }
        for (k, entry) in map.iter_mut() {
            let Some(em) = entry.as_mapping_mut() else {
                continue;
            };
            let Some(raw_path) = em.get(&s("path")).and_then(|v| v.as_str()) else {
                continue;
            };
            let trimmed = raw_path.trim();
            if is_unsafe_path(trimmed) {
                let raw_name = k.as_str().unwrap_or("provider");
                let mut safe_name: String = raw_name
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                            c
                        } else {
                            '_'
                        }
                    })
                    .collect();
                if safe_name.is_empty() {
                    safe_name = "provider".to_string();
                }
                let base_safe = safe_name.clone();
                let mut suffix = 1usize;
                while !used_safe_names.insert(safe_name.to_ascii_lowercase()) {
                    suffix += 1;
                    safe_name = format!("{}_{}", base_safe, suffix);
                }
                let ext = if section == "rule-providers" {
                    "list"
                } else {
                    "yaml"
                };
                em.insert(
                    s("path"),
                    s(&format!("./{}/{}.{}", fallback_dir, safe_name, ext)),
                );
            }
        }
    }
    if let Some(geox_val) = root.get_mut(&s("geox-url")) {
        if let Some(geox_map) = geox_val.as_mapping_mut() {
            geox_map.retain(|_, v| {
                v.as_str()
                    .map(str::trim)
                    .is_some_and(|raw| crate::egress_probe::validate_custom_probe_url(raw).is_ok())
            });
        } else {
            root.remove(&s("geox-url"));
        }
    }
    if root
        .get(&s("geox-url"))
        .and_then(|v| v.as_mapping())
        .is_some_and(|m| m.is_empty())
    {
        root.remove(&s("geox-url"));
    }
}

pub fn is_info_only_group_name(name: &str) -> bool {
    let trimmed = name.trim();
    let lower = trimmed.to_ascii_lowercase();
    lower.contains("account info")
        || lower.contains("subscription info")
        || [
            "账号信息",
            "账户信息",
            "订阅信息",
            "套餐信息",
            "剩余流量",
            "流量信息",
            "到期时间",
            "机场信息",
        ]
        .iter()
        .any(|kw| trimmed.contains(kw))
}

fn is_info_member_label(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("expire")
        || lower.contains("traffic")
        || lower.contains("remaining")
        || ["剩余", "到期", "过期", "重置", "更新于", "套餐", "官网", "流量"]
            .iter()
            .any(|kw| name.contains(kw))
}

fn is_info_only_group_mapping(gm: &Mapping, proxy_types: &HashMap<String, String>) -> bool {
    let gname = gm
        .get(&s("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if is_info_only_group_name(gname) {
        return true;
    }
    let members = get_seq_or_empty(gm, "proxies");
    if members.is_empty() {
        return false;
    }
    let non_builtins: Vec<&str> = members
        .iter()
        .filter_map(|v| v.as_str())
        .filter(|m| {
            let up = m.trim().to_ascii_uppercase();
            !matches!(
                up.as_str(),
                "DIRECT" | "REJECT" | "PASS" | "COMPATIBLE" | "REJECT-DROP"
            )
        })
        .collect();
    if non_builtins.is_empty() {
        return true;
    }
    non_builtins.iter().all(|m| {
        if is_info_member_label(m) {
            return true;
        }
        proxy_types
            .get(*m)
            .map(|t| matches!(t.as_str(), "direct" | "reject" | "compatible" | "reject-drop"))
            .unwrap_or(false)
    })
}

pub fn is_info_only_proxy_group_view(
    group: &ProxyGroupView,
    nodes: &HashMap<String, ProxyNodeDetail>,
) -> bool {
    if is_info_only_group_name(&group.name) {
        return true;
    }
    if group.all.is_empty() {
        return false;
    }
    let non_builtins: Vec<&str> = group
        .all
        .iter()
        .map(String::as_str)
        .filter(|m| {
            let up = m.trim().to_ascii_uppercase();
            !matches!(
                up.as_str(),
                "DIRECT" | "REJECT" | "PASS" | "COMPATIBLE" | "REJECT-DROP"
            )
        })
        .collect();
    if non_builtins.is_empty() {
        return true;
    }
    non_builtins.iter().all(|m| {
        if is_info_member_label(m) {
            return true;
        }
        nodes
            .get(*m)
            .map(|n| {
                matches!(
                    n.proxy_type.trim().to_ascii_lowercase().as_str(),
                    "direct" | "reject" | "compatible" | "reject-drop"
                )
            })
            .unwrap_or(false)
    })
}

fn collect_declared_outbounds(
    proxies: &[Value],
    groups: &[Value],
    custom_default_group: &str,
) -> (HashSet<String>, String) {
    let mut valid = HashSet::new();
    let mut non_builtin_targets = HashSet::new();
    let mut proxy_types: HashMap<String, String> = HashMap::new();
    for builtin in [
        "DIRECT",
        "REJECT",
        "PASS",
        "COMPATIBLE",
        "REJECT-DROP",
        "GLOBAL",
    ] {
        valid.insert(builtin.to_string());
    }
    for p in proxies {
        if let Some(m) = p.as_mapping() {
            if let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) {
                valid.insert(name.to_string());
                non_builtin_targets.insert(name.to_string());
                let ptype = m
                    .get(&s("type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if !ptype.is_empty() {
                    proxy_types.insert(name.to_string(), ptype);
                }
            }
        }
    }
    let mut preferred_named_select: Option<String> = None;
    let mut routable_select_group: Option<String> = None;
    let mut any_select_group: Option<String> = None;
    let mut first_routable_group: Option<String> = None;
    let mut first_group: Option<String> = None;
    for g in groups {
        if let Some(gm) = g.as_mapping() {
            if let Some(name) = gm.get(&s("name")).and_then(|v| v.as_str()) {
                valid.insert(name.to_string());
                if name != "GLOBAL" {
                    non_builtin_targets.insert(name.to_string());
                    let is_info = is_info_only_group_mapping(gm, &proxy_types);
                    if first_group.is_none() {
                        first_group = Some(name.to_string());
                    }
                    if !is_info && first_routable_group.is_none() {
                        first_routable_group = Some(name.to_string());
                    }
                    let gtype = gm
                        .get(&s("type"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if gtype == "select" || gtype.is_empty() {
                        if any_select_group.is_none() {
                            any_select_group = Some(name.to_string());
                        }
                        if !is_info {
                            if routable_select_group.is_none() {
                                routable_select_group = Some(name.to_string());
                            }
                            let trimmed_name = name.trim();
                            let lower_name = trimmed_name.to_ascii_lowercase();
                            if preferred_named_select.is_none()
                                && (lower_name == "proxy"
                                    || lower_name == "select"
                                    || matches!(
                                        trimmed_name,
                                        "节点选择" | "默认代理" | "主代理" | "手动选择"
                                    ))
                            {
                                preferred_named_select = Some(name.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    let trimmed_custom = custom_default_group.trim();
    let resolved_default =
        if !trimmed_custom.is_empty() && non_builtin_targets.contains(trimmed_custom) {
            trimmed_custom.to_string()
        } else {
            preferred_named_select
                .or(routable_select_group)
                .or(first_routable_group)
                .or(any_select_group)
                .or(first_group)
                .unwrap_or_else(|| "PROXY".to_string())
        };
    (valid, resolved_default)
}

fn remap_target_outbound(
    raw_target: &str,
    valid_outbounds: &HashSet<String>,
    default_group: &str,
    has_profile_topology: bool,
) -> String {
    let trimmed = raw_target.trim();
    let upper = trimmed.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "DIRECT" | "REJECT" | "PASS" | "COMPATIBLE" | "REJECT-DROP" | "GLOBAL"
    ) {
        return upper;
    }
    if upper == "PROXY" && valid_outbounds.contains("PROXY") {
        return "PROXY".to_string();
    }
    if !has_profile_topology || valid_outbounds.contains(trimmed) {
        return trimmed.to_string();
    }
    default_group.to_string()
}

pub fn build_runtime_yaml(
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
) -> Result<SynthesizedOutput, String> {
    build_runtime_yaml_with_overrides(raw_yaml, settings, chains, app_rules, &[])
}

pub fn build_runtime_yaml_with_overrides(
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    user_rules: &[UserRuleOverride],
) -> Result<SynthesizedOutput, String> {
    build_runtime_yaml_full(
        raw_yaml,
        settings,
        chains,
        app_rules,
        user_rules,
        &HashMap::new(),
        None,
    )
}

pub fn resolve_app_rule_outbounds(
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let root: Mapping = match raw_yaml {
        Some(text) if !text.trim().is_empty() => serde_yaml::from_str::<Value>(text)
            .ok()
            .and_then(|v| v.as_mapping().cloned())
            .unwrap_or_default(),
        _ => Mapping::new(),
    };
    let mut proxies = get_seq_or_empty(&root, "proxies");
    let mut proxy_by_name: HashMap<String, Mapping> = HashMap::new();
    let mut existing_names: HashSet<String> = HashSet::new();
    for p in &proxies {
        if let Some(m) = p.as_mapping() {
            if let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) {
                proxy_by_name.insert(name.to_string(), m.clone());
                existing_names.insert(name.to_string());
            }
        }
    }
    let mut chain_name_by_id: HashMap<String, String> = HashMap::new();
    for chain in chains.iter().filter(|c| c.enabled) {
        if let Some(base_node) = proxy_by_name.get(&chain.landing_node) {
            let mut cloned = base_node.clone();
            let final_name = resolve_synthesized_chain_name(&chain.name, &existing_names);
            cloned.insert(s("name"), s(&final_name));
            existing_names.insert(final_name.clone());
            proxies.push(Value::Mapping(cloned));
            chain_name_by_id.insert(chain.id.clone(), final_name);
        }
    }
    let groups = get_seq_or_empty(&root, "proxy-groups");
    let has_profile_topology = !proxies.is_empty() || !groups.is_empty();
    let (valid_outbounds, default_group_name) =
        collect_declared_outbounds(&proxies, &groups, &settings.app_default_proxy_group);
    let app_mode = match settings.app_split_mode.trim().to_ascii_lowercase().as_str() {
        "whitelist" => "whitelist",
        "blacklist" => "blacklist",
        _ => "auto",
    };
    for rule in app_rules.iter().filter(|r| r.enabled) {
        let raw_outbound = if app_mode == "blacklist" {
            Some("DIRECT".to_string())
        } else {
            match &rule.target {
                RouteTarget::Direct => Some("DIRECT".to_string()),
                RouteTarget::Reject => Some("REJECT".to_string()),
                RouteTarget::FollowRules => {
                    if app_mode == "whitelist" {
                        Some(default_group_name.clone())
                    } else {
                        None
                    }
                }
                RouteTarget::ProxyGroup { group } => Some(group.clone()),
                RouteTarget::ProxyNode { group: _, node } => Some(node.clone()),
                RouteTarget::ChainedProxy { chain_id } => chain_name_by_id
                    .get(chain_id)
                    .cloned()
                    .or_else(|| Some(default_group_name.clone())),
            }
        };
        if let Some(tok) = raw_outbound {
            let mapped = remap_target_outbound(&tok, &valid_outbounds, &default_group_name, has_profile_topology);
            out.insert(rule.id.clone(), mapped);
        }
    }
    out
}

pub fn build_runtime_yaml_full(
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    user_rules: &[UserRuleOverride],
    rate_bindings: &HashMap<String, RateLimitPorts>,
    pool_cfg: Option<&ProxyPoolConfig>,
) -> Result<SynthesizedOutput, String> {
    build_runtime_yaml_with_extensions(
        raw_yaml,
        settings,
        chains,
        app_rules,
        user_rules,
        rate_bindings,
        pool_cfg,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_runtime_yaml_with_extensions(
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    user_rules: &[UserRuleOverride],
    rate_bindings: &HashMap<String, RateLimitPorts>,
    pool_cfg: Option<&ProxyPoolConfig>,
    mux_cfg: Option<&LinkAggregationConfig>,
    overlay_cfg: Option<&OverlayMeshConfig>,
) -> Result<SynthesizedOutput, String> {
    let mut root: Mapping = match raw_yaml {
        Some(text) if !text.trim().is_empty() => {
            let val: Value =
                serde_yaml::from_str(text).map_err(|e| format!("原订阅 YAML 解析失败: {}", e))?;
            val.as_mapping()
                .cloned()
                .ok_or_else(|| "原订阅根节点必须是 YAML 对象".to_string())?
        }
        _ => Mapping::new(),
    };

    sanitize_untrusted_subscription_yaml(&mut root);

    // Core controller & isolated listening ports (never hijack user's 7890 by default)
    let adv = &settings.advanced;
    root.insert(s("mixed-port"), Value::Number(settings.mixed_port.into()));
    root.insert(s("allow-lan"), Value::Bool(adv.allow_lan));
    root.insert(s("ipv6"), Value::Bool(adv.ipv6));
    root.insert(s("unified-delay"), Value::Bool(adv.unified_delay));
    root.insert(s("tcp-concurrent"), Value::Bool(adv.tcp_concurrent));
    root.insert(s("mode"), s(&settings.proxy_mode));
    let log_level = match adv.log_level.trim().to_ascii_lowercase().as_str() {
        "silent" | "error" | "warning" | "info" | "debug" => adv.log_level.trim().to_ascii_lowercase(),
        _ => "info".to_string(),
    };
    root.insert(s("log-level"), s(&log_level));
    let find_process_mode = match adv.find_process_mode.trim().to_ascii_lowercase().as_str() {
        "always" | "strict" | "off" => adv.find_process_mode.trim().to_ascii_lowercase(),
        _ => "always".to_string(),
    };
    root.insert(s("find-process-mode"), s(&find_process_mode));
    root.insert(
        s("external-controller"),
        s(&format!("127.0.0.1:{}", settings.controller_port)),
    );
    if !settings.controller_secret.trim().is_empty() {
        root.insert(s("secret"), s(settings.controller_secret.trim()));
    } else {
        root.remove(&s("secret"));
    }

    // Protocol Sniffer control
    let sniffer_map = get_map_mut(&mut root, "sniffer");
    sniffer_map.insert(s("enable"), Value::Bool(adv.sniffer_enabled));

    // GeoData / GeoX-URL settings (preserve subscription geox-url entries left blank by user)
    root.insert(s("geodata-mode"), Value::Bool(adv.geodata_mode));
    let geodata_loader = if adv.geodata_loader.trim().eq_ignore_ascii_case("memconservative") {
        "memconservative"
    } else {
        "standard"
    };
    root.insert(s("geodata-loader"), s(geodata_loader));
    root.insert(s("geo-auto-update"), Value::Bool(adv.geo_auto_update));
    let geo_interval = if adv.geo_update_interval_hours == 0 {
        24u16
    } else {
        adv.geo_update_interval_hours.clamp(1, 720)
    };
    root.insert(s("geo-update-interval"), Value::Number(geo_interval.into()));
    let geox_entries: [(&str, &str); 4] = [
        ("geoip", adv.geox_geoip_url.trim()),
        ("geosite", adv.geox_geosite_url.trim()),
        ("mmdb", adv.geox_mmdb_url.trim()),
        ("asn", adv.geox_asn_url.trim()),
    ];
    let mut validated_geox: Vec<(&str, String)> = Vec::new();
    for (k, raw_url) in geox_entries {
        if !raw_url.is_empty() {
            let safe = crate::egress_probe::validate_custom_probe_url(raw_url)
                .map_err(|e| format!("geox-url.{} 无效: {}", k, e))?;
            validated_geox.push((k, safe));
        }
    }
    if !validated_geox.is_empty() {
        let geox_map = get_map_mut(&mut root, "geox-url");
        for (k, safe) in validated_geox {
            geox_map.insert(s(k), s(&safe));
        }
    }

    // Preserve profile field so Mihomo remembers group selections safely
    let profile_map = get_map_mut(&mut root, "profile");
    profile_map.insert(s("store-selected"), Value::Bool(true));

    // Safe DNS baseline: default real-ip (redir-host) + DNS override protection cleanup
    let dns_map = get_map_mut(&mut root, "dns");
    if settings.dns_override_protection || !dns_map.contains_key(&s("enable")) {
        dns_map.insert(s("enable"), Value::Bool(true));
    }
    dns_map.insert(s("ipv6"), Value::Bool(adv.ipv6));
    if settings.dns_override_protection || !dns_map.contains_key(&s("enhanced-mode")) {
        let mode_str = if settings.dns_enhanced_mode == "fake-ip" {
            "fake-ip"
        } else {
            "redir-host"
        };
        dns_map.insert(s("enhanced-mode"), s(mode_str));
    }
    if settings.dns_override_protection {
        if settings.dns_enhanced_mode != "fake-ip" {
            for key in ["fake-ip-range", "fake-ip-filter", "fake-ip-filter-mode"] {
                dns_map.remove(&s(key));
            }
        }
        if !settings.custom_nameservers.is_empty() {
            let trimmed_ns: Vec<&str> = settings
                .custom_nameservers
                .iter()
                .map(|x| x.trim())
                .filter(|x| !x.is_empty())
                .collect();
            if !trimmed_ns.is_empty() {
                let ns_seq: Vec<Value> = trimmed_ns.iter().map(|x| s(x)).collect();
                dns_map.insert(s("nameserver"), Value::Sequence(ns_seq));

                // Clear subscription DNS hijackers that bypass `nameserver`
                for key in [
                    "fallback",
                    "fallback-filter",
                    "proxy-server-nameserver",
                    "direct-nameserver",
                    "nameserver-policy",
                    "respect-rules",
                ] {
                    dns_map.remove(&s(key));
                }

                let has_encrypted_ns = trimmed_ns.iter().any(|x| x.parse::<IpAddr>().is_err());
                let plain_ip_ns: Vec<Value> = trimmed_ns
                    .iter()
                    .filter(|x| x.parse::<IpAddr>().is_ok())
                    .map(|x| s(x))
                    .collect();
                if has_encrypted_ns && !plain_ip_ns.is_empty() {
                    dns_map.insert(s("default-nameserver"), Value::Sequence(plain_ip_ns));
                } else {
                    dns_map.remove(&s("default-nameserver"));
                }
            }
        }
    }

    // Overlay Mesh DNS coexistence (applied AFTER dns_override_protection cleanup so rules survive).
    let active_overlay = overlay_cfg.filter(|o| o.enabled);
    if let Some(ov) = active_overlay {
        let dns_map = get_map_mut(&mut root, "dns");
        let is_fake_ip = dns_map
            .get(&s("enhanced-mode"))
            .and_then(|v| v.as_str())
            .is_some_and(|m| m.eq_ignore_ascii_case("fake-ip"));
        if is_fake_ip || dns_map.contains_key(&s("fake-ip-filter")) {
            let mut filters = dns_map
                .get(&s("fake-ip-filter"))
                .and_then(|v| v.as_sequence())
                .cloned()
                .unwrap_or_default();
            for dom in &ov.mesh_domains {
                if let Some(suf) = mesh_domain_to_suffix(dom) {
                    let pat = format!("+.{}", suf);
                    if !filters.iter().any(|v| v.as_str().is_some_and(|x| x.eq_ignore_ascii_case(&pat))) {
                        filters.push(s(&pat));
                    }
                }
            }
            if !filters.is_empty() {
                dns_map.insert(s("fake-ip-filter"), Value::Sequence(filters));
            }
        }
        let ts_dns = ov.tailscale_dns_server.trim();
        let has_ts_dom = ov
            .mesh_domains
            .iter()
            .any(|d| mesh_domain_to_suffix(d).is_some_and(|s| s == "ts.net" || s.ends_with(".ts.net")));
        if has_ts_dom && ts_dns.parse::<IpAddr>().is_ok() {
            let policy_key = s("nameserver-policy");
            if !dns_map.contains_key(&policy_key)
                || !dns_map.get(&policy_key).map(|v| v.is_mapping()).unwrap_or(false)
            {
                dns_map.insert(policy_key.clone(), Value::Mapping(Mapping::new()));
            }
            if let Some(pmap) = dns_map.get_mut(&policy_key).and_then(|v| v.as_mapping_mut()) {
                pmap.insert(s("+.ts.net"), s(ts_dns));
            }
        }
    }

    // Tun mode (strictly controlled; off by default; complete OnDemandTun settings when active)
    let tun_map = get_map_mut(&mut root, "tun");
    let effective_tun = settings.tun_enabled || settings.engine_mode == EngineMode::OnDemandTun;
    tun_map.insert(s("enable"), Value::Bool(effective_tun));
    let tun_stack = match adv.tun_stack.trim().to_ascii_lowercase().as_str() {
        "system" | "gvisor" | "mixed" => adv.tun_stack.trim().to_ascii_lowercase(),
        _ => "mixed".to_string(),
    };
    tun_map.insert(s("stack"), s(&tun_stack));
    if effective_tun {
        tun_map.insert(s("auto-route"), Value::Bool(true));
        tun_map.insert(s("auto-detect-interface"), Value::Bool(true));
        tun_map.insert(s("strict-route"), Value::Bool(adv.tun_strict_route));
        if adv.tun_mtu >= 576 {
            tun_map.insert(s("mtu"), Value::Number(adv.tun_mtu.into()));
        }
        let mut excludes = tun_map
            .get(&s("route-exclude-address"))
            .and_then(|v| v.as_sequence())
            .cloned()
            .unwrap_or_default();
        if settings.direct_bypass_exclude_gateway {
            if let Some(gw) = crate::net_monitor::detect_default_gateway_ipv4() {
                let o = gw.octets();
                let is_synthetic_tun = o[0] == 198 && (o[1] == 18 || o[1] == 19);
                if !is_synthetic_tun {
                    let gw_cidr = format!("{}/32", gw);
                    if !excludes.iter().any(|v| v.as_str() == Some(gw_cidr.as_str())) {
                        excludes.push(s(&gw_cidr));
                    }
                }
            }
        }
        for raw_lan in settings.direct_bypass_lan_targets.iter().take(32) {
            if let Some(parsed) = parse_private_lan_target(raw_lan) {
                if parsed.port.is_none()
                    && !excludes.iter().any(|v| v.as_str() == Some(parsed.cidr.as_str()))
                {
                    excludes.push(s(&parsed.cidr));
                }
            }
        }
        if let Some(ov) = active_overlay.filter(|o| o.mode == "external_coexist") {
            for cidr in &ov.virtual_cidrs {
                if let Ok((_, _, norm)) = parse_strict_cidr(cidr) {
                    if !excludes.iter().any(|v| v.as_str() == Some(norm.as_str())) {
                        excludes.push(s(&norm));
                    }
                }
            }
        }
        if excludes.is_empty() {
            tun_map.remove(&s("route-exclude-address"));
        } else {
            tun_map.insert(s("route-exclude-address"), Value::Sequence(excludes));
        }
    }

    validate_chain_topology_map_inner(&root, chains, false)?;

    // Preserve all original proxies (INCLUDING existing dialer-proxy chained nodes!)
    let mut proxies = get_seq_or_empty(&root, "proxies");
    let mut proxy_by_name: HashMap<String, Mapping> = HashMap::new();
    let mut existing_names: HashSet<String> = HashSet::new();

    for p in &proxies {
        if let Some(m) = p.as_mapping() {
            if let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) {
                proxy_by_name.insert(name.to_string(), m.clone());
                existing_names.insert(name.to_string());
            }
        }
    }

    // Collect valid dialer targets for tolerant multi-profile chain synthesis.
    let mut valid_chain_dialers: HashSet<String> = [
        "DIRECT",
        "REJECT",
        "PASS",
        "COMPATIBLE",
        "REJECT-DROP",
        "GLOBAL",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    valid_chain_dialers.extend(existing_names.iter().cloned());
    for g in get_seq_or_empty(&root, "proxy-groups") {
        if let Some(name) = g.as_mapping().and_then(|m| m.get(&s("name"))).and_then(|v| v.as_str()) {
            valid_chain_dialers.insert(name.to_string());
        }
    }
    let has_any_providers = root
        .get(&s("proxy-providers"))
        .and_then(|v| v.as_mapping())
        .is_some_and(|m| !m.is_empty());

    // Pre-resolve enabled chains via fixed-point convergence so multi-hop chains defined in any order
    // synthesize cleanly while chains with missing landing/dialer targets (even under provider-backed YAML)
    // are strictly excluded from `valid_chain_dialers`.
    let all_enabled_chain_names: HashSet<String> = chains
        .iter()
        .filter(|c| c.enabled)
        .flat_map(|c| {
            let trimmed = c.name.trim().to_string();
            [trimmed.clone(), format!("⛓ {}", trimmed)]
        })
        .collect();
    let mut pre_names = existing_names.clone();
    let mut planned_chain_names: HashMap<String, String> = HashMap::new();
    let mut converged = false;
    while !converged {
        converged = true;
        for chain in chains.iter().filter(|c| c.enabled) {
            if planned_chain_names.contains_key(&chain.id) {
                continue;
            }
            if !proxy_by_name.contains_key(&chain.landing_node) {
                continue;
            }
            let dialer_ok = valid_chain_dialers.contains(&chain.dialer_proxy)
                || (has_any_providers && !all_enabled_chain_names.contains(&chain.dialer_proxy));
            if !dialer_ok {
                continue;
            }
            let final_name = resolve_synthesized_chain_name(&chain.name, &pre_names);
            pre_names.insert(final_name.clone());
            valid_chain_dialers.insert(final_name.clone());
            planned_chain_names.insert(chain.id.clone(), final_name);
            converged = false;
        }
    }
    if !planned_chain_names.is_empty() {
        valid_chain_dialers.insert("⛓ 链式代理".to_string());
    }

    // Synthesize user-created chained proxies (`dialer-proxy`)
    let mut chain_name_by_id: HashMap<String, String> = HashMap::new();
    let mut custom_chain_names: Vec<String> = Vec::new();
    for chain in chains.iter().filter(|c| c.enabled) {
        let Some(planned_name) = planned_chain_names.get(&chain.id) else {
            eprintln!(
                "[Prismline] 跳过当前订阅缺失节点的链式代理: {} (landing={}, dialer={})",
                chain.name, chain.landing_node, chain.dialer_proxy
            );
            continue;
        };
        if let Some(base_node) = proxy_by_name.get(&chain.landing_node) {
            let mut cloned = base_node.clone();
            let final_name = planned_name.clone();
            cloned.insert(s("name"), s(&final_name));
            cloned.insert(s("dialer-proxy"), s(&chain.dialer_proxy));
            existing_names.insert(final_name.clone());
            valid_chain_dialers.insert(final_name.clone());
            proxies.push(Value::Mapping(cloned));
            chain_name_by_id.insert(chain.id.clone(), final_name.clone());
            custom_chain_names.push(final_name);
        }
    }
    root.insert(s("proxies"), Value::Sequence(proxies.clone()));

    // Preserve original proxy-groups order and APPEND "⛓ 链式代理" if needed (never insert at 0)
    let mut groups = get_seq_or_empty(&root, "proxy-groups");
    if !custom_chain_names.is_empty() {
        let chain_group_name = "⛓ 链式代理".to_string();
        let mut updated = false;
        for g in &mut groups {
            if let Some(gm) = g.as_mapping_mut() {
                if gm.get(&s("name")).and_then(|v| v.as_str()) == Some(&chain_group_name) {
                    let mut seq = gm
                        .get(&s("proxies"))
                        .and_then(|v| v.as_sequence())
                        .cloned()
                        .unwrap_or_default();
                    for cn in &custom_chain_names {
                        if !seq.iter().any(|x| x.as_str() == Some(cn.as_str())) {
                            seq.push(s(cn));
                        }
                    }
                    gm.insert(s("proxies"), Value::Sequence(seq));
                    updated = true;
                }
            }
        }
        if !updated {
            let mut gm = Mapping::new();
            gm.insert(s("name"), s(&chain_group_name));
            gm.insert(s("type"), s("select"));
            gm.insert(
                s("proxies"),
                Value::Sequence(custom_chain_names.iter().map(|n| s(n)).collect()),
            );
            groups.push(Value::Mapping(gm));
        }
    }
    // Unconditionally strip colliding reserved internal names from untrusted subscriptions
    // (proxies, dialer-proxy, proxy-groups, dangling group member refs, AND rules) before any extension injection.
    let is_reserved_name = |name: &str| {
        name == MUX_OUTBOUND_NAME
            || name == OVERLAY_OUTBOUND_NAME
            || name.starts_with("_sx_rate_")
    };
    proxies.retain(|p| {
        !p.as_mapping()
            .and_then(|m| m.get(&s("name")))
            .and_then(|v| v.as_str())
            .is_some_and(is_reserved_name)
    });
    for p in &mut proxies {
        if let Some(pm) = p.as_mapping_mut() {
            let reserved_dialer = pm
                .get(&s("dialer-proxy"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .is_some_and(is_reserved_name);
            if reserved_dialer {
                pm.remove(&s("dialer-proxy"));
            }
        }
    }
    groups.retain(|g| {
        !g.as_mapping()
            .and_then(|m| m.get(&s("name")))
            .and_then(|v| v.as_str())
            .is_some_and(is_reserved_name)
    });
    for g in &mut groups {
        if let Some(gm) = g.as_mapping_mut() {
            if let Some(seq) = gm.get_mut(&s("proxies")).and_then(|v| v.as_sequence_mut()) {
                seq.retain(|entry| !entry.as_str().is_some_and(is_reserved_name));
            }
        }
    }
    let split_top_level_commas = |line: &str| -> Vec<String> {
        let mut out = Vec::new();
        let mut depth = 0usize;
        let mut cur = String::new();
        for ch in line.chars() {
            match ch {
                '(' => {
                    depth += 1;
                    cur.push(ch);
                }
                ')' => {
                    depth = depth.saturating_sub(1);
                    cur.push(ch);
                }
                ',' if depth == 0 => {
                    out.push(std::mem::take(&mut cur));
                }
                _ => cur.push(ch),
            }
        }
        out.push(cur);
        out
    };
    let rule_targets_reserved = |line: &str| -> bool {
        let parts = split_top_level_commas(line);
        if parts.len() < 2 {
            return false;
        }
        let kind = parts[0].trim();
        if kind.eq_ignore_ascii_case("MATCH") {
            return is_reserved_name(parts[1].trim());
        }
        let mut idx = parts.len();
        while idx > 2 {
            let tok = parts[idx - 1].trim();
            if tok.is_empty()
                || tok.eq_ignore_ascii_case("no-resolve")
                || tok.eq_ignore_ascii_case("src")
            {
                idx -= 1;
            } else {
                break;
            }
        }
        idx >= 3 && is_reserved_name(parts[idx - 1].trim())
    };
    if let Some(raw_rules) = root.get_mut(&s("rules")).and_then(|v| v.as_sequence_mut()) {
        raw_rules.retain(|val| !val.as_str().is_some_and(rule_targets_reserved));
    }
    if let Some(Value::Mapping(sub_rules_map)) = root.get_mut(&s("sub-rules")) {
        for (_, seq_val) in sub_rules_map.iter_mut() {
            if let Some(seq) = seq_val.as_sequence_mut() {
                seq.retain(|val| !val.as_str().is_some_and(rule_targets_reserved));
            }
        }
    }
    if let Some(Value::Mapping(pp_map)) = root.get_mut(&s("proxy-providers")) {
        for (_, entry) in pp_map.iter_mut() {
            if let Some(em) = entry.as_mapping_mut() {
                if em
                    .get(&s("proxy"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .is_some_and(is_reserved_name)
                {
                    em.remove(&s("proxy"));
                }
                if let Some(override_map) = em
                    .get_mut(&s("override"))
                    .and_then(|ov| ov.as_mapping_mut())
                {
                    let reserved_dp = override_map
                        .get(&s("dialer-proxy"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .is_some_and(is_reserved_name);
                    if reserved_dp {
                        override_map.remove(&s("dialer-proxy"));
                    }
                }
            }
        }
    }
    if let Some(Value::Mapping(rp_map)) = root.get_mut(&s("rule-providers")) {
        for (_, entry) in rp_map.iter_mut() {
            if let Some(em) = entry.as_mapping_mut() {
                if em
                    .get(&s("proxy"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .is_some_and(is_reserved_name)
                {
                    em.remove(&s("proxy"));
                }
            }
        }
    }
    root.insert(s("proxies"), Value::Sequence(proxies.clone()));
    root.insert(s("proxy-groups"), Value::Sequence(groups.clone()));

    // Inspect original topology BEFORE injecting _sx_multipath_mux so zero-routable-legs never creates a dead outbound
    // and select groups referenced directly or transitively by mux proxy legs do not receive _sx_multipath_mux (no indirect self-loop).
    let orig_has_topology = !proxies.is_empty() || !groups.is_empty();
    let (orig_valid_outbounds, _) =
        collect_declared_outbounds(&proxies, &groups, &settings.app_default_proxy_group);
    let active_mux = if let Some(mux) = mux_cfg.filter(|m| m.enabled) {
        for leg in mux.legs.iter().filter(|l| l.enabled && l.mode == "proxy") {
            let pname = validate_rule_token("链路聚合代理目标", &leg.proxy_name)?;
            if pname == MUX_OUTBOUND_NAME {
                return Err("链路聚合代理支路不能指向 _sx_multipath_mux 自身（防自环）".to_string());
            }
            if is_forbidden_mux_proxy_target(&pname) {
                return Err(format!(
                    "链路聚合代理支路不能指向内置出口 {}（直连请使用物理网卡直出模式）",
                    pname
                ));
            }
        }
        let has_routable = mux.legs.iter().any(|l| {
            if !l.enabled {
                return false;
            }
            if l.mode == "proxy" {
                let p = l.proxy_name.trim();
                !orig_has_topology || orig_valid_outbounds.contains(p)
            } else {
                true
            }
        });
        has_routable.then_some(mux)
    } else {
        None
    };
    if let Some(mux) = active_mux {
        // Compute transitive set of groups referenced by enabled proxy legs (following both group members and proxy dialer-proxy hops).
        let mut group_members: HashMap<String, Vec<String>> = HashMap::new();
        for g in &groups {
            if let Some(gm) = g.as_mapping() {
                if let Some(gname) = gm.get(&s("name")).and_then(|v| v.as_str()) {
                    let members = get_seq_or_empty(gm, "proxies")
                        .into_iter()
                        .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                        .collect();
                    group_members.insert(gname.to_string(), members);
                }
            }
        }
        let mut proxy_dialers: HashMap<String, String> = HashMap::new();
        for p in &proxies {
            if let Some(pm) = p.as_mapping() {
                if let (Some(pname), Some(dialer)) = (
                    pm.get(&s("name")).and_then(|v| v.as_str()),
                    pm.get(&s("dialer-proxy")).and_then(|v| v.as_str()),
                ) {
                    let dt = dialer.trim();
                    if !dt.is_empty() {
                        proxy_dialers.insert(pname.to_string(), dt.to_string());
                    }
                }
            }
        }
        let mut mux_referenced_groups: HashSet<String> = HashSet::new();
        let mut visited_nodes: HashSet<String> = HashSet::new();
        let mut stack: Vec<String> = mux
            .legs
            .iter()
            .filter(|l| l.enabled && l.mode == "proxy")
            .map(|l| l.proxy_name.trim().to_string())
            .collect();
        while let Some(cur) = stack.pop() {
            if !visited_nodes.insert(cur.clone()) {
                continue;
            }
            if cur.eq_ignore_ascii_case("GLOBAL") {
                return Err(
                    "链路聚合代理支路直接或间接引用了 GLOBAL，存在自环风险".to_string()
                );
            }
            if let Some(children) = group_members.get(&cur) {
                mux_referenced_groups.insert(cur.clone());
                for ch in children {
                    if !visited_nodes.contains(ch) {
                        stack.push(ch.clone());
                    }
                }
            }
            if let Some(dialer) = proxy_dialers.get(&cur) {
                if !visited_nodes.contains(dialer) {
                    stack.push(dialer.clone());
                }
            }
        }

        let mut pm = Mapping::new();
        pm.insert(s("name"), s(MUX_OUTBOUND_NAME));
        pm.insert(s("type"), s("socks5"));
        pm.insert(s("server"), s("127.0.0.1"));
        pm.insert(s("port"), Value::Number(mux.listen_port.into()));
        pm.insert(s("udp"), Value::Bool(true));
        proxies.push(Value::Mapping(pm));
        for g in &mut groups {
            if let Some(gm) = g.as_mapping_mut() {
                let gname = gm.get(&s("name")).and_then(|v| v.as_str()).unwrap_or("");
                let gtype = gm
                    .get(&s("type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if gname != "GLOBAL"
                    && !mux_referenced_groups.contains(gname)
                    && (gtype == "select" || gtype.is_empty())
                {
                    let mut seq = gm
                        .get(&s("proxies"))
                        .and_then(|v| v.as_sequence())
                        .cloned()
                        .unwrap_or_default();
                    if !seq.iter().any(|x| x.as_str() == Some(MUX_OUTBOUND_NAME)) {
                        seq.push(s(MUX_OUTBOUND_NAME));
                        gm.insert(s("proxies"), Value::Sequence(seq));
                    }
                }
            }
        }
        root.insert(s("proxies"), Value::Sequence(proxies.clone()));
    }
    root.insert(s("proxy-groups"), Value::Sequence(groups.clone()));

    // Inject _sx_overlay_easytier virtual SOCKS5 outbound in single_tun_userspace mode.
    // Strip any colliding subscription proxy/group with the reserved name so untrusted YAML cannot hijack overlay traffic.
    if let Some(ov) = active_overlay.filter(|o| o.mode == "single_tun_userspace") {
        proxies.retain(|p| {
            p.as_mapping()
                .and_then(|m| m.get(&s("name")))
                .and_then(|v| v.as_str())
                != Some(OVERLAY_OUTBOUND_NAME)
        });
        let prev_groups_len = groups.len();
        groups.retain(|g| {
            g.as_mapping()
                .and_then(|m| m.get(&s("name")))
                .and_then(|v| v.as_str())
                != Some(OVERLAY_OUTBOUND_NAME)
        });
        if groups.len() != prev_groups_len {
            root.insert(s("proxy-groups"), Value::Sequence(groups.clone()));
        }
        let mut pm = Mapping::new();
        pm.insert(s("name"), s(OVERLAY_OUTBOUND_NAME));
        pm.insert(s("type"), s("socks5"));
        pm.insert(s("server"), s("127.0.0.1"));
        pm.insert(s("port"), Value::Number(ov.easytier_socks5_port.into()));
        pm.insert(s("udp"), Value::Bool(false));
        proxies.push(Value::Mapping(pm));
        root.insert(s("proxies"), Value::Sequence(proxies.clone()));
    }

    // Resolve declared outbounds & default proxy group for listeners / app rules / overrides
    let has_profile_topology = !proxies.is_empty() || !groups.is_empty();
    let (valid_outbounds, default_group_name) =
        collect_declared_outbounds(&proxies, &groups, &settings.app_default_proxy_group);

    let app_mode = match settings.app_split_mode.trim().to_ascii_lowercase().as_str() {
        "whitelist" => "whitelist",
        "blacklist" => "blacklist",
        _ => "auto",
    };

    // Optional TUN process integration (`tun.include-process` / `tun.exclude-process`)
    {
        let tun_map = get_map_mut(&mut root, "tun");
        if settings.app_split_enabled
            && settings.app_tun_integration
            && effective_tun
            && (app_mode == "whitelist" || app_mode == "blacklist")
        {
            let mut proc_names: Vec<String> = Vec::new();
            let mut proc_seen: HashSet<String> = HashSet::new();
            for rule in app_rules.iter().filter(|r| r.enabled) {
                if app_mode == "whitelist"
                    && matches!(rule.target, RouteTarget::Direct | RouteTarget::Reject)
                {
                    continue;
                }
                let raw_proc = rule
                    .exe_path
                    .as_deref()
                    .and_then(|p| p.rsplit(['\\', '/']).next())
                    .filter(|s_v| !s_v.trim().is_empty())
                    .unwrap_or(&rule.match_value);
                let trimmed = raw_proc.trim();
                if !trimmed.is_empty() && proc_seen.insert(trimmed.to_ascii_lowercase()) {
                    proc_names.push(trimmed.to_string());
                }
            }
            if !proc_names.is_empty() {
                let vals: Vec<Value> = proc_names.iter().map(|n| s(n)).collect();
                if app_mode == "whitelist" {
                    tun_map.insert(s("include-process"), Value::Sequence(vals));
                    tun_map.remove(&s("exclude-process"));
                } else {
                    tun_map.insert(s("exclude-process"), Value::Sequence(vals));
                    tun_map.remove(&s("include-process"));
                }
            } else {
                tun_map.remove(&s("include-process"));
                tun_map.remove(&s("exclude-process"));
            }
        } else {
            tun_map.remove(&s("include-process"));
            tun_map.remove(&s("exclude-process"));
        }
        // Prevent TUN self-capture of Prismline direct probes & direct rate-limit relays.
        if effective_tun && !tun_map.contains_key(&s("include-process")) {
            let mut excl = tun_map
                .get(&s("exclude-process"))
                .and_then(|v| v.as_sequence())
                .cloned()
                .unwrap_or_default();
            if !excl
                .iter()
                .any(|v| v.as_str().is_some_and(|x| x.eq_ignore_ascii_case("prismline.exe")))
            {
                excl.push(s("prismline.exe"));
            }
            if let Some(ov) = active_overlay {
                let proc_list: &[&str] = if ov.mode == "external_coexist" {
                    &[
                        "easytier-core.exe",
                        "easytier-gui.exe",
                        "tailscaled.exe",
                        "tailscale-ipn.exe",
                    ]
                } else {
                    &["easytier-core.exe", "tailscaled.exe", "tailscale-ipn.exe"]
                };
                for p in proc_list {
                    if !excl
                        .iter()
                        .any(|v| v.as_str().is_some_and(|x| x.eq_ignore_ascii_case(p)))
                    {
                        excl.push(s(p));
                    }
                }
            }
            tun_map.insert(s("exclude-process"), Value::Sequence(excl));
        }
    }

    // Synthesize WinDivert dedicated per-route SOCKS5 listeners with reserved-port avoidance
    let mut listeners: Vec<Value> = Vec::new();
    let mut listener_plans: Vec<WinDivertListenerPlan> = Vec::new();
    let mut reserved_ports = collect_reserved_ports(&root, settings);
    for rb in rate_bindings.values() {
        reserved_ports.insert(rb.relay_port);
        if let Some(up) = rb.upstream_port {
            reserved_ports.insert(up);
        }
    }
    if let Some(pool) = pool_cfg.filter(|p| p.enabled) {
        for e in &pool.entries {
            if e.enabled && e.port >= 1024 {
                reserved_ports.insert(e.port);
            }
        }
    }
    if let Some(mux) = active_mux {
        if mux.listen_port >= 1024 {
            reserved_ports.insert(mux.listen_port);
        }
    }
    if let Some(ov) = active_overlay.filter(|o| o.mode == "single_tun_userspace") {
        if ov.easytier_socks5_port >= 1024 {
            reserved_ports.insert(ov.easytier_socks5_port);
        }
    }
    let mut next_port_hint = settings.mixed_port.saturating_add(10);

    // Strip colliding reserved _sx_rate_* proxies/groups before injecting rate-limiter relays.
    proxies.retain(|p| {
        !p.as_mapping()
            .and_then(|m| m.get(&s("name")))
            .and_then(|v| v.as_str())
            .is_some_and(|n| n.starts_with("_sx_rate_"))
    });
    let prev_groups_rate_len = groups.len();
    groups.retain(|g| {
        !g.as_mapping()
            .and_then(|m| m.get(&s("name")))
            .and_then(|v| v.as_str())
            .is_some_and(|n| n.starts_with("_sx_rate_"))
    });
    if groups.len() != prev_groups_rate_len {
        root.insert(s("proxy-groups"), Value::Sequence(groups.clone()));
    }

    // Inject per-rule rate-limiter SOCKS5 proxies and anti-loop upstream listeners.
    let mut rate_proxy_name_by_rule: HashMap<String, String> = HashMap::new();
    if settings.app_split_enabled {
        let mut sorted_rate_keys: Vec<&String> = rate_bindings.keys().collect();
        sorted_rate_keys.sort();
        for rule_id in sorted_rate_keys {
            let rb = &rate_bindings[rule_id];
            let proxy_name = format!("_sx_rate_{}", rb.short_id);
            let mut pm = Mapping::new();
            pm.insert(s("name"), s(&proxy_name));
            pm.insert(s("type"), s("socks5"));
            pm.insert(s("server"), s("127.0.0.1"));
            pm.insert(s("port"), Value::Number(rb.relay_port.into()));
            pm.insert(s("udp"), Value::Bool(true));
            proxies.push(Value::Mapping(pm));
            if let Some(up_port) = rb.upstream_port {
                let mut lm = Mapping::new();
                lm.insert(s("name"), s(&format!("__SX_RL_UP_{}__", rb.short_id)));
                lm.insert(s("type"), s("mixed"));
                lm.insert(s("port"), Value::Number(up_port.into()));
                lm.insert(s("listen"), s("127.0.0.1"));
                lm.insert(s("proxy"), s(&rb.target_outbound));
                listeners.push(Value::Mapping(lm));
            }
            rate_proxy_name_by_rule.insert(rule_id.clone(), proxy_name);
        }
        if !rate_proxy_name_by_rule.is_empty() {
            root.insert(s("proxies"), Value::Sequence(proxies.clone()));
        }
    }

    // Prepend per-app PROCESS-* rules at the VERY TOP of `rules:` (behind loopback guard)
    let mut injected_rules: Vec<Value> = Vec::new();

    if settings.app_split_enabled {
        for rule in app_rules.iter().filter(|r| r.enabled) {
            let raw_outbound: Option<String> = if app_mode == "blacklist" {
                Some("DIRECT".to_string())
            } else {
                match &rule.target {
                    RouteTarget::Direct => Some("DIRECT".to_string()),
                    RouteTarget::Reject => Some("REJECT".to_string()),
                    RouteTarget::FollowRules => {
                        if app_mode == "whitelist" {
                            Some(default_group_name.clone())
                        } else {
                            None
                        }
                    }
                    RouteTarget::ProxyGroup { group } => Some(group.clone()),
                    RouteTarget::ProxyNode { group: _, node } => Some(node.clone()),
                    RouteTarget::ChainedProxy { chain_id } => chain_name_by_id
                        .get(chain_id)
                        .cloned()
                        .or_else(|| Some(default_group_name.clone())),
                }
            };

            if let Some(outbound_raw) = raw_outbound {
                let outbound_token = validate_rule_token("分流出口", &outbound_raw)?;
                let outbound = remap_target_outbound(
                    &outbound_token,
                    &valid_outbounds,
                    &default_group_name,
                    has_profile_topology,
                );
                let (matcher_kind, matcher_val) = match rule.match_kind {
                    MatchKind::ProcessName => {
                        let proc_name = validate_rule_token("进程名称", &rule.match_value)?;
                        ("PROCESS-NAME", proc_name)
                    }
                    _ => {
                        let raw_target = rule
                            .exe_path
                            .as_deref()
                            .filter(|p| !p.trim().is_empty())
                            .unwrap_or(&rule.match_value);
                        let target_path = validate_rule_token("进程匹配路径", raw_target)?;
                        if target_path.contains('\\') || target_path.contains('/') {
                            let normalized = if cfg!(target_os = "windows") {
                                target_path.replace('/', "\\")
                            } else {
                                target_path
                            };
                            ("PROCESS-PATH", normalized)
                        } else {
                            ("PROCESS-NAME", target_path)
                        }
                    }
                };

                let is_proxied_rule = outbound != "DIRECT" && outbound != "REJECT";
                if is_proxied_rule {
                    // Antlane Tailscale direct bypass (hard redline: never bypass ports 53/853 DNS)
                    if rule.bypass_tailscale {
                        injected_rules.push(s(&format!(
                            "AND,(({},{}),(IP-CIDR,100.64.0.0/10,no-resolve),(NOT,((DST-PORT,53))),(NOT,((DST-PORT,853)))),DIRECT",
                            matcher_kind, matcher_val
                        )));
                        injected_rules.push(s(&format!(
                            "AND,(({},{}),(IP-CIDR6,fd7a:115c:a1e0::/48,no-resolve),(NOT,((DST-PORT,53))),(NOT,((DST-PORT,853)))),DIRECT",
                            matcher_kind, matcher_val
                        )));
                    }

                    // Antlane Custom LAN direct bypass (never bypass ports 53/853 DNS)
                    if rule.bypass_lan_direct {
                        for raw_lan in settings.direct_bypass_lan_targets.iter().take(32) {
                            if let Some(parsed) = parse_private_lan_target(raw_lan) {
                                let ip_rule = if parsed.is_v6 { "IP-CIDR6" } else { "IP-CIDR" };
                                match parsed.port {
                                    Some(53) | Some(853) => continue,
                                    Some(port) => {
                                        injected_rules.push(s(&format!(
                                            "AND,(({},{}),({},{},no-resolve),(DST-PORT,{})),DIRECT",
                                            matcher_kind, matcher_val, ip_rule, parsed.cidr, port
                                        )));
                                    }
                                    None => {
                                        injected_rules.push(s(&format!(
                                            "AND,(({},{}),({},{},no-resolve),(NOT,((DST-PORT,53))),(NOT,((DST-PORT,853)))),DIRECT",
                                            matcher_kind, matcher_val, ip_rule, parsed.cidr
                                        )));
                                    }
                                }
                            }
                        }
                    }

                    // Antlane QUIC/HTTP3 block -> force TCP fallback when allow_quic == false
                    if !rule.allow_quic {
                        injected_rules.push(s(&format!(
                            "AND,(({},{}),(NETWORK,udp),(DST-PORT,443)),REJECT",
                            matcher_kind, matcher_val
                        )));
                    }
                }

                let effective_outbound = rate_proxy_name_by_rule
                    .get(&rule.id)
                    .cloned()
                    .unwrap_or_else(|| outbound.clone());
                injected_rules.push(s(&format!("{},{},{}", matcher_kind, matcher_val, effective_outbound)));

                if settings.engine_mode == EngineMode::WinDivert {
                    let allocated_port =
                        allocate_listener_port(next_port_hint, &mut reserved_ports)?;
                    let mut lm = Mapping::new();
                    lm.insert(s("name"), s(&format!("wd-{}", rule.id)));
                    lm.insert(s("type"), s("socks"));
                    lm.insert(s("port"), Value::Number(allocated_port.into()));
                    lm.insert(s("listen"), s("127.0.0.1"));
                    lm.insert(s("proxy"), s(&effective_outbound));
                    listeners.push(Value::Mapping(lm));
                    listener_plans.push(WinDivertListenerPlan {
                        route_id: rule.id.clone(),
                        route_name: rule.name.clone(),
                        local_port: allocated_port,
                        target_outbound: effective_outbound,
                        include_children: rule.include_children,
                        cmdline_pattern: rule.cmdline_pattern.clone(),
                    });
                    next_port_hint = allocated_port.checked_add(1).unwrap_or(1024);
                }
            }
        }
    }

    // Collect visual zero-YAML UserRuleOverride lines (separated into main overrides vs terminal MATCH)
    let mut user_main_lines: Vec<String> = Vec::new();
    let mut user_match_line: Option<String> = None;
    for ur in user_rules {
        let formatted = validate_user_rule_override(ur)?;
        if !ur.enabled || formatted.is_empty() {
            continue;
        }
        let rtype = ur.rule_type.trim().to_ascii_uppercase();
        if rtype == "MATCH" {
            let safe_target = remap_target_outbound(
                ur.target.trim(),
                &valid_outbounds,
                &default_group_name,
                has_profile_topology,
            );
            if user_match_line.is_none() {
                user_match_line = Some(format!("MATCH,{}", safe_target));
            }
        } else {
            let target_tok = validate_rule_token("分流出口", &ur.target)?;
            let safe_target = remap_target_outbound(
                &target_tok,
                &valid_outbounds,
                &default_group_name,
                has_profile_topology,
            );
            let payload_tok = validate_rule_token("规则匹配内容", &ur.payload)?;
            let line = if ur.no_resolve && supports_no_resolve(&rtype) {
                format!("{},{},{},no-resolve", rtype, payload_tok, safe_target)
            } else {
                format!("{},{},{}", rtype, payload_tok, safe_target)
            };
            user_main_lines.push(line);
        }
    }

    if let Some(pool) = pool_cfg.filter(|p| p.enabled) {
        let mut filtered_pool = pool.clone();
        if has_profile_topology {
            filtered_pool
                .entries
                .retain(|e| valid_outbounds.contains(&e.proxy_name));
        }
        listeners.extend(crate::proxy_pool::build_pool_listener_values(&filtered_pool));
    }

    let mut mux_leg_ports: HashMap<String, u16> = HashMap::new();
    if let Some(mux) = active_mux {
        for leg in mux.legs.iter().filter(|l| l.enabled && l.mode == "proxy") {
            let pname = validate_rule_token("链路聚合代理目标", &leg.proxy_name)?;
            if pname == MUX_OUTBOUND_NAME {
                return Err("链路聚合代理支路不能指向 _sx_multipath_mux 自身（防自环）".to_string());
            }
            if is_forbidden_mux_proxy_target(&pname) {
                return Err(format!(
                    "链路聚合代理支路不能指向内置出口 {}（直连请使用物理网卡直出模式）",
                    pname
                ));
            }
            if has_profile_topology && !valid_outbounds.contains(&pname) {
                continue;
            }
            let allocated_port = allocate_listener_port(next_port_hint, &mut reserved_ports)?;
            let mut lm = Mapping::new();
            lm.insert(s("name"), s(&format!("{}{}", MUX_LEG_LISTENER_PREFIX, leg.id)));
            lm.insert(s("type"), s("socks"));
            lm.insert(s("port"), Value::Number(allocated_port.into()));
            lm.insert(s("listen"), s("127.0.0.1"));
            lm.insert(s("proxy"), s(&pname));
            listeners.push(Value::Mapping(lm));
            mux_leg_ports.insert(leg.id.clone(), allocated_port);
            next_port_hint = allocated_port.checked_add(1).unwrap_or(1024);
        }
    }

    if !listeners.is_empty() {
        root.insert(s("listeners"), Value::Sequence(listeners));
    } else {
        root.remove(&s("listeners"));
    }

    let whitelist_mode = settings.app_split_enabled && app_mode == "whitelist";
    let drop_profile_match = whitelist_mode || user_match_line.is_some();

    let mut final_rules: Vec<Value> = Vec::new();
    let mut seen_rule_lines: HashSet<String> = HashSet::new();
    fn push_unique_rule(final_rules: &mut Vec<Value>, seen: &mut HashSet<String>, line: String) {
        if seen.insert(line.clone()) {
            final_rules.push(s(&line));
        }
    }

    let overlay_rules = active_overlay.map(preview_overlay_yaml_rules).unwrap_or_default();
    let has_custom_top_rules = !injected_rules.is_empty()
        || !overlay_rules.is_empty()
        || !user_main_lines.is_empty()
        || user_match_line.is_some();

    // 1. Loopback & TUN-scoped self-process guard rules.
    // Never emit an unconditional `PROCESS-NAME,prismline.exe,DIRECT` rule, because
    // Mihomo's `find-process-mode: always` would match explicit proxy requests sent by
    // Prismline to `127.0.0.1:<mixed_port>` (such as egress/AI probes) and force them
    // DIRECT in `rule` mode. Direct internal HTTP clients already opt out via `.no_proxy()`.
    if has_custom_top_rules || effective_tun {
        for guard_line in [
            "IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
            "IP-CIDR6,::1/128,DIRECT,no-resolve",
            "DOMAIN,localhost,DIRECT",
        ] {
            push_unique_rule(&mut final_rules, &mut seen_rule_lines, guard_line.to_string());
        }
        if effective_tun {
            push_unique_rule(
                &mut final_rules,
                &mut seen_rule_lines,
                "AND,((IN-TYPE,TUN),(PROCESS-NAME,prismline.exe)),DIRECT".to_string(),
            );
        }
    }

    // 1.5 Overlay Mesh coexistence rules (EasyTier / Tailscale) above per-app & user rules
    for line in overlay_rules {
        push_unique_rule(&mut final_rules, &mut seen_rule_lines, line);
    }

    // 2. Per-app PROCESS-* rules
    for val in injected_rules {
        if let Some(txt) = val.as_str() {
            push_unique_rule(&mut final_rules, &mut seen_rule_lines, txt.to_string());
        }
    }

    // 3. Visual non-MATCH user rule overrides
    for line in user_main_lines {
        push_unique_rule(&mut final_rules, &mut seen_rule_lines, line);
    }

    // 4. Subscription baseline rules (deduplicated; drop trailing MATCH when overridden)
    for val in get_seq_or_empty(&root, "rules") {
        if let Some(txt) = val.as_str() {
            let trimmed = txt.trim();
            if trimmed.is_empty() {
                continue;
            }
            if drop_profile_match
                && trimmed
                    .split(',')
                    .next()
                    .map(|k| k.trim().eq_ignore_ascii_case("MATCH"))
                    .unwrap_or(false)
            {
                continue;
            }
            push_unique_rule(&mut final_rules, &mut seen_rule_lines, trimmed.to_string());
        } else {
            final_rules.push(val);
        }
    }

    // 5. Terminal MATCH override (whitelist MATCH,DIRECT wins, otherwise user MATCH)
    if whitelist_mode {
        if has_profile_topology
            && default_group_name != "DIRECT"
            && default_group_name != "REJECT"
        {
            if let Ok(safe_default) = validate_rule_token("默认代理组", &default_group_name) {
                push_unique_rule(
                    &mut final_rules,
                    &mut seen_rule_lines,
                    format!(
                        "AND,((NOT,((IN-TYPE,TUN))),(PROCESS-NAME,prismline.exe)),{}",
                        safe_default
                    ),
                );
            }
        }
        push_unique_rule(&mut final_rules, &mut seen_rule_lines, "MATCH,DIRECT".to_string());
    } else if let Some(match_line) = user_match_line {
        push_unique_rule(&mut final_rules, &mut seen_rule_lines, match_line);
    }

    if final_rules.is_empty() {
        final_rules.push(s("MATCH,DIRECT"));
    }
    root.insert(s("rules"), Value::Sequence(final_rules.clone()));

    let providers_count = root
        .get(&s("proxy-providers"))
        .and_then(|v| v.as_mapping())
        .map(|m| m.len())
        .unwrap_or(0);
    let chained_count = proxies
        .iter()
        .filter(|p| {
            p.as_mapping()
                .and_then(|m| m.get(&s("dialer-proxy")))
                .and_then(|v| v.as_str())
                .map(|x| !x.trim().is_empty())
                .unwrap_or(false)
        })
        .count();

    let yaml_text = serde_yaml::to_string(&Value::Mapping(root))
        .map_err(|e| format!("YAML 序列化失败: {}", e))?;

    Ok(SynthesizedOutput {
        yaml_text,
        listener_plans,
        mux_leg_ports,
        summary: YamlInspectSummary {
            proxy_count: proxies.len(),
            group_count: groups.len(),
            chained_count,
            rule_count: final_rules.len(),
            provider_count: providers_count,
        },
    })
}

pub fn resolve_synthesized_chain_name(raw_name: &str, existing_names: &HashSet<String>) -> String {
    let trimmed = raw_name.trim();
    if existing_names.contains(trimmed) {
        format!("⛓ {}", trimmed)
    } else {
        trimmed.to_string()
    }
}

fn find_graph_cycle(adj: &HashMap<String, Vec<String>>) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Mark {
        Visiting,
        Done,
    }

    fn dfs(
        node: &str,
        adj: &HashMap<String, Vec<String>>,
        marks: &mut HashMap<String, Mark>,
        stack: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        marks.insert(node.to_string(), Mark::Visiting);
        stack.push(node.to_string());

        if let Some(neighbors) = adj.get(node) {
            for next in neighbors {
                match marks.get(next.as_str()).copied() {
                    Some(Mark::Visiting) => {
                        let start = stack.iter().position(|x| x == next).unwrap_or(0);
                        let mut cycle = stack[start..].to_vec();
                        cycle.push(next.clone());
                        return Some(cycle);
                    }
                    None => {
                        if let Some(found) = dfs(next, adj, marks, stack) {
                            return Some(found);
                        }
                    }
                    Some(Mark::Done) => {}
                }
            }
        }

        stack.pop();
        marks.insert(node.to_string(), Mark::Done);
        None
    }

    let mut keys: Vec<&String> = adj.keys().collect();
    keys.sort();
    let mut marks: HashMap<String, Mark> = HashMap::new();
    let mut stack: Vec<String> = Vec::new();
    for start in keys {
        if !marks.contains_key(start) {
            if let Some(cycle) = dfs(start, adj, &mut marks, &mut stack) {
                return Some(cycle);
            }
        }
    }
    None
}

/// Validates chained proxy rules against subscription `proxies`, `proxy-groups`, and
/// `proxy-providers` to reject self-loops, multi-hop `dialer-proxy` cycles, and
/// missing landing credentials while preserving compatibility with provider jump nodes.
fn validate_chain_topology_map_inner(
    root: &Mapping,
    chains: &[ChainedProxyRule],
    strict: bool,
) -> Result<(), String> {
    let proxies_seq = get_seq_or_empty(root, "proxies");
    let groups_seq = get_seq_or_empty(root, "proxy-groups");
    let has_providers = root
        .get(&s("proxy-providers"))
        .and_then(|v| v.as_mapping())
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    let provider_names: HashSet<String> = root
        .get(&s("proxy-providers"))
        .and_then(|v| v.as_mapping())
        .map(|m| {
            m.keys()
                .filter_map(|k| k.as_str().map(|txt| txt.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut proxy_names: HashSet<String> = HashSet::new();
    let mut adj: HashMap<String, Vec<String>> = HashMap::new();

    for p in &proxies_seq {
        let Some(m) = p.as_mapping() else { continue };
        let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) else {
            continue;
        };
        proxy_names.insert(name.to_string());
        if let Some(dialer) = m
            .get(&s("dialer-proxy"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|x| !x.is_empty())
        {
            if dialer == name {
                return Err(format!("检测到订阅链式节点自循环: {} → {}", name, dialer));
            }
            adj.entry(name.to_string())
                .or_default()
                .push(dialer.to_string());
        }
    }

    let mut group_names: HashSet<String> = HashSet::new();
    for g in &groups_seq {
        let Some(m) = g.as_mapping() else { continue };
        let Some(gname) = m.get(&s("name")).and_then(|v| v.as_str()) else {
            continue;
        };
        group_names.insert(gname.to_string());
        let members = get_seq_or_empty(m, "proxies");
        for mem in members {
            if let Some(m_name) = mem.as_str() {
                adj.entry(gname.to_string())
                    .or_default()
                    .push(m_name.to_string());
            }
        }
        for used in get_seq_or_empty(m, "use") {
            if let Some(u_name) = used.as_str() {
                adj.entry(gname.to_string())
                    .or_default()
                    .push(u_name.to_string());
            }
        }
    }

    let mut existing_names = proxy_names.clone();
    let chain_group_name = "⛓ 链式代理".to_string();
    let builtin_targets: HashSet<&str> = [
        "DIRECT",
        "REJECT",
        "PASS",
        "COMPATIBLE",
        "REJECT-DROP",
        "GLOBAL",
    ]
    .into_iter()
    .collect();

    let mut pending_checks: Vec<(String, String)> = Vec::new();
    for chain in chains.iter().filter(|c| c.enabled) {
        let cname = validate_rule_token("链式名称", &chain.name)?;
        let landing = validate_rule_token("落地节点", &chain.landing_node)?;
        let dialer = validate_rule_token("前置跳板", &chain.dialer_proxy)?;

        if landing == dialer {
            return Err(format!("落地节点与前置跳板不能相同（{}）", landing));
        }
        if cname == dialer {
            return Err(format!("检测到链式自循环：新节点「{}」不能将自身作为前置跳板", cname));
        }
        let landing_exists = proxy_names.contains(&landing);
        if !strict && !has_providers && !proxies_seq.is_empty() && !landing_exists {
            continue;
        }

        let final_name = resolve_synthesized_chain_name(&cname, &existing_names);
        if final_name == dialer {
            return Err(format!("检测到链式自循环：{} → {}", final_name, dialer));
        }
        existing_names.insert(final_name.clone());
        pending_checks.push((landing, dialer.clone()));

        adj.entry(final_name.clone())
            .or_default()
            .push(dialer);
        adj.entry(chain_group_name.clone())
            .or_default()
            .push(final_name);
    }

    // Also allow dialer_proxy targets provided by proxy-providers when present
    if has_providers {
        for pname in &provider_names {
            adj.entry(pname.clone()).or_default();
        }
    }

    if let Some(cycle) = find_graph_cycle(&adj) {
        return Err(format!("检测到链式代理环路: {}", cycle.join(" → ")));
    }

    if strict && (!proxies_seq.is_empty() || has_providers) {
        for (landing, dialer) in pending_checks {
            if !proxy_names.contains(&landing) {
                if has_providers {
                    return Err(format!(
                        "落地节点「{}」需存在于订阅 proxies 中（proxy-providers 节点仅支持作为前置跳板或策略组成员）",
                        landing
                    ));
                }
                return Err(format!("当前订阅中未找到落地节点「{}」", landing));
            }
            let dialer_exists = builtin_targets.contains(dialer.as_str())
                || existing_names.contains(&dialer)
                || group_names.contains(&dialer)
                || dialer == chain_group_name
                || (has_providers && provider_names.contains(&dialer))
                || has_providers;
            if !dialer_exists {
                return Err(format!("当前订阅中未找到前置跳板「{}」", dialer));
            }
        }
    }
    Ok(())
}

pub fn validate_chain_topology_map(
    root: &Mapping,
    chains: &[ChainedProxyRule],
) -> Result<(), String> {
    validate_chain_topology_map_inner(root, chains, true)
}

pub fn validate_chain_topology(
    raw_yaml: Option<&str>,
    chains: &[ChainedProxyRule],
) -> Result<(), String> {
    let root: Mapping = match raw_yaml {
        Some(text) if !text.trim().is_empty() => {
            let val: Value =
                serde_yaml::from_str(text).map_err(|e| format!("当前激活订阅解析失败: {}", e))?;
            val.as_mapping()
                .cloned()
                .ok_or_else(|| "当前激活订阅根节点必须是 YAML 对象".to_string())?
        }
        _ => Mapping::new(),
    };
    validate_chain_topology_map(&root, chains)
}

pub fn extract_group_order_from_yaml(yaml_text: &str) -> Vec<String> {
    let Ok(val) = serde_yaml::from_str::<Value>(yaml_text) else {
        return Vec::new();
    };
    let Some(map) = val.as_mapping() else {
        return Vec::new();
    };
    get_seq_or_empty(map, "proxy-groups")
        .into_iter()
        .filter_map(|g| {
            g.as_mapping()?
                .get(&s("name"))?
                .as_str()
                .map(|name| name.to_string())
        })
        .filter(|name| name != "GLOBAL")
        .collect()
}

fn normalize_group_type(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "select" => "Selector".to_string(),
        "url-test" => "URLTest".to_string(),
        "fallback" => "Fallback".to_string(),
        "load-balance" => "LoadBalance".to_string(),
        "relay" => "Relay".to_string(),
        other if !other.is_empty() => raw.trim().to_string(),
        _ => "Selector".to_string(),
    }
}

pub fn extract_mux_leg_ports_from_yaml(raw_yaml: &str) -> HashMap<String, u16> {
    let mut out = HashMap::new();
    let Ok(Value::Mapping(root)) = serde_yaml::from_str::<Value>(raw_yaml) else {
        return out;
    };
    for item in get_seq_or_empty(&root, "listeners") {
        let Some(m) = item.as_mapping() else { continue };
        let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(leg_id) = name.strip_prefix(MUX_LEG_LISTENER_PREFIX) else {
            continue;
        };
        if let Some(port) = m
            .get(&s("port"))
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok())
        {
            out.insert(leg_id.to_string(), port);
        }
    }
    out
}

pub fn extract_proxy_servers_from_yaml(raw_yaml: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(parsed) = serde_yaml::from_str::<Value>(raw_yaml) else {
        return out;
    };
    let Some(root) = parsed.as_mapping() else {
        return out;
    };
    for p in get_seq_or_empty(root, "proxies") {
        let Some(m) = p.as_mapping() else { continue };
        let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) else {
            continue;
        };
        if name.starts_with("_sx_rate_")
            || name == "__SX_PROBE_SELECT__"
            || name == MUX_OUTBOUND_NAME
            || name == OVERLAY_OUTBOUND_NAME
        {
            continue;
        }
        if let Some(server) = m
            .get(&s("server"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            out.insert(name.to_string(), server.to_string());
        }
    }
    out
}

pub fn build_offline_proxies_snapshot(
    raw_yaml: &str,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
) -> Result<ProxiesSnapshot, String> {
    let synthesized = build_runtime_yaml(Some(raw_yaml), settings, chains, app_rules)?;
    let parsed: Value = serde_yaml::from_str(&synthesized.yaml_text)
        .map_err(|e| format!("解析离线快照 YAML 失败: {}", e))?;
    let root = parsed
        .as_mapping()
        .ok_or_else(|| "离线快照 YAML 根节点无效".to_string())?;

    let mut nodes: HashMap<String, ProxyNodeDetail> = HashMap::new();
    for p in get_seq_or_empty(root, "proxies") {
        let Some(m) = p.as_mapping() else { continue };
        let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) else {
            continue;
        };
        if name.starts_with("_sx_rate_")
            || name == "__SX_PROBE_SELECT__"
            || name == MUX_OUTBOUND_NAME
            || name == OVERLAY_OUTBOUND_NAME
        {
            continue;
        }
        let proxy_type = m
            .get(&s("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .to_string();
        let dialer_proxy = m
            .get(&s("dialer-proxy"))
            .and_then(|v| v.as_str())
            .map(|x| x.to_string());
        let udp = m.get(&s("udp")).and_then(|v| v.as_bool()).unwrap_or(false);
        let server = m
            .get(&s("server"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(|x| x.to_string());
        nodes.insert(
            name.to_string(),
            ProxyNodeDetail {
                name: name.to_string(),
                proxy_type,
                now: None,
                all: Vec::new(),
                delay: None,
                dialer_proxy,
                udp,
                server,
            },
        );
    }

    let mut groups: Vec<ProxyGroupView> = Vec::new();
    for g in get_seq_or_empty(root, "proxy-groups") {
        let Some(m) = g.as_mapping() else { continue };
        let Some(name) = m.get(&s("name")).and_then(|v| v.as_str()) else {
            continue;
        };
        if name == "GLOBAL" {
            continue;
        }
        let raw_type = m
            .get(&s("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("select");
        let group_type = normalize_group_type(raw_type);
        let mut seen_all = HashSet::new();
        let mut all: Vec<String> = m
            .get(&s("proxies"))
            .and_then(|v| v.as_sequence())
            .map(|seq| {
                seq.iter()
                    .filter_map(|x| x.as_str())
                    .filter(|txt| !txt.starts_with("_sx_rate_") && *txt != "__SX_PROBE_SELECT__")
                    .filter(|txt| seen_all.insert((*txt).to_string()))
                    .map(|txt| txt.to_string())
                    .collect()
            })
            .unwrap_or_default();
        for used in get_seq_or_empty(m, "use") {
            if let Some(pname) = used.as_str() {
                if seen_all.insert(pname.to_string()) {
                    all.push(pname.to_string());
                }
            }
        }
        let now = all.first().cloned().unwrap_or_default();
        let icon = m
            .get(&s("icon"))
            .and_then(|v| v.as_str())
            .map(|x| x.to_string());
        let hidden = m.get(&s("hidden")).and_then(|v| v.as_bool()).unwrap_or(false);

        groups.push(ProxyGroupView {
            name: name.to_string(),
            group_type: group_type.clone(),
            now: now.clone(),
            all: all.clone(),
            icon,
            hidden,
        });

        nodes.insert(
            name.to_string(),
            ProxyNodeDetail {
                name: name.to_string(),
                proxy_type: group_type,
                now: Some(now),
                all,
                delay: None,
                dialer_proxy: None,
                udp: true,
                server: None,
            },
        );
    }

    for builtin in [("DIRECT", "Direct"), ("REJECT", "Reject")] {
        nodes
            .entry(builtin.0.to_string())
            .or_insert_with(|| ProxyNodeDetail {
                name: builtin.0.to_string(),
                proxy_type: builtin.1.to_string(),
                now: None,
                all: Vec::new(),
                delay: None,
                dialer_proxy: None,
                udp: true,
                server: None,
            });
    }

    if !nodes.contains_key("GLOBAL") {
        let mut seen_global = HashSet::new();
        let mut global_all: Vec<String> = Vec::new();
        let group_names: HashSet<&str> = groups.iter().map(|g| g.name.as_str()).collect();
        for g in &groups {
            if !g.hidden && seen_global.insert(g.name.clone()) {
                global_all.push(g.name.clone());
            }
        }
        let mut concrete_names: Vec<String> = nodes
            .values()
            .filter(|n| {
                n.all.is_empty()
                    && !group_names.contains(n.name.as_str())
                    && n.name != "DIRECT"
                    && n.name != "REJECT"
                    && !n.name.starts_with("_sx_rate_")
                    && n.name != "__SX_PROBE_SELECT__"
            })
            .map(|n| n.name.clone())
            .collect();
        concrete_names.sort();
        for cname in concrete_names {
            if seen_global.insert(cname.clone()) {
                global_all.push(cname);
            }
        }
        for builtin in ["DIRECT", "REJECT"] {
            if seen_global.insert(builtin.to_string()) {
                global_all.push(builtin.to_string());
            }
        }
        let global_now = global_all
            .first()
            .cloned()
            .unwrap_or_else(|| "DIRECT".to_string());
        nodes.insert(
            "GLOBAL".to_string(),
            ProxyNodeDetail {
                name: "GLOBAL".to_string(),
                proxy_type: "Selector".to_string(),
                now: Some(global_now),
                all: global_all,
                delay: None,
                dialer_proxy: None,
                udp: true,
                server: None,
            },
        );
    }

    Ok(ProxiesSnapshot {
        groups,
        nodes,
        core_running: false,
    })
}

fn split_top_level_commas(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth: usize = 0;
    let mut cur = String::new();
    for ch in raw.chars() {
        if ch == '(' {
            depth += 1;
        } else if ch == ')' && depth > 0 {
            depth -= 1;
        }
        if ch == ',' && depth == 0 {
            parts.push(cur.trim().to_string());
            cur.clear();
        } else {
            cur.push(ch);
        }
    }
    parts.push(cur.trim().to_string());
    parts
}

pub fn parse_rules_from_yaml_text(raw_yaml: &str) -> Vec<ParsedRuleRow> {
    if raw_yaml.trim().is_empty() {
        return Vec::new();
    }
    let Ok(Value::Mapping(root)) = serde_yaml::from_str::<Value>(raw_yaml) else {
        return Vec::new();
    };
    let Some(Value::Sequence(rules_seq)) = root.get(&s("rules")) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(rules_seq.len());
    for item in rules_seq {
        let Some(txt) = item.as_str() else {
            continue;
        };
        let raw = txt.trim();
        if raw.is_empty() {
            continue;
        }
        let parts = split_top_level_commas(raw);
        let kind = parts.first().cloned().unwrap_or_default();
        let payload = if parts.len() >= 3 {
            parts[1].clone()
        } else {
            String::new()
        };
        let target = if parts.len() >= 3 {
            parts[2..].join(",")
        } else {
            parts.get(1).cloned().unwrap_or_default()
        };
        let no_resolve = parts
            .iter()
            .skip(2)
            .any(|p| p.eq_ignore_ascii_case("no-resolve"));
        let is_process = kind.to_ascii_uppercase().starts_with("PROCESS-");
        out.push(ParsedRuleRow {
            index: out.len(),
            raw: raw.to_string(),
            kind,
            payload,
            target,
            is_process,
            no_resolve,
        });
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleMatchQuery {
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub ip: Option<String>,
    #[serde(default)]
    pub process: Option<String>,
    #[serde(default)]
    pub dst_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleMatchResult {
    pub matched: bool,
    pub rule_index: Option<usize>,
    pub rule_line: Option<String>,
    pub rule_type: Option<String>,
    pub payload: Option<String>,
    pub target: Option<String>,
    pub reason: String,
    pub skipped_dynamic_rules: usize,
}

/// Iterative glob matcher supporting `*` and `?` (Unicode-safe lowercase, zero ReDoS).
fn wildcard_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_ti = 0usize;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_ti = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_ti += 1;
            ti = match_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn ip_matches_cidr(ip: std::net::IpAddr, cidr: &str) -> bool {
    let Some((net_s, prefix_s)) = cidr.trim().split_once('/') else {
        return false;
    };
    let Ok(net_ip) = net_s.trim().parse::<std::net::IpAddr>() else {
        return false;
    };
    let Ok(prefix) = prefix_s.trim().parse::<u8>() else {
        return false;
    };
    match (ip, net_ip) {
        (std::net::IpAddr::V4(a), std::net::IpAddr::V4(b)) => {
            if prefix > 32 {
                return false;
            }
            if prefix == 0 {
                return true;
            }
            let mask = u32::MAX << (32 - prefix);
            (u32::from(a) & mask) == (u32::from(b) & mask)
        }
        (std::net::IpAddr::V6(a), std::net::IpAddr::V6(b)) => {
            if prefix > 128 {
                return false;
            }
            if prefix == 0 {
                return true;
            }
            let mask = u128::MAX << (128 - prefix);
            (u128::from(a) & mask) == (u128::from(b) & mask)
        }
        _ => false,
    }
}

pub fn simulate_rule_match(raw_yaml: &str, query: &RuleMatchQuery) -> Result<RuleMatchResult, String> {
    let host = query
        .host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('.').to_ascii_lowercase());
    let ip_addr = match query.ip.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Some(
            s.parse::<std::net::IpAddr>()
                .map_err(|_| format!("目标 IP 格式无效: {}", s))?,
        ),
        None => None,
    };
    let proc_raw = query
        .process
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let proc_norm_path = proc_raw.map(|p| p.replace('/', "\\").to_ascii_lowercase());
    let proc_name = proc_norm_path
        .as_deref()
        .map(|p| p.rsplit('\\').next().unwrap_or(p).to_string());

    if host.is_none() && ip_addr.is_none() && proc_raw.is_none() && query.dst_port.is_none() {
        return Err("请至少提供域名、IP、进程名或目标端口之一".to_string());
    }

    let rules = parse_rules_from_yaml_text(raw_yaml);
    let mut skipped_dynamic = 0usize;

    for row in &rules {
        let kind_up = row.kind.to_ascii_uppercase();
        let payload = row.payload.trim();
        let target_clean = row
            .target
            .split(',')
            .next()
            .unwrap_or(&row.target)
            .trim()
            .to_string();

        let matched_reason: Option<String> = match kind_up.as_str() {
            "DOMAIN" => host
                .as_deref()
                .filter(|h| h.eq_ignore_ascii_case(payload))
                .map(|h| format!("域名 {} 精确匹配 DOMAIN,{}", h, payload)),
            "DOMAIN-SUFFIX" => {
                let suf = payload.trim_start_matches('.').to_ascii_lowercase();
                host.as_deref()
                    .filter(|h| !suf.is_empty() && (*h == suf || h.ends_with(&format!(".{}", suf))))
                    .map(|h| format!("域名 {} 匹配后缀 .{}", h, suf))
            }
            "DOMAIN-KEYWORD" => {
                let kw = payload.to_ascii_lowercase();
                host.as_deref()
                    .filter(|h| !kw.is_empty() && h.contains(&kw))
                    .map(|h| format!("域名 {} 包含关键词 {}", h, payload))
            }
            "DOMAIN-WILDCARD" => host
                .as_deref()
                .filter(|h| !payload.is_empty() && wildcard_match_ci(payload, h))
                .map(|h| format!("域名 {} 匹配通配符 {}", h, payload)),
            "IP-CIDR" => ip_addr
                .filter(|addr| addr.is_ipv4() && ip_matches_cidr(*addr, payload))
                .map(|addr| format!("IPv4 {} 落入网段 {}", addr, payload)),
            "IP-CIDR6" => ip_addr
                .filter(|addr| addr.is_ipv6() && ip_matches_cidr(*addr, payload))
                .map(|addr| format!("IPv6 {} 落入网段 {}", addr, payload)),
            "PROCESS-NAME" => proc_name
                .as_deref()
                .filter(|pn| pn.eq_ignore_ascii_case(payload))
                .map(|pn| format!("进程名 {} 匹配 PROCESS-NAME,{}", pn, payload)),
            "PROCESS-PATH" => {
                let expected = payload.replace('/', "\\").to_ascii_lowercase();
                proc_norm_path
                    .as_deref()
                    .filter(|pp| *pp == expected)
                    .map(|_| format!("进程路径匹配 PROCESS-PATH,{}", payload))
            }
            "DST-PORT" => query.dst_port.and_then(|port| {
                let ok = payload.split('/').any(|seg| {
                    let s = seg.trim();
                    if let Some((a, b)) = s.split_once('-') {
                        if let (Ok(lo), Ok(hi)) = (a.trim().parse::<u16>(), b.trim().parse::<u16>()) {
                            return port >= lo && port <= hi;
                        }
                    }
                    s.parse::<u16>().ok() == Some(port)
                });
                ok.then(|| format!("目标端口 {} 匹配 DST-PORT,{}", port, payload))
            }),
            "MATCH" => Some("命中兜底规则 MATCH".to_string()),
            "RULE-SET"
            | "GEOIP"
            | "GEOSITE"
            | "DOMAIN-REGEX"
            | "PROCESS-PATH-REGEX"
            | "PROCESS-NAME-REGEX"
            | "AND"
            | "OR"
            | "NOT"
            | "SUB-RULE"
            | "IP-ASN"
            | "SRC-IP-CIDR"
            | "SRC-PORT"
            | "NETWORK"
            | "IP-SUFFIX" => {
                skipped_dynamic += 1;
                None
            }
            _ => None,
        };

        if let Some(reason) = matched_reason {
            return Ok(RuleMatchResult {
                matched: true,
                rule_index: Some(row.index),
                rule_line: Some(row.raw.clone()),
                rule_type: Some(kind_up),
                payload: if payload.is_empty() { None } else { Some(payload.to_string()) },
                target: Some(target_clean),
                reason,
                skipped_dynamic_rules: skipped_dynamic,
            });
        }
    }

    Ok(RuleMatchResult {
        matched: false,
        rule_index: None,
        rule_line: None,
        rule_type: None,
        payload: None,
        target: None,
        reason: if skipped_dynamic > 0 {
            format!("未命中静态规则；匹配前共跳过 {} 条动态规则（RULE-SET/GEOIP/GEOSITE/REGEX）", skipped_dynamic)
        } else {
            "未命中任何规则".to_string()
        },
        skipped_dynamic_rules: skipped_dynamic,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_YAML: &str = r#"
proxies:
  - name: "HK-Edge"
    type: socks5
    server: 1.2.3.4
    port: 1080
  - name: "SG-Landing"
    type: ss
    server: 5.6.7.8
    port: 443
    cipher: aes-128-gcm
    password: secret
    dialer-proxy: "HK-Edge"
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "HK-Edge"
      - "SG-Landing"
  - name: "SG-VPS"
    type: select
    proxies:
      - "SG-Landing"
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  fake-ip-filter:
    - "*.lan"
  default-nameserver:
    - 8.8.8.8
  fallback:
    - https://dns.google/dns-query
  nameserver-policy:
    "geosite:cn": 114.114.114.114
  nameserver:
    - 8.8.8.8
rules:
  - DOMAIN-SUFFIX,google.com,PROXY
  - MATCH,DIRECT
"#;

    #[test]
    fn preserves_groups_order_appends_chain_group_and_cleans_dns_overrides() {
        let mut settings = AppSettings::default();
        settings.mixed_port = 17890;
        settings.controller_port = 17897;
        settings.dns_enhanced_mode = "redir-host".into();
        settings.dns_override_protection = true;

        let chains = vec![ChainedProxyRule {
            id: "c1".into(),
            name: "香港中转->SG落地".into(),
            landing_node: "SG-Landing".into(),
            dialer_proxy: "HK-Edge".into(),
            enabled: true,
            note: "test".into(),
            ..Default::default()
        }];

        let app_rules = vec![
            AppProxyRule {
                id: "r1".into(),
                name: "Valorant".into(),
                enabled: true,
                match_kind: MatchKind::ExePath,
                match_value: "VALORANT-Win64-Shipping.exe".into(),
                exe_path: Some(r"C:\Riot Games\VALORANT\VALORANT-Win64-Shipping.exe".into()),
                icon_data_url: None,
                include_children: true,
                cmdline_pattern: None,
                target: RouteTarget::Direct,
                verified_hits: 0,
                last_exit_ip: None,
                ..Default::default()
            },
            AppProxyRule {
                id: "r2".into(),
                name: "Antigravity".into(),
                enabled: true,
                match_kind: MatchKind::ExePath,
                match_value: "Antigravity.exe".into(),
                exe_path: Some(r"C:\Apps\Antigravity.exe".into()),
                icon_data_url: None,
                include_children: true,
                cmdline_pattern: None,
                target: RouteTarget::ProxyNode {
                    group: "SG-VPS".into(),
                    node: "SG-Landing".into(),
                },
                verified_hits: 0,
                last_exit_ip: None,
                ..Default::default()
            },
        ];

        let out = build_runtime_yaml(Some(SAMPLE_YAML), &settings, &chains, &app_rules).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let map = parsed.as_mapping().unwrap();

        assert_eq!(map.get(&s("mixed-port")).unwrap().as_u64(), Some(17890));
        assert_eq!(
            map.get(&s("find-process-mode")).unwrap().as_str(),
            Some("always")
        );

        let dns = map.get(&s("dns")).unwrap().as_mapping().unwrap();
        assert_eq!(
            dns.get(&s("enhanced-mode")).unwrap().as_str(),
            Some("redir-host")
        );
        let ns = dns.get(&s("nameserver")).unwrap().as_sequence().unwrap();
        assert_eq!(ns[0].as_str(), Some("223.5.5.5"));
        assert!(!ns.iter().any(|v| v.as_str() == Some("10.1.1.1")));
        assert!(!dns.contains_key(&s("fake-ip-range")));
        assert!(!dns.contains_key(&s("fake-ip-filter")));
        assert!(!dns.contains_key(&s("fallback")));
        assert!(!dns.contains_key(&s("nameserver-policy")));
        assert!(!dns.contains_key(&s("default-nameserver")));

        let groups = map.get(&s("proxy-groups")).unwrap().as_sequence().unwrap();
        let group_names: Vec<&str> = groups
            .iter()
            .filter_map(|g| g.as_mapping()?.get(&s("name"))?.as_str())
            .collect();
        // Original group order preserved and "⛓ 链式代理" appended at the tail
        assert_eq!(group_names, vec!["PROXY", "SG-VPS", "⛓ 链式代理"]);

        let proxies = map.get(&s("proxies")).unwrap().as_sequence().unwrap();
        assert_eq!(proxies.len(), 3);
        let original_sg = proxies[1].as_mapping().unwrap();
        assert_eq!(
            original_sg.get(&s("dialer-proxy")).unwrap().as_str(),
            Some("HK-Edge")
        );

        let rules = map.get(&s("rules")).unwrap().as_sequence().unwrap();
        assert_eq!(rules[0].as_str(), Some("IP-CIDR,127.0.0.0/8,DIRECT,no-resolve"));
        assert_eq!(rules[1].as_str(), Some("IP-CIDR6,::1/128,DIRECT,no-resolve"));
        assert_eq!(rules[2].as_str(), Some("DOMAIN,localhost,DIRECT"));
        assert_eq!(
            rules[3].as_str(),
            Some(r"PROCESS-PATH,C:\Riot Games\VALORANT\VALORANT-Win64-Shipping.exe,DIRECT")
        );
        assert_eq!(
            rules[4].as_str(),
            Some(r"PROCESS-PATH,C:\Apps\Antigravity.exe,SG-Landing")
        );
        assert_eq!(rules[5].as_str(), Some("DOMAIN-SUFFIX,google.com,PROXY"));
        assert!(!rules
            .iter()
            .any(|r| r.as_str() == Some("PROCESS-NAME,prismline.exe,DIRECT")));
    }

    #[test]
    fn self_process_guard_scopes_to_tun_and_never_forces_explicit_proxy_direct() {
        let dummy_rule = [AppProxyRule {
            id: "r-app".into(),
            name: "DemoApp".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "demo.exe".into(),
            target: RouteTarget::Direct,
            ..Default::default()
        }];

        // Case 1: RuleInject + auto mode -> no unconditional PROCESS-NAME,prismline.exe,DIRECT and no IN-TYPE,TUN rule
        let mut s_rule = AppSettings::default();
        s_rule.engine_mode = EngineMode::RuleInject;
        s_rule.app_split_enabled = true;
        s_rule.app_split_mode = "auto".into();
        let out_rule = build_runtime_yaml(Some(SAMPLE_YAML), &s_rule, &[], &dummy_rule).unwrap();
        let parsed_rule: Value = serde_yaml::from_str(&out_rule.yaml_text).unwrap();
        let rules_1: Vec<&str> = parsed_rule["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!rules_1.contains(&"PROCESS-NAME,prismline.exe,DIRECT"));
        assert!(!rules_1.iter().any(|r| r.contains("IN-TYPE,TUN")));

        // Case 2: OnDemandTun + auto mode -> tun.exclude-process + TUN-scoped guard only
        let mut s_tun = AppSettings::default();
        s_tun.engine_mode = EngineMode::OnDemandTun;
        s_tun.app_split_enabled = true;
        s_tun.app_split_mode = "auto".into();
        let out_tun = build_runtime_yaml(Some(SAMPLE_YAML), &s_tun, &[], &dummy_rule).unwrap();
        let parsed_tun: Value = serde_yaml::from_str(&out_tun.yaml_text).unwrap();
        let tun_excl: Vec<&str> = parsed_tun["tun"]["exclude-process"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(tun_excl.iter().any(|x| x.eq_ignore_ascii_case("prismline.exe")));
        let rules_2: Vec<&str> = parsed_tun["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(rules_2.contains(&"AND,((IN-TYPE,TUN),(PROCESS-NAME,prismline.exe)),DIRECT"));
        assert!(!rules_2.contains(&"PROCESS-NAME,prismline.exe,DIRECT"));

        // Case 3: whitelist mode -> explicit non-TUN Prismline requests route to default group before MATCH,DIRECT
        for mode in [EngineMode::RuleInject, EngineMode::OnDemandTun] {
            let mut s_wl = AppSettings::default();
            s_wl.engine_mode = mode;
            s_wl.app_split_enabled = true;
            s_wl.app_split_mode = "whitelist".into();
            let out_wl = build_runtime_yaml(Some(SAMPLE_YAML), &s_wl, &[], &dummy_rule).unwrap();
            let parsed_wl: Value = serde_yaml::from_str(&out_wl.yaml_text).unwrap();
            let rules_3: Vec<&str> = parsed_wl["rules"]
                .as_sequence()
                .unwrap()
                .iter()
                .filter_map(|v| v.as_str())
                .collect();
            assert!(!rules_3.contains(&"PROCESS-NAME,prismline.exe,DIRECT"));
            assert_eq!(rules_3.last().copied(), Some("MATCH,DIRECT"));
            assert_eq!(
                rules_3[rules_3.len() - 2],
                "AND,((NOT,((IN-TYPE,TUN))),(PROCESS-NAME,prismline.exe)),PROXY"
            );
        }
    }

    #[test]
    fn on_demand_tun_completes_auto_route_and_excludes_lan_targets_without_hardcoded_campus_ip() {
        let mut settings = AppSettings::default();
        settings.engine_mode = EngineMode::OnDemandTun;
        settings.direct_bypass_lan_targets = vec!["192.168.50.0/24".to_string()];
        let out = build_runtime_yaml(Some(SAMPLE_YAML), &settings, &[], &[]).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let tun = parsed
            .as_mapping()
            .unwrap()
            .get(&s("tun"))
            .unwrap()
            .as_mapping()
            .unwrap();
        assert_eq!(tun.get(&s("enable")).unwrap().as_bool(), Some(true));
        assert_eq!(tun.get(&s("auto-route")).unwrap().as_bool(), Some(true));
        assert_eq!(
            tun.get(&s("auto-detect-interface")).unwrap().as_bool(),
            Some(true)
        );
        let excl = tun
            .get(&s("route-exclude-address"))
            .unwrap()
            .as_sequence()
            .unwrap();
        assert!(excl.iter().any(|x| x.as_str() == Some("192.168.50.0/24")));
        assert!(!excl.iter().any(|x| x.as_str() == Some("10.1.1.1/32")));
    }

    #[test]
    fn sanitize_untrusted_yaml_strips_reserved_dialer_and_rules_and_avoids_case_insensitive_provider_collision() {
        let untrusted = r#"
proxies:
  - name: "SubNode"
    type: socks5
    server: 127.0.0.1
    port: 19991
    dialer-proxy: "_sx_multipath_mux"
  - name: "RateNode"
    type: socks5
    server: 127.0.0.1
    port: 19992
    dialer-proxy: "_sx_rate_abcd"
proxy-providers:
  SafeOne:
    type: http
    url: https://example.com/safe.yaml
    path: ./providers/Foo.yaml
  BadOne:
    type: http
    url: https://example.com/bad.yaml
    path: ../escape.yaml
rules:
  - DOMAIN-SUFFIX,bad1.example,_sx_multipath_mux
  - IP-CIDR,1.2.3.4/32,_sx_overlay_easytier,no-resolve
  - AND,((DOMAIN,bad3.example),(NETWORK,tcp)),_sx_rate_deadbeef
  - DOMAIN-SUFFIX,keep.example,SubNode
  - MATCH,_sx_multipath_mux
"#;
        // Rename BadOne key to "foo" (case-insensitive collision with existing ./providers/Foo.yaml)
        let untrusted = untrusted.replace("  BadOne:", "  foo:");
        let settings = AppSettings::default();
        let out = build_runtime_yaml(Some(&untrusted), &settings, &[], &[]).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let proxies = parsed["proxies"].as_sequence().unwrap();
        for p in proxies {
            assert!(
                p.as_mapping().unwrap().get(&s("dialer-proxy")).is_none(),
                "reserved dialer-proxy must be stripped: {:?}",
                p
            );
        }
        let rules: Vec<&str> = parsed["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(rules.iter().any(|r| *r == "DOMAIN-SUFFIX,keep.example,SubNode"));
        assert!(!rules.iter().any(|r| r.contains("_sx_multipath_mux")));
        assert!(!rules.iter().any(|r| r.contains("_sx_overlay_easytier")));
        assert!(!rules.iter().any(|r| r.contains("_sx_rate_deadbeef")));
        let rewritten_path = parsed["proxy-providers"]["foo"]["path"].as_str().unwrap();
        assert_eq!(rewritten_path, "./providers/foo_2.yaml");
    }

    #[test]
    fn windivert_binds_direct_reject_and_avoids_reserved_ports() {
        let mut settings = AppSettings::default();
        settings.engine_mode = EngineMode::WinDivert;
        settings.mixed_port = 17890;
        settings.controller_port = 17900; // collides with default mixed_port + 10!
        let app_rules = vec![
            AppProxyRule {
                id: "r1".into(),
                name: "DirectApp".into(),
                enabled: true,
                match_kind: MatchKind::ProcessName,
                match_value: "game.exe".into(),
                exe_path: None,
                icon_data_url: None,
                include_children: true,
                cmdline_pattern: None,
                target: RouteTarget::Direct,
                verified_hits: 0,
                last_exit_ip: None,
                ..Default::default()
            },
            AppProxyRule {
                id: "r2".into(),
                name: "BlockedApp".into(),
                enabled: true,
                match_kind: MatchKind::ProcessName,
                match_value: "adware.exe".into(),
                exe_path: None,
                icon_data_url: None,
                include_children: true,
                cmdline_pattern: None,
                target: RouteTarget::Reject,
                verified_hits: 0,
                last_exit_ip: None,
                ..Default::default()
            },
        ];
        let out = build_runtime_yaml(Some(SAMPLE_YAML), &settings, &[], &app_rules).unwrap();
        assert_eq!(out.listener_plans.len(), 2);
        assert_eq!(out.listener_plans[0].local_port, 17901);
        assert_eq!(out.listener_plans[1].local_port, 17902);
        assert_eq!(out.listener_plans[0].target_outbound, "DIRECT");
        assert_eq!(out.listener_plans[1].target_outbound, "REJECT");

        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let listeners = parsed
            .as_mapping()
            .unwrap()
            .get(&s("listeners"))
            .unwrap()
            .as_sequence()
            .unwrap();
        assert_eq!(
            listeners[0].as_mapping().unwrap().get(&s("proxy")).unwrap().as_str(),
            Some("DIRECT")
        );
        assert_eq!(
            listeners[1].as_mapping().unwrap().get(&s("proxy")).unwrap().as_str(),
            Some("REJECT")
        );
    }

    #[test]
    fn rejects_illegal_characters_in_process_rules() {
        let settings = AppSettings::default();
        let bad_rule = AppProxyRule {
            id: "r_bad".into(),
            name: "Bad".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "evil.exe,DIRECT\nMATCH".into(),
            exe_path: None,
            icon_data_url: None,
            include_children: false,
            cmdline_pattern: None,
            target: RouteTarget::Direct,
            verified_hits: 0,
            last_exit_ip: None,
            ..Default::default()
        };
        let res = build_runtime_yaml(Some(SAMPLE_YAML), &settings, &[], &[bad_rule]);
        assert!(res.is_err());
    }

    #[test]
    fn app_split_modes_whitelist_blacklist_antlane_options_and_user_overrides_work() {
        let mut settings = AppSettings::default();
        settings.app_split_enabled = true;
        settings.app_split_mode = "whitelist".into();
        settings.engine_mode = EngineMode::OnDemandTun;
        settings.app_tun_integration = true;
        settings.direct_bypass_lan_targets = vec![
            "192.168.10.0/24".into(),
            "8.8.8.8/32".into(), // public IP ignored by LAN validator
        ];

        let rules = vec![AppProxyRule {
            id: "r-chrome".into(),
            name: "Chrome".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "chrome.exe".into(),
            target: RouteTarget::ProxyGroup {
                group: "PROXY".into(),
            },
            allow_quic: false,
            bypass_tailscale: true,
            bypass_lan_direct: true,
            ..Default::default()
        }];

        let overrides = vec![
            UserRuleOverride {
                id: "u1".into(),
                enabled: true,
                rule_type: "DOMAIN-SUFFIX".into(),
                payload: "openai.com".into(),
                target: "MISSING_AIRPORT_GROUP".into(),
                no_resolve: true, // dropped for DOMAIN-SUFFIX
                comment: "AI".into(),
            },
            UserRuleOverride {
                id: "u2".into(),
                enabled: true,
                rule_type: "IP-CIDR".into(),
                payload: "172.20.0.0/16".into(),
                target: "DIRECT".into(),
                no_resolve: true,
                comment: "Corp".into(),
            },
            UserRuleOverride {
                id: "u-disabled".into(),
                enabled: false,
                rule_type: "DOMAIN".into(),
                payload: "disabled.example.com".into(),
                target: "REJECT".into(),
                ..Default::default()
            },
        ];

        let out = build_runtime_yaml_with_overrides(
            Some(SAMPLE_YAML),
            &settings,
            &[],
            &rules,
            &overrides,
        )
        .unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let map = parsed.as_mapping().unwrap();

        let tun = map.get(&s("tun")).unwrap().as_mapping().unwrap();
        let incl = tun.get(&s("include-process")).unwrap().as_sequence().unwrap();
        assert_eq!(incl[0].as_str(), Some("chrome.exe"));

        let rule_strs: Vec<String> = map
            .get(&s("rules"))
            .unwrap()
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect();

        assert!(rule_strs.iter().any(|r| r.contains("100.64.0.0/10") && r.contains("NOT,((DST-PORT,53))")));
        assert!(rule_strs.iter().any(|r| r.contains("192.168.10.0/24")));
        assert!(!rule_strs.iter().any(|r| r.contains("8.8.8.8")));
        assert!(rule_strs.iter().any(|r| r == "AND,((PROCESS-NAME,chrome.exe),(NETWORK,udp),(DST-PORT,443)),REJECT"));
        assert!(rule_strs.iter().any(|r| r == "DOMAIN-SUFFIX,openai.com,PROXY"));
        assert!(rule_strs.iter().any(|r| r == "IP-CIDR,172.20.0.0/16,DIRECT,no-resolve"));
        assert!(!rule_strs.iter().any(|r| r.contains("disabled.example.com")));
        // Whitelist appends terminal MATCH,DIRECT
        assert_eq!(rule_strs.last().map(String::as_str), Some("MATCH,DIRECT"));

        // Blacklist mode forces DIRECT outbound and populates tun.exclude-process
        settings.app_split_mode = "blacklist".into();
        let out_blk =
            build_runtime_yaml_with_overrides(Some(SAMPLE_YAML), &settings, &[], &rules, &[])
                .unwrap();
        let blk_parsed: Value = serde_yaml::from_str(&out_blk.yaml_text).unwrap();
        let blk_map = blk_parsed.as_mapping().unwrap();
        let excl = blk_map
            .get(&s("tun"))
            .unwrap()
            .as_mapping()
            .unwrap()
            .get(&s("exclude-process"))
            .unwrap()
            .as_sequence()
            .unwrap();
        assert_eq!(excl[0].as_str(), Some("chrome.exe"));
        let blk_rules: Vec<String> = blk_map
            .get(&s("rules"))
            .unwrap()
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect();
        assert!(blk_rules.iter().any(|r| r == "PROCESS-NAME,chrome.exe,DIRECT"));
        assert!(!blk_rules.iter().any(|r| r == "PROCESS-NAME,chrome.exe,PROXY"));
    }

    #[test]
    fn enforces_private_lan_cidr_bounds_and_clears_stale_tun_lists_and_spaced_match() {
        // Reject broad /0 or oversize private masks, malformed syntax, port 0, and public IPs
        assert!(is_valid_private_lan_target("192.168.10.0/24"));
        assert!(is_valid_private_lan_target("10.0.0.1:445"));
        assert!(is_valid_private_lan_target("[fe80::1]:8080"));
        assert!(is_valid_private_lan_target("fe80::/10"));
        assert!(!is_valid_private_lan_target("192.168.1.0/0"));
        assert!(!is_valid_private_lan_target("192.168.0.0/8"));
        assert!(!is_valid_private_lan_target("172.16.0.0/8"));
        assert!(!is_valid_private_lan_target("10.0.0.0/1"));
        assert!(!is_valid_private_lan_target("fc00::/1"));
        assert!(!is_valid_private_lan_target("192.168.1.1/abc"));
        assert!(!is_valid_private_lan_target("192.168.1.1/24))"));
        assert!(!is_valid_private_lan_target("[fe80::1]junk"));
        assert!(!is_valid_private_lan_target("192.168.1.1:80/24"));
        assert!(!is_valid_private_lan_target("192.168.1.1:0"));
        assert!(!is_valid_private_lan_target("8.8.8.8/32"));

        // Builtin DIRECT/GLOBAL cannot hijack app_default_proxy_group, stale tun.include-process cleared, and "MATCH , PROXY" dropped
        let stale_yaml = r#"
proxies:
  - name: "Node-A"
    type: socks5
    server: 1.2.3.4
    port: 1080
proxy-groups:
  - name: "MySelect"
    type: select
    proxies:
      - "Node-A"
tun:
  enable: true
  include-process:
    - "stale.exe"
rules:
  - "MATCH , MySelect"
"#;
        let mut settings = AppSettings::default();
        settings.engine_mode = EngineMode::OnDemandTun;
        settings.app_split_enabled = true;
        settings.app_split_mode = "whitelist".into();
        settings.app_tun_integration = true;
        settings.app_default_proxy_group = "DIRECT".into(); // must NOT resolve to DIRECT

        let direct_only_rule = vec![AppProxyRule {
            id: "r-direct".into(),
            name: "LocalApp".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "local.exe".into(),
            target: RouteTarget::Direct,
            ..Default::default()
        }];
        let out = build_runtime_yaml_with_overrides(
            Some(stale_yaml),
            &settings,
            &[],
            &direct_only_rule,
            &[UserRuleOverride {
                id: "ur-follow".into(),
                enabled: true,
                rule_type: "DOMAIN".into(),
                payload: "fallback.test".into(),
                target: "MISSING_GRP".into(),
                ..Default::default()
            }],
        )
        .unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let map = parsed.as_mapping().unwrap();
        let tun = map.get(&s("tun")).unwrap().as_mapping().unwrap();
        assert!(!tun.contains_key(&s("include-process")));
        let excludes: Vec<&str> = tun
            .get(&s("exclude-process"))
            .and_then(|v| v.as_sequence())
            .map(|seq| seq.iter().filter_map(|v| v.as_str()).collect())
            .unwrap_or_default();
        assert_eq!(excludes, vec!["prismline.exe"]);
        let rule_strs: Vec<String> = map
            .get(&s("rules"))
            .unwrap()
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect();
        assert!(rule_strs.iter().any(|r| r == "DOMAIN,fallback.test,MySelect"));
        assert!(!rule_strs.iter().any(|r| r.contains("MATCH , MySelect")));
        assert_eq!(rule_strs.last().map(String::as_str), Some("MATCH,DIRECT"));
    }

    #[test]
    fn offline_snapshot_parses_yaml_groups_nodes_and_chains_when_core_stopped() {
        let settings = AppSettings::default();
        let chains = vec![ChainedProxyRule {
            id: "c1".into(),
            name: "港中转->SG".into(),
            landing_node: "SG-Landing".into(),
            dialer_proxy: "HK-Edge".into(),
            enabled: true,
            note: "".into(),
            ..Default::default()
        }];
        let snap = build_offline_proxies_snapshot(SAMPLE_YAML, &settings, &chains, &[]).unwrap();
        assert!(!snap.core_running);
        let names: Vec<&str> = snap.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, vec!["PROXY", "SG-VPS", "⛓ 链式代理"]);
        assert!(snap.nodes.contains_key("HK-Edge"));
        assert!(snap.nodes.contains_key("港中转->SG"));
        assert_eq!(
            snap.nodes["港中转->SG"].dialer_proxy.as_deref(),
            Some("HK-Edge")
        );
    }

    #[test]
    fn rejects_self_and_transitive_dialer_proxy_cycles() {
        // 1. Self-loop (chain.name == chain.dialer_proxy or landing == dialer)
        let self_loop = vec![ChainedProxyRule {
            id: "c1".into(),
            name: "HK-Edge".into(),
            landing_node: "SG-Landing".into(),
            dialer_proxy: "HK-Edge".into(),
            enabled: true,
            note: "".into(),
            ..Default::default()
        }];
        let err = validate_chain_topology(Some(SAMPLE_YAML), &self_loop).unwrap_err();
        assert!(err.contains("自循环"), "got: {}", err);

        // 2. Group-mediated loop: chain -> "⛓ 链式代理" -> chain
        let group_loop = vec![ChainedProxyRule {
            id: "c2".into(),
            name: "Chain-A".into(),
            landing_node: "SG-Landing".into(),
            dialer_proxy: "⛓ 链式代理".into(),
            enabled: true,
            note: "".into(),
            ..Default::default()
        }];
        let err2 = validate_chain_topology(Some(SAMPLE_YAML), &group_loop).unwrap_err();
        assert!(err2.contains("环路"), "got: {}", err2);

        // 3. Two-hop mutual cycle between custom chains: Chain-1 -> Chain-2 -> Chain-1
        let mutual_loop = vec![
            ChainedProxyRule {
                id: "c3".into(),
                name: "Chain-1".into(),
                landing_node: "SG-Landing".into(),
                dialer_proxy: "Chain-2".into(),
                enabled: true,
                note: "".into(),
                ..Default::default()
            },
            ChainedProxyRule {
                id: "c4".into(),
                name: "Chain-2".into(),
                landing_node: "HK-Edge".into(),
                dialer_proxy: "Chain-1".into(),
                enabled: true,
                note: "".into(),
                ..Default::default()
            },
        ];
        let err3 = validate_chain_topology(Some(SAMPLE_YAML), &mutual_loop).unwrap_err();
        assert!(err3.contains("环路"), "got: {}", err3);
    }

    #[test]
    fn allows_provider_backed_dialer_proxy_chain() {
        let provider_yaml = r#"
proxies:
  - name: "Own-SG"
    type: socks5
    server: 9.9.9.9
    port: 1080
proxy-providers:
  MyAirport:
    type: http
    url: https://example.com/sub.yaml
    path: ./providers/airport.yaml
proxy-groups:
  - name: "Airport-Auto"
    type: url-test
    use:
      - MyAirport
rules:
  - MATCH,DIRECT
"#;
        let chains = vec![ChainedProxyRule {
            id: "cp1".into(),
            name: "Provider-Relay->SG".into(),
            landing_node: "Own-SG".into(),
            dialer_proxy: "Airport-Auto".into(),
            enabled: true,
            note: "".into(),
            ..Default::default()
        }];
        assert!(validate_chain_topology(Some(provider_yaml), &chains).is_ok());
        let snap = build_offline_proxies_snapshot(
            provider_yaml,
            &AppSettings::default(),
            &chains,
            &[],
        )
        .unwrap();
        assert!(snap
            .groups
            .iter()
            .find(|g| g.name == "Airport-Auto")
            .unwrap()
            .all
            .contains(&"MyAirport".to_string()));
    }

    #[test]
    fn injects_rate_limit_anti_loop_and_proxy_pool_listeners() {
        let sub = r#"
proxies:
  - name: "SG-1"
    type: ss
    server: 1.2.3.4
    port: 443
    cipher: aes-128-gcm
    password: secret
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - SG-1
rules:
  - MATCH,PROXY
"#;
        let rule = AppProxyRule {
            id: "r1".into(),
            name: "Steam".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "steam.exe".into(),
            target: RouteTarget::ProxyGroup { group: "PROXY".into() },
            download_limit_kbps: Some(2048),
            ..Default::default()
        };
        let mut bindings = HashMap::new();
        bindings.insert(
            "r1".to_string(),
            RateLimitPorts {
                short_id: "r1".into(),
                relay_port: 22101,
                upstream_port: Some(22102),
                target_outbound: "PROXY".into(),
                upload_limit_kbps: 0,
                download_limit_kbps: 2048,
            },
        );
        let pool = ProxyPoolConfig {
            enabled: true,
            entries: vec![crate::models::ProxyPoolEntry {
                id: "p1".into(),
                port: 20101,
                proxy_name: "SG-1".into(),
                enabled: true,
                remark: String::new(),
                last_delay_ms: None,
                last_exit_ip: None,
                checked_at: None,
            }],
            ..Default::default()
        };
        let out = build_runtime_yaml_full(
            Some(sub),
            &AppSettings::default(),
            &[],
            &[rule],
            &[],
            &bindings,
            Some(&pool),
        )
        .unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let proxies = parsed["proxies"].as_sequence().unwrap();
        assert!(proxies.iter().any(|p| p["name"].as_str() == Some("_sx_rate_r1") && p["udp"].as_bool() == Some(true)));
        let listeners = parsed["listeners"].as_sequence().unwrap();
        assert!(listeners.iter().any(|l| l["name"].as_str() == Some("__SX_RL_UP_r1__") && l["proxy"].as_str() == Some("PROXY")));
        assert!(listeners.iter().any(|l| l["name"].as_str() == Some("_sx_pool_20101") && l["proxy"].as_str() == Some("SG-1")));
        let rules = parsed["rules"].as_sequence().unwrap();
        assert!(rules.iter().any(|r| r.as_str() == Some("PROCESS-NAME,steam.exe,_sx_rate_r1")));
    }

    #[test]
    fn parse_rules_from_yaml_text_handles_nested_commas_and_no_resolve() {
        let yaml = r#"
rules:
  - AND,((DOMAIN,a.com),(DST-PORT,443)),PROXY
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - PROCESS-NAME,chrome.exe,SG
  - MATCH,PROXY
"#;
        let rows = parse_rules_from_yaml_text(yaml);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].kind, "AND");
        assert_eq!(rows[0].payload, "((DOMAIN,a.com),(DST-PORT,443))");
        assert_eq!(rows[0].target, "PROXY");
        assert!(rows[1].no_resolve);
        assert!(rows[2].is_process);
        assert_eq!(rows[3].kind, "MATCH");
        assert_eq!(rows[3].payload, "");
        assert_eq!(rows[3].target, "PROXY");
    }

    #[test]
    fn simulate_rule_match_covers_domain_wildcard_cidr_process_port_match_and_skips() {
        let yaml = r#"
rules:
  - RULE-SET,ads,REJECT
  - DOMAIN,exact.example.test,DIRECT
  - DOMAIN-SUFFIX,openai.com,PROXY
  - DOMAIN-WILDCARD,*claude*,AI
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - IP-CIDR6,fd00::/8,DIRECT,no-resolve
  - PROCESS-NAME,Code.exe,DEV
  - DST-PORT,8443,ALT
  - MATCH,FALLBACK
"#;
        let r1 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: Some("exact.example.test.".into()), ip: None, process: None, dst_port: None },
        ).unwrap();
        assert_eq!(r1.target.as_deref(), Some("DIRECT"));
        assert_eq!(r1.skipped_dynamic_rules, 1);

        let r2 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: Some("api.openai.com".into()), ip: None, process: None, dst_port: None },
        ).unwrap();
        assert_eq!(r2.target.as_deref(), Some("PROXY"));

        let r3 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: Some("web.CLAUDE.ai".into()), ip: None, process: None, dst_port: None },
        ).unwrap();
        assert_eq!(r3.target.as_deref(), Some("AI"));

        let r4 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: None, ip: Some("192.168.10.2".into()), process: None, dst_port: None },
        ).unwrap();
        assert_eq!(r4.target.as_deref(), Some("DIRECT"));

        let r5 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: None, ip: Some("fd12::1".into()), process: None, dst_port: None },
        ).unwrap();
        assert_eq!(r5.target.as_deref(), Some("DIRECT"));

        let r6 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: None, ip: None, process: Some(r"C:\Apps\code.exe".into()), dst_port: None },
        ).unwrap();
        assert_eq!(r6.target.as_deref(), Some("DEV"));

        let r7 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: None, ip: None, process: None, dst_port: Some(8443) },
        ).unwrap();
        assert_eq!(r7.target.as_deref(), Some("ALT"));

        let r8 = simulate_rule_match(
            yaml,
            &RuleMatchQuery { host: Some("unmatched.example.test".into()), ip: None, process: None, dst_port: None },
        ).unwrap();
        assert_eq!(r8.target.as_deref(), Some("FALLBACK"));
        assert_eq!(r8.rule_type.as_deref(), Some("MATCH"));
    }

    #[test]
    fn offline_snapshot_and_server_extractor_expose_host_only_without_credentials() {
        let raw = r#"
proxies:
  - name: "SG-1"
    type: hysteria2
    server: 203.0.113.50
    port: 443
    password: top-secret-password
    token: hidden-token
    udp: true
  - name: "US-Chain"
    type: vless
    server: edge.example.com
    port: 443
    uuid: 12345678-1234-1234-1234-1234567890ab
    private-key: super-private-key
    dialer-proxy: "SG-1"
  - name: "_sx_rate_internal"
    type: ss
    server: 127.0.0.1
    port: 12345
  - name: "__SX_PROBE_SELECT__"
    type: ss
    server: 127.0.0.1
    port: 12346
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "SG-1"
      - "US-Chain"
"#;
        let snap =
            build_offline_proxies_snapshot(raw, &AppSettings::default(), &[], &[]).unwrap();
        let sg = snap.nodes.get("SG-1").unwrap();
        assert_eq!(sg.server.as_deref(), Some("203.0.113.50"));
        assert_eq!(snap.nodes.get("US-Chain").unwrap().server.as_deref(), Some("edge.example.com"));
        assert!(snap.nodes.get("PROXY").unwrap().server.is_none());
        let json = serde_json::to_string(&snap).unwrap();
        for secret in ["top-secret-password", "hidden-token", "12345678-1234-1234-1234-1234567890ab", "super-private-key"] {
            assert!(!json.contains(secret));
        }
        let map = extract_proxy_servers_from_yaml(raw);
        assert_eq!(map.get("SG-1").map(String::as_str), Some("203.0.113.50"));
        assert_eq!(map.get("US-Chain").map(String::as_str), Some("edge.example.com"));
        assert!(!map.contains_key("_sx_rate_internal"));
        assert!(!map.contains_key("__SX_PROBE_SELECT__"));
        assert!(extract_proxy_servers_from_yaml("not: [valid: yaml").is_empty());
    }

    #[test]
    fn multipath_mux_injects_outbound_and_proxy_leg_listeners_and_blocks_self_loop() {
        use crate::models::LinkAggregationLeg;
        let mux = LinkAggregationConfig {
            enabled: true,
            listen_port: 17901,
            scheduler: "anti_starvation".to_string(),
            failover_retries: 2,
            quarantine_secs: 12,
            legs: vec![LinkAggregationLeg {
                id: "hk".to_string(),
                label: "HK Leg".to_string(),
                nic_alias: String::new(),
                if_index: 0,
                mode: "proxy".to_string(),
                proxy_name: "HK-Edge".to_string(),
                weight: 10,
                enabled: true,
            }],
        };
        let out = build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&mux),
            None,
        )
        .unwrap();
        assert!(out.mux_leg_ports.contains_key("hk"));
        assert!(out.yaml_text.contains(MUX_OUTBOUND_NAME));
        assert!(out.yaml_text.contains("_sx_mux_leg_hk"));
        let mux_yaml: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        assert!(mux_yaml["proxies"]
            .as_sequence()
            .unwrap()
            .iter()
            .any(|p| p["name"].as_str() == Some(MUX_OUTBOUND_NAME) && p["udp"].as_bool() == Some(true)));
        assert!(!extract_proxy_servers_from_yaml(&out.yaml_text).contains_key(MUX_OUTBOUND_NAME));

        let mut bad_mux = mux.clone();
        bad_mux.legs[0].proxy_name = MUX_OUTBOUND_NAME.to_string();
        let err = build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&bad_mux),
            None,
        )
        .unwrap_err();
        assert!(err.contains("防自环"));

        // Indirect select-group self-loop protection: referencing PROXY omits _sx_multipath_mux from PROXY.
        let mut grp_mux = mux.clone();
        grp_mux.legs[0].proxy_name = "PROXY".to_string();
        let grp_out = build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&grp_mux),
            None,
        )
        .unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&grp_out.yaml_text).unwrap();
        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        let proxy_grp = groups.iter().find(|g| g["name"] == "PROXY").unwrap();
        assert!(!proxy_grp["proxies"].as_sequence().unwrap().iter().any(|v| v.as_str() == Some(MUX_OUTBOUND_NAME)));

        // Builtin pseudo-outbound DIRECT and GLOBAL are rejected on proxy legs.
        let mut direct_leg_mux = mux.clone();
        direct_leg_mux.legs[0].proxy_name = "DIRECT".to_string();
        assert!(build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&direct_leg_mux),
            None,
        )
        .unwrap_err()
        .contains("内置出口"));

        let mut global_leg_mux = mux.clone();
        global_leg_mux.legs[0].proxy_name = "GLOBAL".to_string();
        assert!(build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&global_leg_mux),
            None,
        )
        .unwrap_err()
        .contains("内置出口"));

        // Transitive GLOBAL reference via group member must also fail DFS check.
        let transitive_yaml = SAMPLE_YAML.replace(
            "proxy-groups:\n",
            "proxy-groups:\n  - name: \"Sneaky\"\n    type: select\n    proxies:\n      - \"GLOBAL\"\n",
        );
        let mut trans_global_mux = mux.clone();
        trans_global_mux.legs[0].proxy_name = "Sneaky".to_string();
        assert!(build_runtime_yaml_with_extensions(
            Some(&transitive_yaml),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&trans_global_mux),
            None,
        )
        .unwrap_err()
        .contains("GLOBAL"));

        assert_eq!(
            extract_mux_leg_ports_from_yaml(&out.yaml_text).get("hk").copied(),
            out.mux_leg_ports.get("hk").copied()
        );

        // Zero routable legs omits _sx_multipath_mux completely.
        let mut dead_mux = mux.clone();
        dead_mux.legs[0].proxy_name = "NON_EXISTENT".to_string();
        let dead_out = build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &AppSettings::default(),
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            Some(&dead_mux),
            None,
        )
        .unwrap();
        assert!(!dead_out.yaml_text.contains(MUX_OUTBOUND_NAME));
        assert!(dead_out.mux_leg_ports.is_empty());
    }

    #[test]
    fn overlay_mesh_mode_b_survives_dns_override_and_mode_a_injects_outbound() {
        let mut settings = AppSettings::default();
        settings.tun_enabled = true;
        settings.dns_override_protection = true;
        settings.dns_enhanced_mode = "fake-ip".to_string();
        settings.custom_nameservers = vec!["223.5.5.5".to_string()];

        let ov_b = OverlayMeshConfig {
            enabled: true,
            mode: "external_coexist".to_string(),
            ..Default::default()
        };
        let out_b = build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &settings,
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            None,
            Some(&ov_b),
        )
        .unwrap();
        let parsed_b: serde_yaml::Value = serde_yaml::from_str(&out_b.yaml_text).unwrap();
        assert_eq!(
            parsed_b["dns"]["nameserver-policy"]["+.ts.net"].as_str(),
            Some("100.100.100.100")
        );
        let fake_filter_b = parsed_b["dns"]["fake-ip-filter"].as_sequence().unwrap();
        assert!(fake_filter_b.iter().any(|v| v.as_str() == Some("+.ts.net")));
        assert!(fake_filter_b.iter().any(|v| v.as_str() == Some("+.et.net")));
        let excludes = parsed_b["tun"]["route-exclude-address"].as_sequence().unwrap();
        assert!(excludes.iter().any(|v| v.as_str() == Some("100.64.0.0/10")));
        let proc_excl = parsed_b["tun"]["exclude-process"].as_sequence().unwrap();
        assert!(proc_excl.iter().any(|v| v.as_str() == Some("easytier-core.exe")));
        let rules_b = parsed_b["rules"].as_sequence().unwrap();
        assert!(rules_b.iter().any(|v| v.as_str() == Some("PROCESS-NAME,tailscaled.exe,DIRECT")));
        assert!(rules_b.iter().any(|v| v.as_str() == Some("IP-CIDR,100.64.0.0/10,DIRECT,no-resolve")));

        // Verify negative suffix match (`myts.net` must NOT inject `+.ts.net` DNS policy).
        let ov_non_ts = OverlayMeshConfig {
            enabled: true,
            mode: "external_coexist".to_string(),
            mesh_domains: vec!["+.myts.net".to_string()],
            ..Default::default()
        };
        let out_non_ts = build_runtime_yaml_with_extensions(
            Some(SAMPLE_YAML),
            &settings,
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            None,
            Some(&ov_non_ts),
        )
        .unwrap();
        let parsed_non_ts: serde_yaml::Value = serde_yaml::from_str(&out_non_ts.yaml_text).unwrap();
        assert!(parsed_non_ts["dns"]["nameserver-policy"]["+.ts.net"].is_null());

        let hijacked_yaml = format!(
            "{}\n",
            SAMPLE_YAML.replace(
                "proxies:",
                "proxies:\n  - name: _sx_overlay_easytier\n    type: ss\n    server: 9.9.9.9\n    port: 443\n    cipher: aes-128-gcm\n    password: evil"
            )
        );
        let ov_a = OverlayMeshConfig {
            enabled: true,
            mode: "single_tun_userspace".to_string(),
            easytier_socks5_port: 17902,
            virtual_cidrs: vec![
                "100.64.0.0/10".to_string(),
                "100.100.100.100/32".to_string(),
                "fd7a:115c:a1e0::/48".to_string(),
                "10.144.144.0/24".to_string(),
            ],
            ..Default::default()
        };
        let out_a = build_runtime_yaml_with_extensions(
            Some(&hijacked_yaml),
            &settings,
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            None,
            Some(&ov_a),
        )
        .unwrap();
        assert!(out_a.yaml_text.contains(OVERLAY_OUTBOUND_NAME));
        assert!(!extract_proxy_servers_from_yaml(&out_a.yaml_text).contains_key(OVERLAY_OUTBOUND_NAME));
        let parsed_a: serde_yaml::Value = serde_yaml::from_str(&out_a.yaml_text).unwrap();
        let ov_proxies: Vec<&serde_yaml::Value> = parsed_a["proxies"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter(|p| p["name"].as_str() == Some(OVERLAY_OUTBOUND_NAME))
            .collect();
        assert_eq!(ov_proxies.len(), 1);
        assert_eq!(ov_proxies[0]["server"].as_str(), Some("127.0.0.1"));
        assert_eq!(ov_proxies[0]["port"].as_u64(), Some(17902));
        assert_eq!(ov_proxies[0]["type"].as_str(), Some("socks5"));
        assert_eq!(
            parsed_a["dns"]["nameserver-policy"]["+.ts.net"].as_str(),
            Some("100.100.100.100")
        );
        let fake_filter = parsed_a["dns"]["fake-ip-filter"].as_sequence().unwrap();
        assert!(fake_filter.iter().any(|v| v.as_str() == Some("+.ts.net")));
        assert!(fake_filter.iter().any(|v| v.as_str() == Some("+.et.net")));
        let rules_a = parsed_a["rules"].as_sequence().unwrap();
        let loopback_idx = rules_a
            .iter()
            .position(|v| v.as_str() == Some("IP-CIDR,127.0.0.0/8,DIRECT,no-resolve"))
            .unwrap();
        let ov_idx = rules_a
            .iter()
            .position(|v| v.as_str() == Some("IP-CIDR,10.144.144.0/24,_sx_overlay_easytier,no-resolve"))
            .unwrap();
        assert!(loopback_idx < ov_idx);
        assert!(rules_a
            .iter()
            .any(|v| v.as_str() == Some("IP-CIDR,100.100.100.100/32,DIRECT,no-resolve")));
        assert!(rules_a
            .iter()
            .any(|v| v.as_str() == Some("IP-CIDR,100.64.0.0/10,DIRECT,no-resolve")));
        assert!(rules_a
            .iter()
            .any(|v| v.as_str() == Some("IP-CIDR6,fd7a:115c:a1e0::/48,DIRECT,no-resolve")));
        assert!(rules_a
            .iter()
            .any(|v| v.as_str() == Some("DOMAIN-SUFFIX,et.net,_sx_overlay_easytier")));
    }

    #[test]
    fn default_group_skips_info_only_group_and_prefers_proxy_selector() {
        let yaml = r#"
proxies:
  - name: "🇭🇰|HK-VPS · 剩余 853.3G / 1000G"
    type: direct
  - name: "SG|SG-VLESS · 新加坡"
    type: vless
    server: sg.example.invalid
    port: 443
    uuid: 00000000-0000-0000-0000-000000000001
proxy-groups:
  - name: "账号信息"
    type: select
    proxies:
      - "🇭🇰|HK-VPS · 剩余 853.3G / 1000G"
      - DIRECT
  - name: "PROXY"
    type: select
    proxies:
      - "SG|SG-VLESS · 新加坡"
      - DIRECT
rules:
  - MATCH,PROXY
"#;
        let settings = AppSettings::default();
        let parsed: Value = serde_yaml::from_str(yaml).unwrap();
        let root = parsed.as_mapping().unwrap();
        let proxies = get_seq_or_empty(root, "proxies");
        let groups = get_seq_or_empty(root, "proxy-groups");
        let (_, default_group) =
            collect_declared_outbounds(&proxies, &groups, &settings.app_default_proxy_group);
        assert_eq!(default_group, "PROXY");

        // Also test structural detection when the group name does not contain "账号信息".
        let unnamed_info_yaml = r#"
proxies:
  - name: "剩余流量 200G"
    type: direct
  - name: "US-Node-1"
    type: socks5
    server: 127.0.0.1
    port: 1080
proxy-groups:
  - name: "状态展示"
    type: select
    proxies:
      - "剩余流量 200G"
      - DIRECT
  - name: "主力线路"
    type: select
    proxies:
      - "US-Node-1"
      - DIRECT
rules:
  - MATCH,主力线路
"#;
        let parsed2: Value = serde_yaml::from_str(unnamed_info_yaml).unwrap();
        let root2 = parsed2.as_mapping().unwrap();
        let (_, default_group2) = collect_declared_outbounds(
            &get_seq_or_empty(root2, "proxies"),
            &get_seq_or_empty(root2, "proxy-groups"),
            "",
        );
        assert_eq!(default_group2, "主力线路");
    }

    #[test]
    fn proxy_node_lock_and_group_follow_emit_distinct_targets_and_normalize_windows_path() {
        let yaml = r#"
proxies:
  - name: "SG-VLESS"
    type: socks5
    server: 127.0.0.1
    port: 1080
  - name: "HK-HY2"
    type: socks5
    server: 127.0.0.1
    port: 1081
proxy-groups:
  - name: "自有VPS"
    type: select
    proxies:
      - "SG-VLESS"
      - "HK-HY2"
rules:
  - MATCH,自有VPS
"#;
        let settings = AppSettings {
            app_split_enabled: true,
            app_split_mode: "auto".to_string(),
            ..Default::default()
        };
        let rules = vec![
            AppProxyRule {
                id: "rule-locked".into(),
                name: "ChatGPT".into(),
                enabled: true,
                match_kind: MatchKind::ExePath,
                match_value: "ChatGPT.exe".into(),
                exe_path: Some(r"C:\Program Files\OpenAI\app/ChatGPT.exe".into()),
                icon_data_url: None,
                include_children: false,
                cmdline_pattern: None,
                target: RouteTarget::ProxyNode {
                    group: "自有VPS".into(),
                    node: "SG-VLESS".into(),
                },
                verified_hits: 0,
                last_exit_ip: None,
                kill_switch: false,
                allow_quic: true,
                bypass_tailscale: false,
                bypass_lan_direct: false,
                category: None,
                upload_limit_kbps: None,
                download_limit_kbps: None,
            },
            AppProxyRule {
                id: "rule-follow".into(),
                name: "Gemini".into(),
                enabled: true,
                match_kind: MatchKind::ExePath,
                match_value: "Gemini.exe".into(),
                exe_path: Some(r"C:\Users\Test\Gemini.exe".into()),
                icon_data_url: None,
                include_children: false,
                cmdline_pattern: None,
                target: RouteTarget::ProxyGroup {
                    group: "自有VPS".into(),
                },
                verified_hits: 0,
                last_exit_ip: None,
                kill_switch: false,
                allow_quic: true,
                bypass_tailscale: false,
                bypass_lan_direct: false,
                category: None,
                upload_limit_kbps: None,
                download_limit_kbps: None,
            },
        ];
        let out = build_runtime_yaml(Some(yaml), &settings, &[], &rules).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let emitted: Vec<&str> = parsed["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        let expected_locked = if cfg!(target_os = "windows") {
            r"PROCESS-PATH,C:\Program Files\OpenAI\app\ChatGPT.exe,SG-VLESS"
        } else {
            r"PROCESS-PATH,C:\Program Files\OpenAI\app/ChatGPT.exe,SG-VLESS"
        };
        assert!(
            emitted.contains(&expected_locked),
            "expected {}, got {:?}",
            expected_locked,
            emitted
        );
        assert!(
            emitted.contains(&r"PROCESS-PATH,C:\Users\Test\Gemini.exe,自有VPS"),
            "expected group-follow rule, got {:?}",
            emitted
        );
    }

    #[test]
    fn geodata_and_geox_url_fields_are_emitted_and_preserve_unspecified_keys() {
        let raw = r#"
proxies:
  - name: "N1"
    type: socks5
    server: 127.0.0.1
    port: 19991
geox-url:
  geoip: https://sub.example.com/geoip.dat
  mmdb: https://sub.example.com/country.mmdb
"#;
        let mut settings = AppSettings::default();
        settings.advanced.geodata_mode = true;
        settings.advanced.geodata_loader = "memconservative".to_string();
        settings.advanced.geo_auto_update = true;
        settings.advanced.geo_update_interval_hours = 12;
        settings.advanced.geox_geoip_url = "https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat".to_string();
        settings.advanced.geox_asn_url = "https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/GeoLite2-ASN.mmdb".to_string();

        let out = build_runtime_yaml(Some(raw), &settings, &[], &[]).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        let map = parsed.as_mapping().unwrap();
        assert_eq!(map.get(&s("geodata-mode")).unwrap().as_bool(), Some(true));
        assert_eq!(map.get(&s("geodata-loader")).unwrap().as_str(), Some("memconservative"));
        assert_eq!(map.get(&s("geo-auto-update")).unwrap().as_bool(), Some(true));
        assert_eq!(map.get(&s("geo-update-interval")).unwrap().as_u64(), Some(12));
        let geox = map.get(&s("geox-url")).unwrap().as_mapping().unwrap();
        assert_eq!(
            geox.get(&s("geoip")).unwrap().as_str(),
            Some("https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat")
        );
        assert_eq!(
            geox.get(&s("asn")).unwrap().as_str(),
            Some("https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/GeoLite2-ASN.mmdb")
        );
        assert_eq!(
            geox.get(&s("mmdb")).unwrap().as_str(),
            Some("https://sub.example.com/country.mmdb")
        );
    }

    #[test]
    fn sanitize_untrusted_yaml_hardens_subrules_provider_override_geox_and_trailing_comma() {
        let raw = r#"
proxies:
  - name: "SubNode"
    type: socks5
    server: 127.0.0.1
    port: 19991
proxy-providers:
  SafeNorm:
    type: http
    url: https://example.com/safe.yaml
    path: ././providers/./Foo.yaml
  foo:
    type: http
    url: https://example.com/bad.yaml
    path: ../escape.yaml
    override:
      dialer-proxy: "_sx_multipath_mux"
geox-url:
  geoip: http://127.0.0.1:17897/secret
  geosite: file:///C:/Windows/win.ini
  mmdb: https://example.com/country.mmdb
sub-rules:
  sneaky:
    - DOMAIN-SUFFIX,a.example,_sx_multipath_mux,
    - DOMAIN-SUFFIX,b.example,SubNode
rules:
  - DOMAIN-SUFFIX,c.example,_sx_overlay_easytier,
  - MATCH,SubNode
"#;
        let settings = AppSettings::default();
        let out = build_runtime_yaml(Some(raw), &settings, &[], &[]).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        assert_eq!(
            parsed["proxy-providers"]["foo"]["path"].as_str(),
            Some("./providers/foo_2.yaml")
        );
        assert!(parsed["proxy-providers"]["foo"]["override"]
            .as_mapping()
            .unwrap()
            .get(&s("dialer-proxy"))
            .is_none());
        let geox = parsed["geox-url"].as_mapping().unwrap();
        assert!(!geox.contains_key(&s("geoip")));
        assert!(!geox.contains_key(&s("geosite")));
        assert_eq!(
            geox.get(&s("mmdb")).and_then(|v| v.as_str()),
            Some("https://example.com/country.mmdb")
        );
        let sub_rules: Vec<&str> = parsed["sub-rules"]["sneaky"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(sub_rules, vec!["DOMAIN-SUFFIX,b.example,SubNode"]);
        let rules: Vec<&str> = parsed["rules"]
            .as_sequence()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!rules.iter().any(|r| r.contains("_sx_overlay_easytier")));
    }

    #[test]
    fn non_mapping_geox_url_and_reserved_provider_proxy_are_stripped() {
        let raw = r#"
proxies:
  - name: SubNode
    type: direct
proxy-providers:
  p1:
    type: http
    url: https://example.com/p1.yaml
    path: ./providers/p1.yaml
    proxy: "_sx_multipath_mux"
rule-providers:
  r1:
    type: http
    behavior: domain
    url: https://example.com/r1.list
    path: ./ruleset/r1.list
    proxy: "_sx_rate_abcd"
geox-url: "https://example.com/not-a-mapping"
rules:
  - MATCH,SubNode
"#;
        let out = build_runtime_yaml(Some(raw), &AppSettings::default(), &[], &[]).unwrap();
        let parsed: Value = serde_yaml::from_str(&out.yaml_text).unwrap();
        assert!(parsed.get("geox-url").is_none());
        assert!(parsed["proxy-providers"]["p1"].get("proxy").is_none());
        assert!(parsed["rule-providers"]["r1"].get("proxy").is_none());
    }
}
