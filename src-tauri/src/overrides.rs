use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::service_ipc::has_reparse_point_in_ancestry;
use crate::storage::{atomic_write_str, read_json_or_default, validate_safe_id, write_json};

pub const OVERRIDES_INDEX_FILE: &str = "overrides.json";
pub const OVERRIDES_DIR: &str = "overrides";
pub const OVERRIDES_RENDERED_DIR: &str = "rendered";
pub const MAX_OVERRIDES_COUNT: usize = 32;
pub const MAX_OVERRIDE_SOURCE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_OVERRIDE_RENDERED_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_YAML_MERGE_DEPTH: usize = 16;
pub const MAX_YAML_NODES: usize = 10_000;
pub const MAX_DIFF_LINES: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OverrideKind {
    Yaml,
    Js,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OverrideScope {
    Global,
    Profile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverrideItem {
    pub id: String,
    pub name: String,
    pub kind: OverrideKind,
    pub scope: OverrideScope,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub order: i32,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverrideStore {
    #[serde(default)]
    pub items: Vec<OverrideItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverrideDiffPreview {
    pub before_lines: usize,
    pub after_lines: usize,
    pub diff: String,
    pub truncated: bool,
    pub applied_ids: Vec<String>,
    pub skipped: Vec<String>,
}

pub fn overrides_index_path(base: &Path) -> PathBuf {
    base.join(OVERRIDES_INDEX_FILE)
}

fn ensure_no_reparse(path: &Path, label: &str) -> Result<(), String> {
    if has_reparse_point_in_ancestry(path) {
        return Err(format!("拒绝访问包含符号链接或重解析点的{}路径", label));
    }
    Ok(())
}

pub fn safe_override_source_path(
    base: &Path,
    id: &str,
    kind: OverrideKind,
) -> Result<PathBuf, String> {
    let clean_id = validate_safe_id(id)?;
    ensure_no_reparse(base, "数据目录")?;
    let ext = match kind {
        OverrideKind::Yaml => "yaml",
        OverrideKind::Js => "js",
    };
    let dir = base.join(OVERRIDES_DIR);
    ensure_no_reparse(&dir, "覆写目录")?;
    let candidate = dir.join(format!("{}.{}", clean_id, ext));
    ensure_no_reparse(&candidate, "覆写文件")?;
    if candidate.parent() != Some(dir.as_path()) {
        return Err("覆写文件路径越界".to_string());
    }
    Ok(candidate)
}

pub fn safe_override_rendered_path(
    base: &Path,
    id: &str,
    profile_id: &str,
) -> Result<PathBuf, String> {
    let clean_id = validate_safe_id(id)?;
    let clean_profile = validate_safe_id(profile_id)?;
    ensure_no_reparse(base, "数据目录")?;
    let dir = base.join(OVERRIDES_DIR).join(OVERRIDES_RENDERED_DIR);
    ensure_no_reparse(&dir, "渲染覆写目录")?;
    let candidate = dir.join(format!("{}--{}.yaml", clean_id, clean_profile));
    ensure_no_reparse(&candidate, "渲染覆写文件")?;
    if candidate.parent() != Some(dir.as_path()) {
        return Err("渲染覆写路径越界".to_string());
    }
    Ok(candidate)
}

fn read_regular_file_capped(path: &Path, max_bytes: usize, label: &str) -> Result<String, String> {
    ensure_no_reparse(path, label)?;
    let meta = fs::symlink_metadata(path).map_err(|e| format!("读取{}元数据失败: {}", label, e))?;
    if !meta.file_type().is_file() {
        return Err(format!("{}路径不是常规文件", label));
    }
    if meta.len() > max_bytes as u64 {
        return Err(format!("{}体积超过 {} 字节上限", label, max_bytes));
    }
    fs::read_to_string(path).map_err(|e| format!("读取{}失败: {}", label, e))
}

pub fn load_overrides_store(base: &Path) -> OverrideStore {
    let idx = overrides_index_path(base);
    if has_reparse_point_in_ancestry(&idx) {
        return OverrideStore::default();
    }
    if let Ok(meta) = fs::symlink_metadata(&idx) {
        if !meta.file_type().is_file() || meta.len() > (MAX_OVERRIDE_SOURCE_BYTES as u64) {
            return OverrideStore::default();
        }
    }
    let mut store: OverrideStore = read_json_or_default(&idx);
    store.items.sort_by_key(|item| item.order);
    store
}

pub fn save_overrides_store(base: &Path, store: &OverrideStore) -> Result<(), String> {
    if store.items.len() > MAX_OVERRIDES_COUNT {
        return Err(format!("配置覆写数量不能超过 {} 条", MAX_OVERRIDES_COUNT));
    }
    ensure_no_reparse(&overrides_index_path(base), "覆写索引")?;
    write_json(&overrides_index_path(base), store)
}

pub fn read_override_content(base: &Path, id: &str) -> Result<String, String> {
    let clean_id = validate_safe_id(id)?;
    let store = load_overrides_store(base);
    let item = store
        .items
        .iter()
        .find(|i| i.id == clean_id)
        .ok_or_else(|| format!("未找到配置覆写: {}", clean_id))?;
    let path = safe_override_source_path(base, &item.id, item.kind)?;
    if !path.exists() {
        return Ok(String::new());
    }
    read_regular_file_capped(&path, MAX_OVERRIDE_SOURCE_BYTES, "覆写文件")
}

/// Rejects YAML anchor (`&name`) and alias (`*name`) tokens outright in override patches
/// to prevent `serde_yaml 0.9` chained/flat alias expansion bombs (including multiline-quote,
/// bare-CR / Unicode line-break comment-termination, flow-comma, and non-ASCII/dotted anchor bypasses).
/// Allows URL query ampersands (`"https://example.test/?a=1&b=2"`), spaced `"A & B"`, and
/// Clash wildcards (`DOMAIN-WILDCARD,*google*,PROXY`, `DOMAIN-SUFFIX,*.local,DIRECT`, `'*.lan'`).
fn reject_yaml_anchors_and_aliases(content: &str) -> Result<(), String> {
    for raw_line in content.split(['\n', '\r', '\u{0085}', '\u{2028}', '\u{2029}']) {
        let trimmed = raw_line.trim_start();
        if trimmed.starts_with('#') {
            continue;
        }
        let chars: Vec<char> = trimmed.chars().collect();
        for i in 0..chars.len() {
            let c = chars[i];
            if c == '&' {
                let prev_delim =
                    i == 0 || matches!(chars[i - 1], ' ' | '\t' | ':' | '-' | '[' | '{' | ',' | '?');
                if !prev_delim {
                    continue;
                }
                let next_ident = chars
                    .get(i + 1)
                    .is_some_and(|n| !n.is_whitespace() && !matches!(*n, ',' | '[' | ']' | '{' | '}' | '#'));
                if next_ident {
                    return Err("出于安全考虑，配置覆写不支持 YAML 锚点(&)或别名(*)".to_string());
                }
            } else if c == '*' {
                let prev_delim =
                    i == 0 || matches!(chars[i - 1], ' ' | '\t' | ':' | '-' | '[' | '{' | '?');
                if !prev_delim {
                    continue;
                }
                let next_ident = chars
                    .get(i + 1)
                    .is_some_and(|n| n.is_ascii_alphanumeric() || *n == '_' || *n == '-');
                if next_ident {
                    return Err("出于安全考虑，配置覆写不支持 YAML 锚点(&)或别名(*)".to_string());
                }
            }
        }
    }
    Ok(())
}

fn ensure_max_depth_and_nodes(val: &Value, depth: usize, nodes: &mut usize) -> Result<(), String> {
    if depth > MAX_YAML_MERGE_DEPTH {
        return Err(format!(
            "YAML 覆写嵌套深度超过安全上限 ({})",
            MAX_YAML_MERGE_DEPTH
        ));
    }
    *nodes += 1;
    if *nodes > MAX_YAML_NODES {
        return Err(format!("YAML 覆写节点数量超过安全上限 ({})", MAX_YAML_NODES));
    }
    match val {
        Value::Mapping(m) => {
            for (k, v) in m {
                ensure_max_depth_and_nodes(k, depth + 1, nodes)?;
                ensure_max_depth_and_nodes(v, depth + 1, nodes)?;
            }
        }
        Value::Sequence(seq) => {
            for v in seq {
                ensure_max_depth_and_nodes(v, depth + 1, nodes)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn validate_override_yaml_text(content: &str, max_bytes: usize) -> Result<Value, String> {
    if content.len() > max_bytes {
        return Err(format!("YAML 覆写体积超过 {} 字节上限", max_bytes));
    }
    reject_yaml_anchors_and_aliases(content)?;
    let val: Value =
        serde_yaml::from_str(content).map_err(|e| format!("YAML 覆写语法错误: {}", e))?;
    if !matches!(val, Value::Mapping(_)) {
        return Err("YAML 覆写根节点必须为 mapping 映射对象".to_string());
    }
    let mut nodes = 0usize;
    ensure_max_depth_and_nodes(&val, 0, &mut nodes)?;
    Ok(val)
}

/// Deterministic recursive YAML deep-merge supporting:
/// - `+key`: prepend sequence items to existing `key` sequence
/// - `key+`: append sequence items to existing `key` sequence
/// - `-key`: remove `key` from mapping
/// - normal keys: recursive mapping merge (capped at `MAX_YAML_MERGE_DEPTH` & `MAX_YAML_NODES`)
pub fn merge_yaml_values(base: &mut Value, patch: Value, depth: usize) -> Result<(), String> {
    if depth > MAX_YAML_MERGE_DEPTH {
        return Err(format!(
            "YAML 覆写嵌套深度超过安全上限 ({})",
            MAX_YAML_MERGE_DEPTH
        ));
    }
    let mut nodes = 0usize;
    ensure_max_depth_and_nodes(&patch, depth, &mut nodes)?;

    let (Some(base_map), Value::Mapping(patch_map)) = (base.as_mapping_mut(), patch) else {
        return Err("无法将非 mapping 节点合并到 mapping 根节点".to_string());
    };

    for (raw_key, val) in patch_map {
        let Some(k_str) = raw_key.as_str() else {
            base_map.insert(raw_key, val);
            continue;
        };

        if let Some(target_key) = k_str.strip_prefix('-') {
            if !target_key.is_empty() {
                base_map.remove(Value::String(target_key.to_string()));
            }
            continue;
        }

        if let Some(target_key) = k_str.strip_prefix('+') {
            if !target_key.is_empty() {
                let mut prepend = match val {
                    Value::Sequence(seq) => seq,
                    other => vec![other],
                };
                let key_val = Value::String(target_key.to_string());
                if let Some(existing) = base_map.get_mut(&key_val) {
                    if let Value::Sequence(ref mut cur) = existing {
                        prepend.append(cur);
                        *cur = prepend;
                    } else {
                        prepend.push(existing.clone());
                        *existing = Value::Sequence(prepend);
                    }
                } else {
                    base_map.insert(key_val, Value::Sequence(prepend));
                }
            }
            continue;
        }

        if let Some(target_key) = k_str.strip_suffix('+') {
            if !target_key.is_empty() {
                let append = match val {
                    Value::Sequence(seq) => seq,
                    other => vec![other],
                };
                let key_val = Value::String(target_key.to_string());
                if let Some(existing) = base_map.get_mut(&key_val) {
                    if let Value::Sequence(ref mut cur) = existing {
                        cur.extend(append);
                    } else {
                        let mut combined = vec![existing.clone()];
                        combined.extend(append);
                        *existing = Value::Sequence(combined);
                    }
                } else {
                    base_map.insert(key_val, Value::Sequence(append));
                }
            }
            continue;
        }

        let key_val = Value::String(k_str.to_string());
        if let Some(existing) = base_map.get_mut(&key_val) {
            if matches!(existing, Value::Mapping(_)) && matches!(val, Value::Mapping(_)) {
                merge_yaml_values(existing, val, depth + 1)?;
            } else {
                *existing = val;
            }
        } else {
            base_map.insert(key_val, val);
        }
    }
    Ok(())
}

pub fn cleanup_all_rendered(base: &Path) {
    let rendered_dir = base.join(OVERRIDES_DIR).join(OVERRIDES_RENDERED_DIR);
    if has_reparse_point_in_ancestry(&rendered_dir) {
        return;
    }
    if let Ok(rd) = fs::read_dir(&rendered_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("yaml")
                && !has_reparse_point_in_ancestry(&p)
            {
                let _ = fs::remove_file(p);
            }
        }
    }
}

/// Pre-validates and merges enabled YAML overrides purely in memory (used by backup restore
/// before mutating any file on disk).
pub fn apply_override_list_in_memory(
    items: &[OverrideItem],
    files: &HashMap<String, String>,
    active_profile_id: Option<&str>,
    raw_yaml: &str,
) -> Result<String, String> {
    let mut matching: Vec<&OverrideItem> = items
        .iter()
        .filter(|i| {
            i.enabled
                && i.kind == OverrideKind::Yaml
                && match i.scope {
                    OverrideScope::Global => true,
                    OverrideScope::Profile => {
                        active_profile_id.is_some()
                            && i.profile_id.as_deref() == active_profile_id
                    }
                }
        })
        .collect();
    if matching.is_empty() {
        return Ok(raw_yaml.to_string());
    }
    matching.sort_by_key(|i| i.order);

    let mut doc: Value = if raw_yaml.trim().is_empty() {
        Value::Mapping(Mapping::new())
    } else {
        serde_yaml::from_str(raw_yaml)
            .map_err(|e| format!("基础订阅 YAML 解析失败: {}", e))?
    };
    if !matches!(doc, Value::Mapping(_)) {
        doc = Value::Mapping(Mapping::new());
    }

    for item in matching {
        let Some(raw_patch) = files.get(&item.id) else {
            continue;
        };
        if raw_patch.trim().is_empty() {
            continue;
        }
        let patch = validate_override_yaml_text(raw_patch, MAX_OVERRIDE_SOURCE_BYTES)
            .map_err(|e| format!("备份中的 YAML 覆写「{}」无效: {}", item.name, e))?;
        merge_yaml_values(&mut doc, patch, 0)
            .map_err(|e| format!("合并备份中的 YAML 覆写「{}」失败: {}", item.name, e))?;
    }

    let out = serde_yaml::to_string(&doc)
        .map_err(|e| format!("序列化覆写后 YAML 失败: {}", e))?;
    if out.len() > MAX_OVERRIDE_RENDERED_BYTES * 4 {
        return Err("覆写后配置体积超过安全上限".to_string());
    }
    Ok(out)
}

pub fn cleanup_rendered_for_override(base: &Path, override_id: &str) {
    let Ok(clean_id) = validate_safe_id(override_id) else {
        return;
    };
    let rendered_dir = base.join(OVERRIDES_DIR).join(OVERRIDES_RENDERED_DIR);
    if has_reparse_point_in_ancestry(&rendered_dir) {
        return;
    }
    let prefix = format!("{}--", clean_id);
    if let Ok(rd) = fs::read_dir(&rendered_dir) {
        for entry in rd.flatten() {
            if let Some(fname) = entry.file_name().to_str() {
                if fname.starts_with(&prefix) && fname.ends_with(".yaml") {
                    let p = entry.path();
                    if !has_reparse_point_in_ancestry(&p) {
                        let _ = fs::remove_file(p);
                    }
                }
            }
        }
    }
}

pub fn cleanup_rendered_for_profile(base: &Path, profile_id: &str) {
    let Ok(clean_pid) = validate_safe_id(profile_id) else {
        return;
    };
    let rendered_dir = base.join(OVERRIDES_DIR).join(OVERRIDES_RENDERED_DIR);
    if has_reparse_point_in_ancestry(&rendered_dir) {
        return;
    }
    let suffix = format!("--{}.yaml", clean_pid);
    if let Ok(rd) = fs::read_dir(&rendered_dir) {
        for entry in rd.flatten() {
            if let Some(fname) = entry.file_name().to_str() {
                if fname.ends_with(&suffix) {
                    let p = entry.path();
                    if !has_reparse_point_in_ancestry(&p) {
                        let _ = fs::remove_file(p);
                    }
                }
            }
        }
    }
}

pub fn save_override(
    base: &Path,
    mut item: OverrideItem,
    content: &str,
) -> Result<OverrideStore, String> {
    item.id = validate_safe_id(&item.id)?.to_string();
    let name = item.name.trim().to_string();
    let char_count = name.chars().count();
    if char_count == 0 || char_count > 80 {
        return Err("覆写名称长度必须为 1–80 字符".to_string());
    }
    if item.scope == OverrideScope::Profile {
        let pid = item
            .profile_id
            .as_deref()
            .ok_or_else(|| "单订阅作用域覆写必须指定 profileId".to_string())?;
        item.profile_id = Some(validate_safe_id(pid)?.to_string());
    } else {
        item.profile_id = None;
    }
    if content.len() > MAX_OVERRIDE_SOURCE_BYTES {
        return Err("覆写内容超过 2 MiB 安全上限".to_string());
    }
    if item.kind == OverrideKind::Yaml && !content.trim().is_empty() {
        let _ = validate_override_yaml_text(content, MAX_OVERRIDE_SOURCE_BYTES)?;
    }

    let mut store = load_overrides_store(base);
    let exists_idx = store.items.iter().position(|x| x.id == item.id);
    if exists_idx.is_none() && store.items.len() >= MAX_OVERRIDES_COUNT {
        return Err(format!("配置覆写数量不能超过 {} 条", MAX_OVERRIDES_COUNT));
    }

    let prev_kind = exists_idx.map(|i| store.items[i].kind);
    item.name = name;
    item.updated_at = Utc::now().to_rfc3339();
    item.last_error = None;

    let src_path = safe_override_source_path(base, &item.id, item.kind)?;
    atomic_write_str(&src_path, content)?;
    if let Some(old_k) = prev_kind {
        if old_k != item.kind {
            if let Ok(old_p) = safe_override_source_path(base, &item.id, old_k) {
                let _ = fs::remove_file(old_p);
            }
            if old_k == OverrideKind::Js {
                cleanup_rendered_for_override(base, &item.id);
            }
        }
    }

    if let Some(idx) = exists_idx {
        if item.order == 0 {
            item.order = store.items[idx].order;
        }
        store.items[idx] = item;
    } else {
        if item.order == 0 {
            item.order = store.items.iter().map(|i| i.order).max().unwrap_or(0) + 1;
        }
        store.items.push(item);
    }
    store.items.sort_by_key(|i| i.order);
    save_overrides_store(base, &store)?;
    Ok(store)
}

pub fn toggle_override_enabled(
    base: &Path,
    id: &str,
    enabled: bool,
) -> Result<OverrideStore, String> {
    let clean_id = validate_safe_id(id)?;
    let mut store = load_overrides_store(base);
    let item = store
        .items
        .iter_mut()
        .find(|i| i.id == clean_id)
        .ok_or_else(|| format!("未找到配置覆写: {}", clean_id))?;
    item.enabled = enabled;
    item.updated_at = Utc::now().to_rfc3339();
    if !enabled {
        item.last_error = None;
    }
    save_overrides_store(base, &store)?;
    Ok(store)
}

pub fn delete_override(base: &Path, id: &str) -> Result<OverrideStore, String> {
    let clean_id = validate_safe_id(id)?;
    let mut store = load_overrides_store(base);
    let removed = store.items.iter().find(|i| i.id == clean_id).cloned();
    store.items.retain(|i| i.id != clean_id);
    if let Some(item) = removed {
        if let Ok(src) = safe_override_source_path(base, clean_id, item.kind) {
            if src.exists() {
                let _ = fs::remove_file(src);
            }
        }
    }
    cleanup_rendered_for_override(base, clean_id);
    save_overrides_store(base, &store)?;
    Ok(store)
}

pub fn reorder_overrides(base: &Path, ordered_ids: &[String]) -> Result<OverrideStore, String> {
    for id in ordered_ids {
        validate_safe_id(id)?;
    }
    let mut store = load_overrides_store(base);
    let mut order_num = 1i32;
    let mut placed = HashSet::new();
    for id in ordered_ids {
        if let Some(item) = store.items.iter_mut().find(|i| &i.id == id) {
            item.order = order_num;
            order_num += 1;
            placed.insert(id.clone());
        }
    }
    for item in &mut store.items {
        if !placed.contains(&item.id) {
            item.order = order_num;
            order_num += 1;
        }
    }
    store.items.sort_by_key(|i| i.order);
    save_overrides_store(base, &store)?;
    Ok(store)
}

pub fn save_override_rendered_yaml(
    base: &Path,
    override_id: &str,
    profile_id: &str,
    rendered_yaml: &str,
) -> Result<(), String> {
    let clean_oid = validate_safe_id(override_id)?;
    let clean_pid = validate_safe_id(profile_id)?;
    let _ = validate_override_yaml_text(rendered_yaml, MAX_OVERRIDE_RENDERED_BYTES)?;
    let mut store = load_overrides_store(base);
    let item = store
        .items
        .iter_mut()
        .find(|i| i.id == clean_oid)
        .ok_or_else(|| format!("未找到配置覆写: {}", clean_oid))?;
    if item.kind != OverrideKind::Js {
        return Err("仅 JS 沙箱覆写允许写入渲染补丁".to_string());
    }
    let path = safe_override_rendered_path(base, clean_oid, clean_pid)?;
    atomic_write_str(&path, rendered_yaml)?;
    item.last_error = None;
    item.updated_at = Utc::now().to_rfc3339();
    save_overrides_store(base, &store)?;
    Ok(())
}

/// Applies enabled matching overrides in ascending order BEFORE SparkleX invariants
/// and `sanitize_untrusted_yaml` run. Both YAML overrides and JS-rendered patches merge
/// cleanly via `merge_yaml_values` so earlier overrides are preserved.
pub fn apply_active_overrides_to_yaml(
    base: &Path,
    active_profile_id: Option<&str>,
    raw_yaml: &str,
) -> Result<(String, Vec<String>, Vec<String>), String> {
    let store = load_overrides_store(base);
    let mut applied_ids = Vec::new();
    let mut skipped = Vec::new();
    let matching: Vec<&OverrideItem> = store
        .items
        .iter()
        .filter(|i| {
            i.enabled
                && match i.scope {
                    OverrideScope::Global => true,
                    OverrideScope::Profile => {
                        active_profile_id.is_some()
                            && i.profile_id.as_deref() == active_profile_id
                    }
                }
        })
        .collect();
    if matching.is_empty() {
        return Ok((raw_yaml.to_string(), applied_ids, skipped));
    }

    let mut doc: Value = if raw_yaml.trim().is_empty() {
        Value::Mapping(Mapping::new())
    } else {
        serde_yaml::from_str(raw_yaml)
            .map_err(|e| format!("基础订阅 YAML 解析失败: {}", e))?
    };
    if !matches!(doc, Value::Mapping(_)) {
        doc = Value::Mapping(Mapping::new());
    }

    for item in matching {
        match item.kind {
            OverrideKind::Yaml => {
                let src = safe_override_source_path(base, &item.id, OverrideKind::Yaml)?;
                if !src.exists() {
                    skipped.push(format!("{}: 源文件不存在", item.name));
                    continue;
                }
                let raw_patch =
                    read_regular_file_capped(&src, MAX_OVERRIDE_SOURCE_BYTES, "YAML 覆写")?;
                if raw_patch.trim().is_empty() {
                    continue;
                }
                let patch = validate_override_yaml_text(&raw_patch, MAX_OVERRIDE_SOURCE_BYTES)
                    .map_err(|e| format!("YAML 覆写「{}」无效: {}", item.name, e))?;
                merge_yaml_values(&mut doc, patch, 0)
                    .map_err(|e| format!("合并 YAML 覆写「{}」失败: {}", item.name, e))?;
                applied_ids.push(item.id.clone());
            }
            OverrideKind::Js => {
                let Some(pid) = active_profile_id else {
                    skipped.push(format!("{}: 无激活订阅可匹配 JS 渲染缓存", item.name));
                    continue;
                };
                let rendered = safe_override_rendered_path(base, &item.id, pid)?;
                if !rendered.exists() {
                    skipped.push(format!("{}: 尚未在沙箱运行生成补丁", item.name));
                    continue;
                }
                let raw_rendered = read_regular_file_capped(
                    &rendered,
                    MAX_OVERRIDE_RENDERED_BYTES,
                    "JS 覆写渲染补丁",
                )?;
                let patch =
                    validate_override_yaml_text(&raw_rendered, MAX_OVERRIDE_RENDERED_BYTES)
                        .map_err(|e| format!("JS 覆写「{}」渲染补丁无效: {}", item.name, e))?;
                merge_yaml_values(&mut doc, patch, 0)
                    .map_err(|e| format!("合并 JS 覆写「{}」补丁失败: {}", item.name, e))?;
                applied_ids.push(item.id.clone());
            }
        }
    }

    let out = serde_yaml::to_string(&doc)
        .map_err(|e| format!("序列化覆写后 YAML 失败: {}", e))?;
    if out.len() > MAX_OVERRIDE_RENDERED_BYTES * 4 {
        return Err("覆写后配置体积超过安全上限".to_string());
    }
    Ok((out, applied_ids, skipped))
}

/// Computes a compact bounded unified diff preview between two YAML texts.
pub fn compute_unified_diff(before: &str, after: &str) -> (String, bool) {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    let mut lines = Vec::new();
    let mut truncated = false;
    let max_len = a.len().max(b.len());
    for idx in 0..max_len {
        let la = a.get(idx).copied();
        let lb = b.get(idx).copied();
        if la == lb {
            continue;
        }
        if lines.len() >= MAX_DIFF_LINES {
            truncated = true;
            break;
        }
        if let Some(old) = la {
            lines.push(format!("- {:>4} | {}", idx + 1, old));
        }
        if lines.len() >= MAX_DIFF_LINES {
            truncated = true;
            break;
        }
        if let Some(new) = lb {
            lines.push(format!("+ {:>4} | {}", idx + 1, new));
        }
    }
    if lines.is_empty() {
        lines.push("（无差异）".to_string());
    }
    (lines.join("\n"), truncated)
}

pub fn preview_effective_overrides(
    base: &Path,
    active_profile_id: Option<&str>,
    raw_yaml: &str,
) -> Result<OverrideDiffPreview, String> {
    let (after, applied_ids, skipped) =
        apply_active_overrides_to_yaml(base, active_profile_id, raw_yaml)?;
    let (diff, truncated) = compute_unified_diff(raw_yaml, &after);
    Ok(OverrideDiffPreview {
        before_lines: raw_yaml.lines().count(),
        after_lines: after.lines().count(),
        diff,
        truncated,
        applied_ids,
        skipped,
    })
}

/// Snapshots disk state before mutating overrides so failed `mihomo -t` / apply rolls back atomically.
pub struct OverrideRollbackSnapshot {
    index_json: Option<String>,
    files: Vec<(PathBuf, Option<String>)>,
}

impl OverrideRollbackSnapshot {
    pub fn capture_index_only(base: &Path) -> Self {
        let idx_path = overrides_index_path(base);
        let index_json =
            read_regular_file_capped(&idx_path, MAX_OVERRIDE_SOURCE_BYTES, "覆写索引").ok();
        Self {
            index_json,
            files: Vec::new(),
        }
    }

    pub fn capture(base: &Path, id: &str, kinds: &[OverrideKind], profile_id: Option<&str>) -> Self {
        let idx_path = overrides_index_path(base);
        let index_json = read_regular_file_capped(&idx_path, MAX_OVERRIDE_SOURCE_BYTES, "覆写索引").ok();
        let mut files = Vec::new();
        for &k in kinds {
            if let Ok(p) = safe_override_source_path(base, id, k) {
                let content = read_regular_file_capped(&p, MAX_OVERRIDE_SOURCE_BYTES, "覆写文件").ok();
                files.push((p, content));
            }
        }
        if let Some(pid) = profile_id {
            if let Ok(p) = safe_override_rendered_path(base, id, pid) {
                let content = read_regular_file_capped(&p, MAX_OVERRIDE_RENDERED_BYTES, "渲染覆写文件").ok();
                files.push((p, content));
            }
        } else if let Ok(clean_id) = validate_safe_id(id) {
            let rendered_dir = base.join(OVERRIDES_DIR).join(OVERRIDES_RENDERED_DIR);
            if !has_reparse_point_in_ancestry(&rendered_dir) {
                let prefix = format!("{}--", clean_id);
                if let Ok(rd) = fs::read_dir(&rendered_dir) {
                    for entry in rd.flatten() {
                        if let Some(fname) = entry.file_name().to_str() {
                            if fname.starts_with(&prefix) && fname.ends_with(".yaml") {
                                let p = entry.path();
                                if let Ok(txt) = read_regular_file_capped(&p, MAX_OVERRIDE_RENDERED_BYTES, "渲染覆写文件") {
                                    files.push((p, Some(txt)));
                                }
                            }
                        }
                    }
                }
            }
        }
        Self { index_json, files }
    }

    pub fn restore(&self, base: &Path) {
        for (p, content) in &self.files {
            if has_reparse_point_in_ancestry(p) {
                continue;
            }
            match content {
                Some(txt) => {
                    let _ = atomic_write_str(p, txt);
                }
                None => {
                    let _ = fs::remove_file(p);
                }
            }
        }
        let idx = overrides_index_path(base);
        if !has_reparse_point_in_ancestry(&idx) {
            match &self.index_json {
                Some(txt) => {
                    let _ = atomic_write_str(&idx, txt);
                }
                None => {
                    let _ = fs::remove_file(&idx);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AppSettings;
    use crate::yaml_engine::build_runtime_yaml_with_extensions;
    use std::collections::HashMap;
    use uuid::Uuid;

    #[test]
    fn yaml_merge_supports_prepend_append_delete_depth_and_alias_limits() {
        let mut base: Value = serde_yaml::from_str(
            r#"
rules:
  - DOMAIN,mid.example,PROXY
dns:
  enable: true
  nameserver:
    - 223.5.5.5
drop-me: 123
"#,
        )
        .unwrap();
        let patch: Value = serde_yaml::from_str(
            r#"
+rules:
  - DOMAIN,first.example,DIRECT
rules+:
  - MATCH,DIRECT
dns:
  nameserver+:
    - 119.29.29.29
-drop-me: true
"#,
        )
        .unwrap();
        merge_yaml_values(&mut base, patch, 0).unwrap();
        let rules = base["rules"].as_sequence().unwrap();
        assert_eq!(rules[0].as_str(), Some("DOMAIN,first.example,DIRECT"));
        assert_eq!(rules[1].as_str(), Some("DOMAIN,mid.example,PROXY"));
        assert_eq!(rules[2].as_str(), Some("MATCH,DIRECT"));
        assert!(base.get("drop-me").is_none());
        let ns = base["dns"]["nameserver"].as_sequence().unwrap();
        assert_eq!(ns.len(), 2);

        // Excess nesting depth must be rejected (both normal key and +key)
        let deep = format!("{}{}", "{a: ".repeat(MAX_YAML_MERGE_DEPTH + 3) + "1", "}".repeat(MAX_YAML_MERGE_DEPTH + 3));
        let deep_val: Value = serde_yaml::from_str(&deep).unwrap();
        let mut target: Value = serde_yaml::from_str("x: 1\n").unwrap();
        assert!(merge_yaml_values(&mut target, deep_val, 0).is_err());

        let deep_prepend = format!("+x: [{}{}]", "{a: ".repeat(MAX_YAML_MERGE_DEPTH + 2) + "1", "}".repeat(MAX_YAML_MERGE_DEPTH + 2));
        let deep_pre_val: Value = serde_yaml::from_str(&deep_prepend).unwrap();
        assert!(merge_yaml_values(&mut target, deep_pre_val, 0).is_err());

        // Multiline-quoted alias bomb, chained alias bomb, flow-comma anchor & non-ASCII anchor must ALL be rejected
        let multiline_bomb = "\"a\n\": &a [1, 2, 3]\n\"b\n\": &b [*a, *a]\n";
        assert!(validate_override_yaml_text(multiline_bomb, MAX_OVERRIDE_SOURCE_BYTES).is_err());

        let chained_bomb = "a: &x [1,2]\nb: &y [*x, *x]\n";
        assert!(validate_override_yaml_text(chained_bomb, MAX_OVERRIDE_SOURCE_BYTES).is_err());

        assert!(validate_override_yaml_text("a: [1,&a [2,3]]\n", MAX_OVERRIDE_SOURCE_BYTES).is_err());
        assert!(validate_override_yaml_text("a: &锚 [1,2]\n", MAX_OVERRIDE_SOURCE_BYTES).is_err());
        assert!(validate_override_yaml_text("# note\ra: &x [1,2,3]\rb: &y [*x,*x]\r", MAX_OVERRIDE_SOURCE_BYTES).is_err());
        assert!(validate_override_yaml_text("# note\u{2028}a: &x [1,2,3]\u{2028}b: &y [*x,*x]\n", MAX_OVERRIDE_SOURCE_BYTES).is_err());
        assert!(validate_override_yaml_text("# note\u{0085}a: &x [1,2,3]\n", MAX_OVERRIDE_SOURCE_BYTES).is_err());

        // Normal wildcards, URL query ampersands, and spaced ampersands must remain allowed
        assert!(validate_override_yaml_text("+rules:\n  - DOMAIN-WILDCARD,*google*,PROXY\n  - DOMAIN-SUFFIX,*.local,DIRECT\n", MAX_OVERRIDE_SOURCE_BYTES).is_ok());
        assert!(validate_override_yaml_text("url: \"https://example.test/?a=1&b=2\"\n", MAX_OVERRIDE_SOURCE_BYTES).is_ok());
        assert!(validate_override_yaml_text("fake-ip-filter:\n  - '*.lan'\n", MAX_OVERRIDE_SOURCE_BYTES).is_ok());
    }

    #[test]
    fn traversal_cjk_name_js_patch_compose_and_post_override_sanitization() {
        let tmp = std::env::temp_dir().join(format!("sparklex-ovr-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        assert!(safe_override_source_path(&tmp, "../evil", OverrideKind::Yaml).is_err());
        assert!(safe_override_rendered_path(&tmp, "ok", "../bad").is_err());

        let base_yaml = "proxies:\n  - { name: NodeA, type: direct }\nproxy-groups:\n  - { name: PROXY, type: select, proxies: [NodeA] }\nrules:\n  - MATCH,PROXY\n";
        let ov_item = OverrideItem {
            id: "ov-1".into(),
            name: "中文覆写规则测试".repeat(5), // 40 CJK chars (120 UTF-8 bytes) — must pass!
            kind: OverrideKind::Yaml,
            scope: OverrideScope::Global,
            profile_id: None,
            enabled: true,
            order: 1,
            updated_at: String::new(),
            last_error: None,
        };
        save_override(
            &tmp,
            ov_item,
            "mixed-port: 7890\ntunnels:\n  - tcp,127.0.0.1:7890,127.0.0.1:22\n+rules:\n  - DOMAIN-SUFFIX,example.test,DIRECT\n",
        )
        .unwrap();

        // Add JS override patch that modifies log-level WITHOUT clobbering YAML #1's +rules
        let js_item = OverrideItem {
            id: "ov-js".into(),
            name: "JS Patch".into(),
            kind: OverrideKind::Js,
            scope: OverrideScope::Global,
            profile_id: None,
            enabled: true,
            order: 2,
            updated_at: String::new(),
            last_error: None,
        };
        save_override(&tmp, js_item, "function main(c){return c;}").unwrap();
        save_override_rendered_yaml(&tmp, "ov-js", "p1", "log-level: debug\n").unwrap();

        let (merged, applied, skipped) =
            apply_active_overrides_to_yaml(&tmp, Some("p1"), base_yaml).unwrap();
        assert_eq!(applied, vec!["ov-1", "ov-js"]);
        assert!(skipped.is_empty());
        assert!(merged.contains("example.test"));
        assert!(merged.contains("log-level: debug"));

        // Post-override SparkleX pipeline must STILL strip tunnels and enforce configured mixed_port
        let mut s = AppSettings::default();
        s.mixed_port = 17890;
        let final_cfg = build_runtime_yaml_with_extensions(
            Some(&merged),
            &s,
            &[],
            &[],
            &[],
            &HashMap::new(),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!final_cfg.yaml_text.contains("tunnels:"));
        assert!(final_cfg.yaml_text.contains("mixed-port: 17890"));
        assert!(final_cfg.yaml_text.contains("example.test"));

        // Disabling via toggle works cleanly without re-validating file content
        let t = toggle_override_enabled(&tmp, "ov-1", false).unwrap();
        assert!(!t.items.iter().find(|i| i.id == "ov-1").unwrap().enabled);

        // Rollback snapshot preserves rendered JS patch files across delete
        let snap = OverrideRollbackSnapshot::capture(&tmp, "ov-js", &[OverrideKind::Yaml, OverrideKind::Js], None);
        let rendered_path = safe_override_rendered_path(&tmp, "ov-js", "p1").unwrap();
        assert!(rendered_path.exists());
        delete_override(&tmp, "ov-js").unwrap();
        assert!(!rendered_path.exists());
        snap.restore(&tmp);
        assert!(rendered_path.exists());

        // Updating existing item with order=0 preserves original order
        let existing_js = load_overrides_store(&tmp)
            .items
            .into_iter()
            .find(|i| i.id == "ov-js")
            .unwrap();
        let orig_order = existing_js.order;
        let updated_store = save_override(
            &tmp,
            OverrideItem { order: 0, ..existing_js },
            "function main(c){return c;}",
        )
        .unwrap();
        assert_eq!(
            updated_store.items.iter().find(|i| i.id == "ov-js").unwrap().order,
            orig_order
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
