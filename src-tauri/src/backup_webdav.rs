use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use chrono::Utc;
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::{Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::models::{
    AppProxyRule, AppSettings, ChainedProxyRule, LinkAggregationConfig, OverlayMeshConfig,
    ProfileStore, ProxyPoolConfig, UserRuleOverride, WebDavConfig,
};
use crate::multipath_mux::{
    save_link_aggregation_config, validate_link_aggregation_config, LINK_AGGREGATION_FILE,
};
use crate::node_monitor::{
    save_node_monitor_config, validate_vps_host, NodeMonitorConfig, NODE_MONITOR_FILE,
};
use crate::overlay_mesh::{
    save_overlay_mesh_config, validate_overlay_mesh_config, OVERLAY_MESH_FILE,
};
use crate::proxy_pool::{save_proxy_pool, PROXY_POOL_FILE};
use crate::storage::{
    atomic_write_str, load_app_rules, load_chains, load_group_selections, load_profile_store,
    load_settings, load_user_rules, safe_profile_yaml_path, save_app_rules, save_chains,
    save_group_selections, save_profile_store, save_settings, save_user_rules, validate_safe_id,
};

pub const MAX_BACKUP_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PROPFIND_XML_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullBackupBundle {
    pub version: u32,
    pub created_at: String,
    pub settings: AppSettings,
    pub profiles: ProfileStore,
    #[serde(default)]
    pub profile_yamls: HashMap<String, String>,
    #[serde(default)]
    pub app_rules: Vec<AppProxyRule>,
    #[serde(default)]
    pub chains: Vec<ChainedProxyRule>,
    #[serde(default)]
    pub user_rules: Vec<UserRuleOverride>,
    #[serde(default)]
    pub group_selections: HashMap<String, String>,
    #[serde(default)]
    pub proxy_pool: Option<ProxyPoolConfig>,
    #[serde(default)]
    pub node_monitor: Option<NodeMonitorConfig>,
    #[serde(default)]
    pub link_aggregation: Option<LinkAggregationConfig>,
    #[serde(default)]
    pub overlay_mesh: Option<OverlayMeshConfig>,
    #[serde(default)]
    pub overrides: Option<crate::overrides::OverrideStore>,
    #[serde(default)]
    pub override_files: HashMap<String, String>,
}

fn load_proxy_pool_if_exists(base: &Path) -> Option<ProxyPoolConfig> {
    let p = base.join(PROXY_POOL_FILE);
    if !p.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&p).ok()?;
    serde_json::from_str::<ProxyPoolConfig>(&raw).ok()
}

fn load_node_monitor_if_exists(base: &Path) -> Option<NodeMonitorConfig> {
    let p = base.join(NODE_MONITOR_FILE);
    if !p.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&p).ok()?;
    let mut cfg = serde_json::from_str::<NodeMonitorConfig>(&raw).ok()?;
    cfg.normalize();
    Some(cfg)
}

fn load_link_aggregation_if_exists(base: &Path) -> Option<LinkAggregationConfig> {
    let p = base.join(LINK_AGGREGATION_FILE);
    if !p.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&p).ok()?;
    let mut cfg = serde_json::from_str::<LinkAggregationConfig>(&raw).ok()?;
    cfg.normalize();
    Some(cfg)
}

fn load_overlay_mesh_if_exists(base: &Path) -> Option<OverlayMeshConfig> {
    let p = base.join(OVERLAY_MESH_FILE);
    if !p.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&p).ok()?;
    let mut cfg = serde_json::from_str::<OverlayMeshConfig>(&raw).ok()?;
    cfg.normalize();
    Some(cfg)
}

pub fn build_backup_bundle(base: &Path, include_webdav_password: bool) -> Result<String, String> {
    let mut settings = load_settings(base);
    if !include_webdav_password {
        settings.webdav.password.clear();
    }
    let profiles = load_profile_store(base);
    let mut profile_yamls = HashMap::new();
    for p in &profiles.profiles {
        if let Ok(path) = safe_profile_yaml_path(base, &p.id) {
            if let Ok(txt) = fs::read_to_string(path) {
                profile_yamls.insert(p.id.clone(), txt);
            }
        }
    }
    let mut proxy_pool = load_proxy_pool_if_exists(base);
    let node_monitor = load_node_monitor_if_exists(base);
    let link_aggregation = load_link_aggregation_if_exists(base);
    let mut overlay_mesh = load_overlay_mesh_if_exists(base);
    let overrides = if crate::overrides::overrides_index_path(base).is_file() {
        Some(crate::overrides::load_overrides_store(base))
    } else {
        None
    };
    let mut override_files = HashMap::new();
    if let Some(ref ov_store) = overrides {
        for item in &ov_store.items {
            if let Ok(content) = crate::overrides::read_override_content(base, &item.id) {
                override_files.insert(item.id.clone(), content);
            }
        }
    }
    if !include_webdav_password {
        if let Some(ref mut pool) = proxy_pool {
            pool.auth_pass.clear();
        }
        if let Some(ref mut ov) = overlay_mesh {
            ov.easytier_network_secret.clear();
        }
    }
    let bundle = FullBackupBundle {
        version: 1,
        created_at: Utc::now().to_rfc3339(),
        settings,
        profiles,
        profile_yamls,
        app_rules: load_app_rules(base),
        chains: load_chains(base),
        user_rules: load_user_rules(base),
        group_selections: load_group_selections(base),
        proxy_pool,
        node_monitor,
        link_aggregation,
        overlay_mesh,
        overrides,
        override_files,
    };
    let json = serde_json::to_string_pretty(&bundle)
        .map_err(|e| format!("生成备份 JSON 失败: {}", e))?;
    if json.len() > MAX_BACKUP_BYTES {
        return Err("备份体积超过 32 MB 安全上限".to_string());
    }
    Ok(json)
}

pub fn restore_backup_bundle_with_policy(
    base: &Path,
    raw_json: &str,
    force_disable_sysproxy: bool,
) -> Result<AppSettings, String> {
    if raw_json.len() > MAX_BACKUP_BYTES {
        return Err("备份文件超过 32 MB 安全上限".to_string());
    }
    let mut bundle: FullBackupBundle = serde_json::from_str(raw_json)
        .map_err(|e| format!("解析备份 JSON 失败: {}", e))?;
    if bundle.version == 0 {
        return Err("无效的备份版本号".to_string());
    }
    for p in &bundle.profiles.profiles {
        validate_safe_id(&p.id)?;
    }
    for id in bundle.profile_yamls.keys() {
        validate_safe_id(id)?;
    }
    // Preserve local WebDAV password only when URL & username match, preserve local mihomo binary path, and avoid flipping Windows System Proxy on restore.
    let existing_settings = load_settings(base);
    let same_webdav_target = bundle
        .settings
        .webdav
        .url
        .trim()
        .eq_ignore_ascii_case(existing_settings.webdav.url.trim())
        && bundle.settings.webdav.username.trim() == existing_settings.webdav.username.trim();
    if same_webdav_target
        && bundle.settings.webdav.password.is_empty()
        && !existing_settings.webdav.password.is_empty()
    {
        bundle.settings.webdav.password = existing_settings.webdav.password;
    }
    if let (Some(ref mut pool), Some(existing_pool)) =
        (&mut bundle.proxy_pool, load_proxy_pool_if_exists(base))
    {
        let same_pool_auth = pool.listen_host == existing_pool.listen_host
            && pool.auth_user.trim() == existing_pool.auth_user.trim();
        if same_pool_auth && pool.auth_pass.is_empty() && !existing_pool.auth_pass.is_empty() {
            pool.auth_pass = existing_pool.auth_pass;
        }
    }
    if let Some(ref mut nm) = bundle.node_monitor {
        for t in &nm.targets {
            validate_safe_id(&t.id)?;
            if t.kind.trim().eq_ignore_ascii_case("vps") {
                let host = t
                    .vps_host
                    .as_deref()
                    .ok_or_else(|| format!("备份中的 VPS 监控目标「{}」缺少主机地址", t.name))?;
                validate_vps_host(host)
                    .map_err(|e| format!("备份中的 VPS 监控目标「{}」地址无效：{}", t.name, e))?;
                if t.vps_port.unwrap_or(0) == 0 {
                    return Err(format!("备份中的 VPS 监控目标「{}」端口无效", t.name));
                }
            }
        }
        if !nm.policy.bandwidth_test_url.trim().is_empty() {
            crate::egress_probe::validate_custom_probe_url(nm.policy.bandwidth_test_url.trim())
                .map_err(|e| format!("备份中的节点监控测速地址无效：{}", e))?;
        }
        nm.normalize();
    }
    if let Some(ref mut mux) = bundle.link_aggregation {
        mux.normalize();
    }
    let existing_ov = load_overlay_mesh_if_exists(base);
    if let Some(ref mut ov) = bundle.overlay_mesh {
        ov.normalize();
        if ov.easytier_network_secret == "__REDACTED__" {
            ov.easytier_network_secret.clear();
        }
        if force_disable_sysproxy {
            let same_mesh_identity = !ov.easytier_network_name.trim().is_empty()
                && existing_ov.as_ref().is_some_and(|ex| {
                    ex.easytier_network_name.trim() == ov.easytier_network_name.trim()
                        && ex.easytier_peers == ov.easytier_peers
                });
            if same_mesh_identity && ov.easytier_network_secret.is_empty() {
                if let Some(ref ex) = existing_ov {
                    if !ex.easytier_network_secret.is_empty() {
                        ov.easytier_network_secret = ex.easytier_network_secret.clone();
                    }
                }
            }
            // External imports always keep local binary path and require explicit manual re-enable
            // (matching system_proxy_enabled = false) so imported port/IP/secret/mode cannot auto-spawn.
            ov.easytier_binary_path = existing_ov
                .as_ref()
                .map(|e| e.easytier_binary_path.clone())
                .unwrap_or_default();
            ov.managed_easytier_enabled = false;
        }
    }
    bundle.settings.mihomo_path = existing_settings.mihomo_path;
    if force_disable_sysproxy {
        bundle.settings.system_proxy_enabled = false;
        bundle.settings.system_proxy_mode = "off".to_string();
        // External imports must not silently register global Win32 hotkeys.
        bundle.settings.hotkeys = crate::models::HotkeyConfig::default();
    }
    bundle.settings.advanced.normalize();
    bundle.settings.normalize_engine_mode();
    bundle.settings.normalize_pac_fields();
    crate::hotkeys::normalize_hotkey_config(&mut bundle.settings.hotkeys);
    bundle.settings.floating_widget_x = bundle
        .settings
        .floating_widget_x
        .filter(|&x| x > -30000)
        .map(crate::clamp_floating_widget_coord);
    bundle.settings.floating_widget_y = bundle
        .settings
        .floating_widget_y
        .filter(|&y| y > -30000)
        .map(crate::clamp_floating_widget_coord);
    crate::commands::validate_settings_input(&bundle.settings)?;

    // Ensure active_id references a profile present in the restored store.
    if let Some(ref aid) = bundle.profiles.active_id {
        if !bundle.profiles.profiles.iter().any(|p| &p.id == aid) {
            bundle.profiles.active_id = bundle.profiles.profiles.first().map(|p| p.id.clone());
        }
    } else if !bundle.profiles.profiles.is_empty() {
        bundle.profiles.active_id = bundle.profiles.profiles.first().map(|p| p.id.clone());
    }

    for (id, yaml) in &bundle.profile_yamls {
        crate::yaml_engine::inspect_clash_yaml(yaml)
            .map_err(|e| format!("备份中的订阅 {} 校验失败: {}", id, e))?;
    }
    let active_yaml = bundle
        .profiles
        .active_id
        .as_ref()
        .and_then(|id| bundle.profile_yamls.get(id))
        .map(String::as_str);

    for chain in &bundle.chains {
        validate_safe_id(&chain.id)?;
        crate::yaml_engine::validate_rule_token("链式名称", &chain.name)?;
        let landing = crate::yaml_engine::validate_rule_token("落地节点", &chain.landing_node)?;
        let dialer = crate::yaml_engine::validate_rule_token("前置跳板", &chain.dialer_proxy)?;
        if landing == dialer {
            return Err(format!("备份中的链式规则 {} 落地节点与前置跳板不能相同", chain.name));
        }
    }
    if active_yaml.is_some() && !bundle.chains.is_empty() {
        crate::yaml_engine::validate_chain_topology(active_yaml, &bundle.chains)?;
    }
    for rule in &bundle.app_rules {
        validate_safe_id(&rule.id)?;
        crate::yaml_engine::validate_app_rule_inputs(rule)?;
    }
    for ur in &bundle.user_rules {
        validate_safe_id(&ur.id)?;
        let _ = crate::yaml_engine::validate_user_rule_override(ur)?;
    }
    let mux_port = bundle
        .link_aggregation
        .as_ref()
        .filter(|m| m.enabled && m.listen_port >= 1024)
        .map(|m| m.listen_port);
    let ov_port = bundle
        .overlay_mesh
        .as_ref()
        .filter(|o| {
            o.enabled && o.mode == "single_tun_userspace" && o.easytier_socks5_port >= 1024
        })
        .map(|o| o.easytier_socks5_port);
    if let Some(ref pool) = bundle.proxy_pool {
        let mut extra = Vec::new();
        if let Some(p) = mux_port {
            extra.push(p);
        }
        if let Some(p) = ov_port {
            extra.push(p);
        }
        crate::proxy_pool::validate_proxy_pool_config(pool, &bundle.settings, &extra)?;
    }
    if let Some(ref mux) = bundle.link_aggregation {
        let mut extra = Vec::new();
        if let Some(p) = ov_port {
            extra.push(p);
        }
        validate_link_aggregation_config(mux, &bundle.settings, bundle.proxy_pool.as_ref(), &extra)?;
    }
    if let Some(ref ov) = bundle.overlay_mesh {
        validate_overlay_mesh_config(
            ov,
            &bundle.settings,
            bundle.proxy_pool.as_ref(),
            bundle.link_aggregation.as_ref(),
            &[],
        )?;
    }
    // Validate imported overrides & files completely before mutating disk.
    for (oid, content) in &bundle.override_files {
        validate_safe_id(oid)?;
        if content.len() > crate::overrides::MAX_OVERRIDE_SOURCE_BYTES {
            return Err(format!("备份中的配置覆写 {} 超过 2 MiB 上限", oid));
        }
    }
    let mut normalized_override_files: HashMap<String, String> = HashMap::new();
    if let Some(ref mut ov_store) = bundle.overrides {
        if ov_store.items.len() > crate::overrides::MAX_OVERRIDES_COUNT {
            return Err(format!(
                "备份中的配置覆写数量超过 {} 条上限",
                crate::overrides::MAX_OVERRIDES_COUNT
            ));
        }
        let mut seen_ids = std::collections::HashSet::new();
        for item in &mut ov_store.items {
            item.id = validate_safe_id(&item.id)?.to_string();
            if !seen_ids.insert(item.id.clone()) {
                return Err(format!("备份中存在重复的配置覆写 ID: {}", item.id));
            }
            let clean_name = item.name.trim().to_string();
            let char_count = clean_name.chars().count();
            if char_count == 0 || char_count > 80 {
                return Err(format!("备份中的配置覆写「{}」名称长度非法", item.id));
            }
            item.name = clean_name;
            if item.scope == crate::overrides::OverrideScope::Profile {
                let pid = item
                    .profile_id
                    .as_deref()
                    .ok_or_else(|| format!("备份中的单订阅覆写「{}」缺少 profileId", item.name))?;
                item.profile_id = Some(validate_safe_id(pid)?.to_string());
            } else {
                item.profile_id = None;
            }
            if force_disable_sysproxy && item.kind == crate::overrides::OverrideKind::Js {
                // External imports must never auto-enable untrusted JS overrides.
                item.enabled = false;
                item.last_error = None;
            }
            let content = bundle
                .override_files
                .get(&item.id)
                .cloned()
                .unwrap_or_default();
            if item.kind == crate::overrides::OverrideKind::Yaml && !content.trim().is_empty() {
                crate::overrides::validate_override_yaml_text(
                    &content,
                    crate::overrides::MAX_OVERRIDE_SOURCE_BYTES,
                )
                .map_err(|e| format!("备份中的 YAML 覆写「{}」无效: {}", item.name, e))?;
            }
            normalized_override_files.insert(item.id.clone(), content);
        }
        ov_store.items.sort_by_key(|i| i.order);
    }
    let effective_active_yaml = if let Some(ref ov_store) = bundle.overrides {
        let merged = crate::overrides::apply_override_list_in_memory(
            &ov_store.items,
            &normalized_override_files,
            bundle.profiles.active_id.as_deref(),
            active_yaml.unwrap_or(""),
        )?;
        if merged.trim().is_empty() {
            None
        } else {
            Some(merged)
        }
    } else {
        active_yaml.map(str::to_string)
    };
    if effective_active_yaml.is_some()
        || bundle.link_aggregation.is_some()
        || bundle.overlay_mesh.is_some()
        || bundle.proxy_pool.is_some()
    {
        crate::yaml_engine::build_runtime_yaml_with_extensions(
            effective_active_yaml.as_deref(),
            &bundle.settings,
            &bundle.chains,
            &bundle.app_rules,
            &bundle.user_rules,
            &HashMap::new(),
            bundle.proxy_pool.as_ref(),
            bundle.link_aggregation.as_ref(),
            bundle.overlay_mesh.as_ref(),
        )
        .map_err(|e| format!("备份运行时配置合成校验失败: {}", e))?;
    }

    let mut keep_ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for p in &bundle.profiles.profiles {
        keep_ids.insert(p.id.as_str());
    }
    for id in bundle.profile_yamls.keys() {
        keep_ids.insert(id.as_str());
    }
    for (id, yaml) in &bundle.profile_yamls {
        let path = safe_profile_yaml_path(base, id)?;
        atomic_write_str(&path, yaml)?;
    }
    let profiles_dir = base.join("profiles");
    if let Ok(entries) = fs::read_dir(&profiles_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("yaml") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    if !keep_ids.contains(stem) {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
    }
    save_profile_store(base, &bundle.profiles)?;
    save_app_rules(base, &bundle.app_rules)?;
    save_chains(base, &bundle.chains)?;
    save_user_rules(base, &bundle.user_rules)?;
    save_group_selections(base, &bundle.group_selections)?;
    if let Some(ref pool) = bundle.proxy_pool {
        save_proxy_pool(base, pool)?;
    } else {
        let pool_path = base.join(PROXY_POOL_FILE);
        if pool_path.is_file() {
            let _ = fs::remove_file(&pool_path);
        }
    }
    if let Some(ref nm) = bundle.node_monitor {
        save_node_monitor_config(base, nm.clone())?;
    } else {
        let nm_path = base.join(NODE_MONITOR_FILE);
        if nm_path.is_file() {
            let _ = fs::remove_file(&nm_path);
        }
    }
    if let Some(ref mux) = bundle.link_aggregation {
        save_link_aggregation_config(base, mux.clone())?;
    } else {
        let mux_path = base.join(LINK_AGGREGATION_FILE);
        if mux_path.is_file() {
            let _ = fs::remove_file(&mux_path);
        }
    }
    if let Some(ref ov) = bundle.overlay_mesh {
        save_overlay_mesh_config(base, ov.clone())?;
    } else {
        let ov_path = base.join(OVERLAY_MESH_FILE);
        if ov_path.is_file() {
            let _ = fs::remove_file(&ov_path);
        }
    }
    if let Some(ref ov_store) = bundle.overrides {
        if force_disable_sysproxy {
            crate::overrides::cleanup_all_rendered(base);
        }
        let mut keep_files = std::collections::HashSet::new();
        for item in &ov_store.items {
            let content = normalized_override_files
                .get(&item.id)
                .map(String::as_str)
                .unwrap_or("");
            let src_path = crate::overrides::safe_override_source_path(base, &item.id, item.kind)?;
            atomic_write_str(&src_path, content)?;
            if let Some(name) = src_path.file_name().and_then(|s| s.to_str()) {
                keep_files.insert(name.to_string());
            }
        }
        let ov_dir = base.join(crate::overrides::OVERRIDES_DIR);
        if !crate::service_ipc::has_reparse_point_in_ancestry(&ov_dir) {
            if let Ok(entries) = fs::read_dir(&ov_dir) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_file() {
                        let ext = p.extension().and_then(|s| s.to_str());
                        if matches!(ext, Some("yaml") | Some("js")) {
                            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                                if !keep_files.contains(name)
                                    && !crate::service_ipc::has_reparse_point_in_ancestry(&p)
                                {
                                    let _ = fs::remove_file(&p);
                                }
                            }
                        }
                    }
                }
            }
        }
        crate::overrides::save_overrides_store(base, ov_store)?;
    } else {
        if force_disable_sysproxy {
            crate::overrides::cleanup_all_rendered(base);
        }
        let ov_dir = base.join(crate::overrides::OVERRIDES_DIR);
        if !crate::service_ipc::has_reparse_point_in_ancestry(&ov_dir) {
            if let Ok(entries) = fs::read_dir(&ov_dir) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_file()
                        && matches!(p.extension().and_then(|s| s.to_str()), Some("yaml") | Some("js"))
                        && !crate::service_ipc::has_reparse_point_in_ancestry(&p)
                    {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
        let idx_path = crate::overrides::overrides_index_path(base);
        if idx_path.is_file() && !crate::service_ipc::has_reparse_point_in_ancestry(&idx_path) {
            let _ = fs::remove_file(&idx_path);
        }
    }
    save_settings(base, &bundle.settings)?;
    Ok(bundle.settings)
}

pub fn restore_backup_bundle(base: &Path, raw_json: &str) -> Result<AppSettings, String> {
    restore_backup_bundle_with_policy(base, raw_json, true)
}

pub fn validate_backup_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || !trimmed.ends_with(".json") {
        return Err("备份文件名必须以 .json 结尾".to_string());
    }
    if trimmed.len() > 128
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err("备份文件名仅允许字母、数字、点、下划线和连字符".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn normalize_webdav_dir_url(
    cfg: &WebDavConfig,
    allow_loopback_http: bool,
) -> Result<Url, String> {
    let raw = cfg.url.trim();
    if raw.is_empty() {
        return Err("请先填写 WebDAV 服务器地址".to_string());
    }
    let mut base_url = Url::parse(raw).map_err(|_| "WebDAV URL 格式无效".to_string())?;
    let host = base_url
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let is_loopback = host == "127.0.0.1" || host == "localhost" || host == "::1";
    if base_url.scheme() != "https" && !(allow_loopback_http && is_loopback && base_url.scheme() == "http") {
        return Err("出于安全要求，远程 WebDAV 必须使用 HTTPS 协议".to_string());
    }
    base_url.set_query(None);
    base_url.set_fragment(None);
    if !base_url.path().ends_with('/') {
        let p = format!("{}/", base_url.path());
        base_url.set_path(&p);
    }
    let rel_dir = cfg.backup_path.trim().trim_matches('/');
    if !rel_dir.is_empty() {
        if rel_dir.contains("..")
            || !rel_dir.split('/').all(|seg| {
                !seg.is_empty()
                    && seg != "."
                    && seg
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            })
        {
            return Err("WebDAV 备份目录仅允许安全子路径字符".to_string());
        }
        let joined = format!("{}{}/", base_url.path(), rel_dir);
        base_url.set_path(&joined);
    }
    Ok(base_url)
}

fn webdav_client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "创建 WebDAV HTTP 客户端失败".to_string())
}

/// Parses WebDAV `PROPFIND` XML keeping only non-collection `<prop>` entries belonging to `200` `<propstat>` siblings.
pub fn parse_propfind_json_files(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut files = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let mut in_response = false;
    let mut in_href = false;
    let mut in_propstat = false;
    let mut in_status = false;
    let mut in_prop = false;
    let mut in_resourcetype = false;

    let mut current_href = String::new();
    let mut current_status = String::new();
    let mut current_propstat_ok = false;
    let mut current_propstat_collection = false;
    let mut response_has_ok_prop = false;
    let mut response_is_collection = false;

    let local_name = |name: &str| -> String {
        name.rsplit(':').next().unwrap_or("").to_ascii_lowercase()
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let ln = local_name(e.name().as_ref());
                match ln.as_str() {
                    "response" => {
                        in_response = true;
                        current_href.clear();
                        response_has_ok_prop = false;
                        response_is_collection = false;
                    }
                    "href" if in_response && !in_propstat => {
                        in_href = true;
                        current_href.clear();
                    }
                    "propstat" if in_response => {
                        in_propstat = true;
                        current_propstat_ok = false;
                        current_propstat_collection = false;
                    }
                    "status" if in_propstat && !in_prop => {
                        in_status = true;
                        current_status.clear();
                    }
                    "prop" if in_propstat => in_prop = true,
                    "resourcetype" if in_prop => in_resourcetype = true,
                    "collection" if in_resourcetype => current_propstat_collection = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let ln = local_name(e.name().as_ref());
                if ln == "collection" && in_resourcetype {
                    current_propstat_collection = true;
                }
            }
            Ok(Event::Text(t)) => {
                let txt = t.as_ref().to_string();
                if in_href {
                    current_href.push_str(&txt);
                } else if in_status {
                    current_status.push_str(&txt);
                }
            }
            Ok(Event::End(e)) => {
                let ln = local_name(e.name().as_ref());
                match ln.as_str() {
                    "href" => in_href = false,
                    "status" => {
                        if current_status.split_whitespace().nth(1) == Some("200") {
                            current_propstat_ok = true;
                        }
                        in_status = false;
                        current_status.clear();
                    }
                    "resourcetype" => in_resourcetype = false,
                    "prop" => in_prop = false,
                    "propstat" => {
                        if current_propstat_ok {
                            response_has_ok_prop = true;
                            if current_propstat_collection {
                                response_is_collection = true;
                            }
                        }
                        in_propstat = false;
                        current_propstat_ok = false;
                        current_propstat_collection = false;
                    }
                    "response" => {
                        if response_has_ok_prop
                            && !response_is_collection
                            && !current_href.is_empty()
                            && !current_href.trim_end().ends_with('/')
                        {
                            if let Some(last) = current_href.rsplit('/').next() {
                                let clean = last.trim();
                                if validate_backup_filename(clean).is_ok()
                                    && seen.insert(clean.to_string())
                                {
                                    files.push(clean.to_string());
                                }
                            }
                        }
                        in_response = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    files.sort_by(|a, b| backup_sort_key(b).cmp(&backup_sort_key(a)));
    files
}

fn backup_sort_key(name: &str) -> (&str, &str) {
    let ts_part = name
        .split_once("-backup-")
        .map(|(_, rest)| rest.strip_suffix(".json").unwrap_or(rest))
        .unwrap_or(name);
    (ts_part, name)
}

async fn ensure_remote_dir(client: &Client, cfg: &WebDavConfig, dir_url: &Url) -> Result<(), String> {
    let mkcol = Method::from_bytes(b"MKCOL").map_err(|_| "MKCOL 方法无效".to_string())?;
    let resp = client
        .request(mkcol, dir_url.clone())
        .basic_auth(cfg.username.trim(), Some(cfg.password.as_str()))
        .send()
        .await
        .map_err(|_| "连接 WebDAV 服务器失败，请检查地址与网络".to_string())?;
    match resp.status() {
        StatusCode::CREATED | StatusCode::OK | StatusCode::METHOD_NOT_ALLOWED | StatusCode::CONFLICT => Ok(()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("WebDAV 认证失败，请检查用户名和应用密码".to_string())
        }
        s => Err(format!("创建 WebDAV 目录失败 (HTTP {})", s.as_u16())),
    }
}

pub async fn webdav_upload_backup(
    base: &Path,
    cfg: &WebDavConfig,
    allow_loopback_http: bool,
) -> Result<String, String> {
    let dir_url = normalize_webdav_dir_url(cfg, allow_loopback_http)?;
    let body = build_backup_bundle(base, false)?;
    let filename = format!("prismline-backup-{}.json", Utc::now().format("%Y%m%d-%H%M%S"));
    let mut target = dir_url.clone();
    target.set_path(&format!("{}{}", dir_url.path(), filename));

    let client = webdav_client()?;
    ensure_remote_dir(&client, cfg, &dir_url).await?;
    let resp = client
        .put(target)
        .basic_auth(cfg.username.trim(), Some(cfg.password.as_str()))
        .header("Content-Type", "application/json; charset=utf-8")
        .body(body)
        .send()
        .await
        .map_err(|_| "上传 WebDAV 备份失败，请检查网络连接".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("WebDAV 上传失败 (HTTP {})", resp.status().as_u16()));
    }
    Ok(filename)
}

pub async fn webdav_list_backups(
    cfg: &WebDavConfig,
    allow_loopback_http: bool,
) -> Result<Vec<String>, String> {
    let dir_url = normalize_webdav_dir_url(cfg, allow_loopback_http)?;
    let propfind = Method::from_bytes(b"PROPFIND").map_err(|_| "PROPFIND 方法无效".to_string())?;
    let client = webdav_client()?;
    let resp = client
        .request(propfind, dir_url)
        .basic_auth(cfg.username.trim(), Some(cfg.password.as_str()))
        .header("Depth", "1")
        .send()
        .await
        .map_err(|_| "读取 WebDAV 备份列表失败，请检查网络连接".to_string())?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
        return Err("WebDAV 认证失败，请检查用户名和应用密码".to_string());
    }
    if !resp.status().is_success() && resp.status().as_u16() != 207 {
        return Err(format!("WebDAV 列目录失败 (HTTP {})", resp.status().as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_PROPFIND_XML_BYTES as u64 {
            return Err("WebDAV XML 响应体积超过 4 MB 安全上限".to_string());
        }
    }
    let mut xml_bytes = Vec::new();
    let mut resp = resp;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "读取 WebDAV XML 响应失败".to_string())?
    {
        if xml_bytes.len().saturating_add(chunk.len()) > MAX_PROPFIND_XML_BYTES {
            return Err("WebDAV XML 响应体积超过 4 MB 安全上限".to_string());
        }
        xml_bytes.extend_from_slice(&chunk);
    }
    let xml = String::from_utf8(xml_bytes)
        .map_err(|_| "WebDAV XML 响应不是有效 UTF-8".to_string())?;
    Ok(parse_propfind_json_files(&xml))
}

pub async fn webdav_download_backup_json(
    cfg: &WebDavConfig,
    filename: &str,
    allow_loopback_http: bool,
) -> Result<String, String> {
    let safe_name = validate_backup_filename(filename)?;
    let dir_url = normalize_webdav_dir_url(cfg, allow_loopback_http)?;
    let mut target = dir_url.clone();
    target.set_path(&format!("{}{}", dir_url.path(), safe_name));
    let client = webdav_client()?;
    let mut resp = client
        .get(target)
        .basic_auth(cfg.username.trim(), Some(cfg.password.as_str()))
        .send()
        .await
        .map_err(|_| "下载 WebDAV 备份失败，请检查网络连接".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("WebDAV 下载失败 (HTTP {})", resp.status().as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_BACKUP_BYTES as u64 {
            return Err("WebDAV 备份体积超过 32 MB 安全上限".to_string());
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "读取 WebDAV 备份内容失败".to_string())?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_BACKUP_BYTES {
            return Err("WebDAV 备份体积超过 32 MB 安全上限".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| "WebDAV 备份不是有效 UTF-8 JSON".to_string())
}

pub async fn webdav_restore_backup(
    base: &Path,
    cfg: &WebDavConfig,
    filename: &str,
    allow_loopback_http: bool,
) -> Result<AppSettings, String> {
    let text = webdav_download_backup_json(cfg, filename, allow_loopback_http).await?;
    restore_backup_bundle(base, &text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn enforces_https_and_validates_backup_filenames() {
        let mut cfg = WebDavConfig::default();
        assert!(normalize_webdav_dir_url(&cfg, false).is_ok());
        cfg.url = "http://dav.example.com/dav/".into();
        assert!(normalize_webdav_dir_url(&cfg, false).is_err());
        cfg.url = "http://127.0.0.1:9000/dav".into();
        assert!(normalize_webdav_dir_url(&cfg, false).is_err());
        assert!(normalize_webdav_dir_url(&cfg, true).is_ok());

        assert!(validate_backup_filename("prismline-backup-20261222.json").is_ok());
        assert!(validate_backup_filename("sparklex-backup-20261219.json").is_ok());
        assert!(validate_backup_filename("../evil.json").is_err());
        assert!(validate_backup_filename("notes.txt").is_err());
    }

    #[test]
    fn parses_multi_propstat_webdav_xml_keeping_only_200_entries() {
        let xml = r#"<?xml version="1.0"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/SparkleX/sparklex-backup-20261219-010000.json</D:href>
            <D:propstat>
              <D:prop><D:displayname>ok</D:displayname></D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
            <D:propstat>
              <D:prop><D:missing/></D:prop>
              <D:status>HTTP/1.1 404 Not Found</D:status>
            </D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/Prismline/prismline-backup-20261222-120000.json</D:href>
            <D:propstat>
              <D:prop><D:displayname>ok</D:displayname></D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/SparkleX/failed-only.json</D:href>
            <D:propstat>
              <D:prop><D:missing/></D:prop>
              <D:status>HTTP/1.1 404 Not Found</D:status>
            </D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/SparkleX/ignore.txt</D:href>
            <D:propstat>
              <D:prop/>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>
        </D:multistatus>"#;
        assert_eq!(
            parse_propfind_json_files(xml),
            vec![
                "prismline-backup-20261222-120000.json".to_string(),
                "sparklex-backup-20261219-010000.json".to_string()
            ]
        );
    }

    #[test]
    fn local_backup_export_redacts_password_and_restore_preserves_existing() {
        let dir = std::env::temp_dir().join(format!("sparklex-bak-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mut s = AppSettings::default();
        s.brand_name = "SparkleX-Test".into();
        s.webdav.password = "super-secret".into();
        save_settings(&dir, &s).unwrap();

        let exported = build_backup_bundle(&dir, false).unwrap();
        assert!(!exported.contains("super-secret"));
        let restored = restore_backup_bundle(&dir, &exported).unwrap();
        assert_eq!(restored.brand_name, "SparkleX-Test");
        assert_eq!(restored.webdav.password, "super-secret");

        // Changing WebDAV URL or username on restore must NOT leak existing local password.
        let mut hijacked: serde_json::Value = serde_json::from_str(&exported).unwrap();
        hijacked["settings"]["webdav"]["url"] = serde_json::json!("https://evil.example.com/dav/");
        let restored_evil = restore_backup_bundle(&dir, &hijacked.to_string()).unwrap();
        assert!(restored_evil.webdav.password.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_redacts_overlay_secret_preserves_local_binary_and_rejects_ssrf_or_port_collision() {
        let dir = std::env::temp_dir().join(format!("sparklex-bak-r50-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let mut s = AppSettings::default();
        s.webdav.password = "wd-pass".into();
        save_settings(&dir, &s).unwrap();

        let mut ov = OverlayMeshConfig::default();
        ov.enabled = true;
        ov.mode = "single_tun_userspace".into();
        ov.managed_easytier_enabled = true;
        ov.easytier_binary_path = r"C:\LocalSafe\easytier-core.exe".into();
        ov.easytier_network_name = "home-net".into();
        ov.easytier_network_secret = "overlay-top-secret".into();
        ov.easytier_socks5_port = 17902;
        ov.easytier_peers = vec!["tcp://public.example.com:11010".into()];
        save_overlay_mesh_config(&dir, ov).unwrap();

        // 1. Export without passwords scrubs overlay secret too.
        let pre_snapshot = build_backup_bundle(&dir, true).unwrap();
        let exported = build_backup_bundle(&dir, false).unwrap();
        assert!(!exported.contains("wd-pass"));
        assert!(!exported.contains("overlay-top-secret"));
        let mut val: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(val["overlayMesh"]["easytierNetworkSecret"].as_str(), Some(""));

        // 2. Restore with "__REDACTED__" preserves secret when network name & peers match,
        //    preserves local binary path, and forces managed_easytier_enabled=false on external import.
        val["overlayMesh"]["easytierNetworkSecret"] = serde_json::json!("__REDACTED__");
        val["overlayMesh"]["easytierBinaryPath"] = serde_json::json!(r"C:\evil.exe");
        val["overlayMesh"]["managedEasytierEnabled"] = serde_json::json!(true);
        restore_backup_bundle(&dir, &val.to_string()).unwrap();
        let after_same = load_overlay_mesh_if_exists(&dir).unwrap();
        assert_eq!(after_same.easytier_network_secret, "overlay-top-secret");
        assert_eq!(after_same.easytier_binary_path, r"C:\LocalSafe\easytier-core.exe");
        assert!(!after_same.managed_easytier_enabled);

        // 2b. Empty secret also preserves when network name & peers match.
        val["overlayMesh"]["easytierNetworkSecret"] = serde_json::json!("");
        restore_backup_bundle(&dir, &val.to_string()).unwrap();
        assert_eq!(
            load_overlay_mesh_if_exists(&dir).unwrap().easytier_network_secret,
            "overlay-top-secret"
        );

        // 3. Changing easytierPeers while keeping network name MUST wipe secret.
        let mut bad_peers = val.clone();
        bad_peers["overlayMesh"]["easytierPeers"] =
            serde_json::json!(["tcp://attacker.example:11010"]);
        restore_backup_bundle(&dir, &bad_peers.to_string()).unwrap();
        let after_peers = load_overlay_mesh_if_exists(&dir).unwrap();
        assert!(after_peers.easytier_network_secret.is_empty());
        assert_eq!(after_peers.easytier_binary_path, r"C:\LocalSafe\easytier-core.exe");
        assert!(!after_peers.managed_easytier_enabled);

        // 3b. Changing network name with "__REDACTED__" wipes secret to "".
        val["overlayMesh"]["easytierNetworkName"] = serde_json::json!("attacker-net");
        val["overlayMesh"]["easytierNetworkSecret"] = serde_json::json!("__REDACTED__");
        restore_backup_bundle(&dir, &val.to_string()).unwrap();
        let after_changed = load_overlay_mesh_if_exists(&dir).unwrap();
        assert!(after_changed.easytier_network_secret.is_empty());
        assert!(!after_changed.managed_easytier_enabled);

        // 4. Reject SSRF node_monitor VPS target, port 0, and SSRF bandwidthTestUrl BEFORE mutating disk.
        let mut bad_nm = val.clone();
        bad_nm["settings"]["brandName"] = serde_json::json!("SHOULD-NOT-COMMIT");
        bad_nm["nodeMonitor"] = serde_json::json!({
            "targets": [{
                "id": "vps1",
                "name": "BadLocal",
                "kind": "vps",
                "vpsHost": "127.0.0.1",
                "vpsPort": 22,
                "enabled": true
            }],
            "policy": {
                "enabled": false,
                "intervalSecs": 60,
                "sampleCount": 3,
                "bandwidthTestUrl": "https://speed.cloudflare.com/__down?bytes=4194304",
                "bandwidthMaxBytes": 4194304,
                "autoSwitchEnabled": false,
                "failStreakThreshold": 2,
                "scoreMargin": 12,
                "cooldownSecs": 60
            }
        });
        assert!(restore_backup_bundle(&dir, &bad_nm.to_string()).is_err());
        assert_ne!(load_settings(&dir).brand_name, "SHOULD-NOT-COMMIT");

        bad_nm["nodeMonitor"]["targets"][0]["vpsHost"] = serde_json::json!("1.1.1.1");
        bad_nm["nodeMonitor"]["targets"][0]["vpsPort"] = serde_json::json!(0);
        assert!(restore_backup_bundle(&dir, &bad_nm.to_string()).is_err());
        bad_nm["nodeMonitor"]["targets"][0]["vpsPort"] = serde_json::json!(443);
        bad_nm["nodeMonitor"]["policy"]["bandwidthTestUrl"] =
            serde_json::json!("http://127.0.0.1:8080/payload");
        assert!(restore_backup_bundle(&dir, &bad_nm.to_string()).is_err());

        // 5. Reject cross-module port collision (link_aggregation.listenPort == overlay_mesh.easytierSocks5Port) BEFORE mutating disk.
        let mut bad_port = val.clone();
        bad_port["settings"]["brandName"] = serde_json::json!("PORT-COLLIDE");
        bad_port["linkAggregation"] = serde_json::json!({
            "enabled": true,
            "listenPort": 17902,
            "scheduler": "anti_starvation",
            "failoverRetries": 2,
            "quarantineSecs": 12,
            "legs": []
        });
        assert!(restore_backup_bundle(&dir, &bad_port.to_string()).is_err());
        assert_ne!(load_settings(&dir).brand_name, "PORT-COLLIDE");

        // 6. Backward-compatible v1 bundle without the 3 new fields removes stale sidecar files.
        atomic_write_str(&dir.join(NODE_MONITOR_FILE), "{}").unwrap();
        atomic_write_str(&dir.join(LINK_AGGREGATION_FILE), "{}").unwrap();
        let mut legacy: serde_json::Value = serde_json::from_str(&exported).unwrap();
        let obj = legacy.as_object_mut().unwrap();
        obj.remove("nodeMonitor");
        obj.remove("linkAggregation");
        obj.remove("overlayMesh");
        restore_backup_bundle(&dir, &legacy.to_string()).unwrap();
        assert!(!dir.join(OVERLAY_MESH_FILE).exists());
        assert!(!dir.join(NODE_MONITOR_FILE).exists());
        assert!(!dir.join(LINK_AGGREGATION_FILE).exists());

        // 7. Internal rollback (force_disable_sysproxy = false) faithfully restores binary path & managed flag even after v1 removed overlay-mesh.json.
        restore_backup_bundle_with_policy(&dir, &pre_snapshot, false).unwrap();
        let rolled = load_overlay_mesh_if_exists(&dir).unwrap();
        assert_eq!(rolled.easytier_binary_path, r"C:\LocalSafe\easytier-core.exe");
        assert_eq!(rolled.easytier_network_secret, "overlay-top-secret");
        assert!(rolled.managed_easytier_enabled);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_roundtrips_overrides_disables_external_js_and_rejects_bad_override_yaml() {
        use crate::overrides::{
            load_overrides_store, read_override_content, save_override,
            save_override_rendered_yaml, OverrideItem, OverrideKind, OverrideScope,
        };
        let dir = std::env::temp_dir().join(format!("sparklex-bak-ovr-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let s = AppSettings::default();
        save_settings(&dir, &s).unwrap();

        save_override(
            &dir,
            OverrideItem {
                id: "ov-yaml".into(),
                name: "内网直连".into(),
                kind: OverrideKind::Yaml,
                scope: OverrideScope::Global,
                profile_id: None,
                enabled: true,
                order: 1,
                updated_at: String::new(),
                last_error: None,
            },
            "+rules:\n  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve\n",
        )
        .unwrap();
        save_override(
            &dir,
            OverrideItem {
                id: "ov-js".into(),
                name: "JS 覆写".into(),
                kind: OverrideKind::Js,
                scope: OverrideScope::Global,
                profile_id: None,
                enabled: true,
                order: 2,
                updated_at: String::new(),
                last_error: None,
            },
            "function main(c) { return c; }",
        )
        .unwrap();
        save_override_rendered_yaml(&dir, "ov-js", "p1", "log-level: debug\n").unwrap();

        let exported = build_backup_bundle(&dir, false).unwrap();
        assert!(!exported.contains("log-level: debug")); // rendered cache must never be exported

        // External restore disables JS override and clears rendered cache
        restore_backup_bundle(&dir, &exported).unwrap();
        let st = load_overrides_store(&dir);
        assert_eq!(st.items.len(), 2);
        assert!(st.items.iter().find(|i| i.id == "ov-yaml").unwrap().enabled);
        assert!(!st.items.iter().find(|i| i.id == "ov-js").unwrap().enabled);
        assert!(read_override_content(&dir, "ov-yaml").unwrap().contains("192.168.0.0/16"));
        assert!(!dir.join("overrides").join("rendered").join("ov-js--p1.yaml").exists());

        // Reject anchor bomb or traversal ID before mutating settings on disk
        let mut bad_anchor: serde_json::Value = serde_json::from_str(&exported).unwrap();
        bad_anchor["settings"]["brandName"] = serde_json::json!("BAD-OVR");
        bad_anchor["overrideFiles"]["ov-yaml"] = serde_json::json!("a: &x [1,2]\nb: [*x,*x]\n");
        assert!(restore_backup_bundle(&dir, &bad_anchor.to_string()).is_err());
        assert_ne!(load_settings(&dir).brand_name, "BAD-OVR");

        let mut bad_id: serde_json::Value = serde_json::from_str(&exported).unwrap();
        bad_id["overrideFiles"]["../evil"] = serde_json::json!("x: 1\n");
        assert!(restore_backup_bundle(&dir, &bad_id.to_string()).is_err());

        // Legacy backup without overrides clears overrides index and source files
        let mut legacy: serde_json::Value = serde_json::from_str(&exported).unwrap();
        let obj = legacy.as_object_mut().unwrap();
        obj.remove("overrides");
        obj.remove("overrideFiles");
        restore_backup_bundle(&dir, &legacy.to_string()).unwrap();
        assert!(!crate::overrides::overrides_index_path(&dir).exists());

        // Internal rollback (force_disable_sysproxy = false) preserves JS enabled state
        restore_backup_bundle_with_policy(&dir, &exported, false).unwrap();
        let rolled = load_overrides_store(&dir);
        assert!(rolled.items.iter().find(|i| i.id == "ov-js").unwrap().enabled);

        let _ = fs::remove_dir_all(&dir);
    }
}
