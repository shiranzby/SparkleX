use chrono::Utc;
use serde::{de::DeserializeOwned, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

use crate::models::{
    AppProxyRule, AppSettings, ChainedProxyRule, CustomFontMeta, ProfileStore, RepairSnapshotMeta,
    UserRuleOverride,
};

fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
}

fn env_data_dir_override() -> Option<PathBuf> {
    for key in ["PRISMLINE_DATA_DIR", "SPARKLEX_DATA_DIR"] {
        if let Some(val) = std::env::var(key)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            return Some(PathBuf::from(val));
        }
    }
    None
}

/// Resolves Prismline data directory and whether Portable Mode is active.
/// Priority:
/// 1. Non-empty `PRISMLINE_DATA_DIR` (or transitional `SPARKLEX_DATA_DIR`) env override -> `(path, false)`
/// 2. `<exe_dir>/data` when `portable.flag` file or `data/` directory exists (no reparse points) -> `(data_dir, true)`
/// 3. `%LOCALAPPDATA%\Prismline` -> `$HOME/.prismline` -> `<temp>/Prismline` -> `(path, false)`
pub fn resolve_data_dir_with(
    env_override: Option<PathBuf>,
    exe_dir: Option<&Path>,
    local_app_data: Option<PathBuf>,
    home_dir: Option<PathBuf>,
) -> (PathBuf, bool) {
    if let Some(custom) = env_override {
        if !custom.as_os_str().is_empty() {
            return (custom, false);
        }
    }
    if let Some(ed) = exe_dir {
        if !crate::service_ipc::has_reparse_point_in_ancestry(ed) {
            let flag = ed.join("portable.flag");
            let data = ed.join("data");
            let flag_ok = flag.is_file() && !crate::service_ipc::has_reparse_point_in_ancestry(&flag);
            let data_ok = data.is_dir() && !crate::service_ipc::has_reparse_point_in_ancestry(&data);
            if (flag_ok || data_ok) && !crate::service_ipc::has_reparse_point_in_ancestry(&data) {
                return (data, true);
            }
        }
    }
    if let Some(local) = local_app_data {
        return (local.join("Prismline"), false);
    }
    if let Some(home) = home_dir {
        return (home.join(".prismline"), false);
    }
    (std::env::temp_dir().join("Prismline"), false)
}

/// Returns the legacy SparkleX data directory (`%LOCALAPPDATA%\SparkleX` or `$HOME/.sparklex`)
/// used strictly as a read-only source for one-time non-destructive migration.
pub fn legacy_sparklex_data_dir_with(
    local_app_data: Option<PathBuf>,
    home_dir: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(local) = local_app_data {
        return Some(local.join("SparkleX"));
    }
    home_dir.map(|home| home.join(".sparklex"))
}

const LEGACY_MIGRATION_MARKER: &str = ".migrated-from-sparklex";
const LEGACY_SKIP_TOP_LEVEL: [&str; 6] = [
    "instance.lock",
    "webview2",
    "cache",
    "logs",
    "system-proxy-lease.json",
    "work",
];

fn copy_file_atomic(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建迁移目录失败 {}: {}", parent.display(), e))?;
    }
    let file_name = dst
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("data");
    let tmp_name = format!(".{}.tmp.{}", file_name, Uuid::new_v4().simple());
    let tmp = match dst.parent() {
        Some(parent) => parent.join(tmp_name),
        None => PathBuf::from(tmp_name),
    };

    {
        let mut src_f = fs::File::open(src)
            .map_err(|e| format!("打开旧数据文件失败 {}: {}", src.display(), e))?;
        let mut tmp_f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("创建迁移临时文件失败 {}: {}", tmp.display(), e))?;
        if let Err(e) = std::io::copy(&mut src_f, &mut tmp_f).and_then(|_| tmp_f.sync_all()) {
            drop(tmp_f);
            let _ = fs::remove_file(&tmp);
            return Err(format!(
                "复制迁移文件失败 {} -> {}: {}",
                src.display(),
                dst.display(),
                e
            ));
        }
    }

    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(&tmp, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = matches!(
                    e.kind(),
                    ErrorKind::PermissionDenied | ErrorKind::WouldBlock
                );
                last_err = Some(e);
                if retryable && attempt < 3 {
                    std::thread::sleep(Duration::from_millis(15));
                    continue;
                }
                break;
            }
        }
    }

    let _ = fs::remove_file(&tmp);
    Err(format!(
        "原子替换迁移文件失败 {} -> {}: {}",
        src.display(),
        dst.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "未知错误".to_string())
    ))
}

fn copy_dir_recursive_regular_only(
    src: &Path,
    dst: &Path,
    top_level: bool,
    defer_sentinels: bool,
) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建迁移目录失败 {}: {}", dst.display(), e))?;
    let entries =
        fs::read_dir(src).map_err(|e| format!("读取旧数据目录失败 {}: {}", src.display(), e))?;
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("遍历旧数据目录失败: {}", e))?;
        let name = entry.file_name();
        if top_level {
            let name_low = name.to_string_lossy().to_ascii_lowercase();
            if LEGACY_SKIP_TOP_LEVEL.iter().any(|s| *s == name_low) {
                continue;
            }
            if defer_sentinels && (name_low == "settings.json" || name_low == "profiles.json") {
                continue;
            }
        }
        let src_path = entry.path();
        if crate::service_ipc::has_reparse_point_in_ancestry(&src_path) {
            continue;
        }
        let meta = match fs::symlink_metadata(&src_path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let ft = meta.file_type();
        if ft.is_symlink() {
            continue;
        }
        let dst_path = dst.join(&name);
        if ft.is_dir() {
            copy_dir_recursive_regular_only(&src_path, &dst_path, false, false)?;
        } else if ft.is_file() && !dst_path.exists() {
            copy_file_atomic(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

fn upgrade_migrated_settings_in_dir(dir: &Path) -> Result<(), String> {
    let settings_path = dir.join("settings.json");
    if !settings_path.is_file() {
        return Ok(());
    }
    let raw = fs::read_to_string(&settings_path)
        .map_err(|e| format!("读取迁移后设置文件失败 {}: {}", settings_path.display(), e))?;
    if let Ok(mut settings) = serde_json::from_str::<AppSettings>(&raw) {
        if settings.brand_name == "SparkleX" {
            settings.brand_name = "Prismline".to_string();
            write_json(&settings_path, &settings)?;
        }
    }
    Ok(())
}

fn copy_sentinel_file_if_present(
    legacy_dir: &Path,
    target_dir: &Path,
    file_name: &str,
) -> Result<(), String> {
    let src_path = legacy_dir.join(file_name);
    if !src_path.exists() || crate::service_ipc::has_reparse_point_in_ancestry(&src_path) {
        return Ok(());
    }
    let Ok(meta) = fs::symlink_metadata(&src_path) else {
        return Ok(());
    };
    let ft = meta.file_type();
    if ft.is_symlink() || !ft.is_file() {
        return Ok(());
    }
    let dst_path = target_dir.join(file_name);
    if !dst_path.exists() {
        copy_file_atomic(&src_path, &dst_path)?;
    }
    Ok(())
}

/// Performs a one-time, non-destructive copy from a legacy `SparkleX` data directory into
/// `target_dir` when `target_dir` has not yet been initialized. Never modifies or deletes
/// anything inside `legacy_dir`. Returns `Ok(true)` if migration ran, `Ok(false)` if skipped.
pub fn maybe_migrate_from_legacy_sparklex_dir(
    target_dir: &Path,
    legacy_dir: &Path,
) -> Result<bool, String> {
    if normalized_dir_key(target_dir) == normalized_dir_key(legacy_dir) {
        return Ok(false);
    }
    if !legacy_dir.exists() || !legacy_dir.is_dir() {
        return Ok(false);
    }
    if crate::service_ipc::has_reparse_point_in_ancestry(legacy_dir) {
        return Err("拒绝从包含符号链接或重解析点的旧 SparkleX 目录迁移".to_string());
    }
    if target_dir.exists() && crate::service_ipc::has_reparse_point_in_ancestry(target_dir) {
        return Err("拒绝迁移至包含符号链接或重解析点的 Prismline 目录".to_string());
    }
    if target_dir.join(LEGACY_MIGRATION_MARKER).exists()
        || target_dir.join("settings.json").exists()
        || target_dir.join("profiles.json").exists()
    {
        return Ok(false);
    }
    // Check parent ancestry of target_dir before creating it
    if let Some(parent) = target_dir.parent() {
        if parent.exists() && crate::service_ipc::has_reparse_point_in_ancestry(parent) {
            return Err("拒绝迁移至包含符号链接或重解析点的父目录".to_string());
        }
    }

    let marker_body = format!(
        "migrated_at={}\nsource={}\n",
        Utc::now().to_rfc3339(),
        legacy_dir.display()
    );

    if !target_dir.exists() {
        if let Some(parent) = target_dir.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建迁移父目录失败 {}: {}", parent.display(), e))?;
            let target_name = target_dir
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|n| !n.is_empty())
                .unwrap_or("Prismline");
            let staging = parent.join(format!(".{}.migrating-{}", target_name, Uuid::new_v4().simple()));
            let stage_result = (|| -> Result<(), String> {
                copy_dir_recursive_regular_only(legacy_dir, &staging, true, false)?;
                upgrade_migrated_settings_in_dir(&staging)?;
                atomic_write_str(&staging.join(LEGACY_MIGRATION_MARKER), &marker_body)?;
                Ok(())
            })();
            if let Err(e) = stage_result {
                let _ = fs::remove_dir_all(&staging);
                return Err(e);
            }
            if let Err(e) = fs::rename(&staging, target_dir) {
                let _ = fs::remove_dir_all(&staging);
                if target_dir.join(LEGACY_MIGRATION_MARKER).exists() {
                    return Ok(false);
                }
                return Err(format!(
                    "原子提交迁移目录失败 {} -> {}: {}",
                    staging.display(),
                    target_dir.display(),
                    e
                ));
            }
            return Ok(true);
        }
    }

    copy_dir_recursive_regular_only(legacy_dir, target_dir, true, true)?;
    copy_sentinel_file_if_present(legacy_dir, target_dir, "profiles.json")?;
    copy_sentinel_file_if_present(legacy_dir, target_dir, "settings.json")?;
    upgrade_migrated_settings_in_dir(target_dir)?;
    atomic_write_str(&target_dir.join(LEGACY_MIGRATION_MARKER), &marker_body)?;
    Ok(true)
}

pub fn migrate_legacy_data_dir_if_needed(base: &Path) -> Result<bool, String> {
    if is_isolated_data_dir(base) || is_portable_mode() {
        return Ok(false);
    }
    let Some(legacy) = legacy_sparklex_data_dir_with(
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
    ) else {
        return Ok(false);
    };
    maybe_migrate_from_legacy_sparklex_dir(base, &legacy)
}

pub fn default_app_data_dir() -> PathBuf {
    resolve_data_dir_with(
        None,
        current_exe_dir().as_deref(),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
    )
    .0
}

pub fn app_data_dir() -> PathBuf {
    resolve_data_dir_with(
        env_data_dir_override(),
        current_exe_dir().as_deref(),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
    )
    .0
}

pub fn is_portable_mode() -> bool {
    resolve_data_dir_with(
        env_data_dir_override(),
        current_exe_dir().as_deref(),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
    )
    .1
}

fn normalized_dir_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy().replace('/', "\\");
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
    stripped.trim_end_matches('\\').to_ascii_lowercase()
}

pub fn is_isolated_data_dir(base: &Path) -> bool {
    if env_data_dir_override().is_some() {
        return true;
    }
    normalized_dir_key(base) != normalized_dir_key(&default_app_data_dir())
}

pub fn is_live_app_dir(base: &Path) -> bool {
    if env_data_dir_override().is_some() {
        return false;
    }
    !is_isolated_data_dir(base) && normalized_dir_key(base) == normalized_dir_key(&app_data_dir())
}

/// Acquires an OS-enforced exclusive lockfile for a specific data directory.
/// Returns `Ok(None)` when another live process already holds the same directory.
pub fn acquire_instance_lock(base: &Path) -> Result<Option<fs::File>, String> {
    fs::create_dir_all(base)
        .map_err(|e| format!("创建数据目录失败 {}: {}", base.display(), e))?;
    let lock_path = base.join("instance.lock");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::OpenOptionsExt;
        match OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&lock_path)
        {
            Ok(file) => Ok(Some(file)),
            Err(e) if matches!(e.raw_os_error(), Some(32) | Some(33)) => Ok(None),
            Err(e) => Err(format!("获取实例锁失败 {}: {}", lock_path.display(), e)),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map(Some)
            .map_err(|e| format!("获取实例锁失败 {}: {}", lock_path.display(), e))
    }
}

pub fn ensure_dirs(base: &Path) -> Result<(), String> {
    for sub in ["", "profiles", "work", "bin", "fonts", "snapshots", "cache"] {
        let p = if sub.is_empty() {
            base.to_path_buf()
        } else {
            base.join(sub)
        };
        fs::create_dir_all(&p).map_err(|e| format!("创建目录失败 {}: {}", p.display(), e))?;
    }
    let icons_dir = icon_cache_dir(base);
    fs::create_dir_all(&icons_dir)
        .map_err(|e| format!("创建图标缓存目录失败 {}: {}", icons_dir.display(), e))?;
    Ok(())
}

/// Validates external resource IDs against a strict ASCII `[A-Za-z0-9_-]` whitelist
/// to prevent path traversal (`..`, `/`, `\`, NUL) when composing file paths.
pub fn validate_safe_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("资源 ID 不能为空且长度不能超过 128 个字符".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!(
            "非法资源 ID（仅允许字母、数字、'-' 与 '_'）: {}",
            id
        ));
    }
    Ok(trimmed)
}

pub fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建父目录失败 {}: {}", parent.display(), e))?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("data");
    let tmp_name = format!(".{}.tmp.{}", file_name, Uuid::new_v4().simple());
    let tmp = match path.parent() {
        Some(parent) => parent.join(tmp_name),
        None => PathBuf::from(tmp_name),
    };

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("创建临时文件失败 {}: {}", tmp.display(), e))?;
        if let Err(e) = f.write_all(data).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = fs::remove_file(&tmp);
            return Err(format!("写入临时文件失败 {}: {}", tmp.display(), e));
        }
    }

    // Never delete `path` before rename: on Windows `fs::rename` calls MoveFileExW
    // with MOVEFILE_REPLACE_EXISTING, keeping the original intact if rename fails.
    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = matches!(
                    e.kind(),
                    ErrorKind::PermissionDenied | ErrorKind::WouldBlock
                );
                last_err = Some(e);
                if retryable && attempt < 3 {
                    std::thread::sleep(Duration::from_millis(15));
                    continue;
                }
                break;
            }
        }
    }

    let _ = fs::remove_file(&tmp);
    Err(format!(
        "原子替换文件失败 {}: {}",
        path.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "未知错误".to_string())
    ))
}

pub fn atomic_write_str(path: &Path, text: &str) -> Result<(), String> {
    atomic_write_bytes(path, text.as_bytes())
}

fn backup_corrupt_file(path: &Path, raw: &[u8]) {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("data.json");
    let primary_bak = path.with_file_name(format!("{}.corrupt.bak", file_name));

    if let Ok(existing) = fs::read(&primary_bak) {
        if existing == raw {
            return;
        }
        let ts = Utc::now().format("%Y%m%d%H%M%S");
        let fallback_bak = path.with_file_name(format!("{}.corrupt-{}.bak", file_name, ts));
        let _ = atomic_write_bytes(&fallback_bak, raw);
    } else {
        let _ = atomic_write_bytes(&primary_bak, raw);
    }
}

pub fn read_json_or_default<T: DeserializeOwned + Default>(path: &Path) -> T {
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<T>(&bytes) {
            Ok(val) => val,
            Err(e) => {
                eprintln!(
                    "[Prismline] JSON 解析失败 ({}): {}，已备份原文件并回退默认值",
                    path.display(),
                    e
                );
                backup_corrupt_file(path, &bytes);
                T::default()
            }
        },
        Err(e) if e.kind() == ErrorKind::NotFound => T::default(),
        Err(e) => {
            eprintln!("[Prismline] 读取 JSON 文件失败 ({}): {}", path.display(), e);
            T::default()
        }
    }
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("JSON 序列化失败: {}", e))?;
    atomic_write_str(path, &text)
}

pub fn settings_path(base: &Path) -> PathBuf {
    base.join("settings.json")
}

pub fn profiles_index_path(base: &Path) -> PathBuf {
    base.join("profiles.json")
}

pub fn safe_profile_yaml_path(base: &Path, id: &str) -> Result<PathBuf, String> {
    let clean_id = validate_safe_id(id)?;
    Ok(base.join("profiles").join(format!("{}.yaml", clean_id)))
}

pub fn icon_cache_dir(base: &Path) -> PathBuf {
    base.join("cache").join("icons")
}

/// Computes a deterministic SHA-256 hex key for an executable or asset path,
/// ensuring cache filenames contain only `[0-9a-f]` without path separators.
pub fn compute_icon_cache_key(target_path: &str) -> String {
    let normalized = target_path.trim().replace('/', "\\").to_ascii_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{:02x}", byte));
    }
    hex
}

/// Resolves a cache file inside `<base>/cache/icons/<key>.png` after strict
/// ID validation and parent-directory containment verification.
pub fn safe_icon_cache_path(base: &Path, cache_key: &str) -> Result<PathBuf, String> {
    let clean_key = validate_safe_id(cache_key)?;
    let dir = icon_cache_dir(base);
    let candidate = dir.join(format!("{}.png", clean_key));
    if candidate.parent() != Some(dir.as_path()) {
        return Err("图标缓存路径越界".to_string());
    }
    Ok(candidate)
}

pub fn chains_path(base: &Path) -> PathBuf {
    base.join("chains.json")
}

pub fn app_rules_path(base: &Path) -> PathBuf {
    base.join("app_rules.json")
}

pub fn user_rules_path(base: &Path) -> PathBuf {
    base.join("user_rules.json")
}

pub fn fonts_index_path(base: &Path) -> PathBuf {
    base.join("fonts").join("index.json")
}

pub fn snapshots_index_path(base: &Path) -> PathBuf {
    base.join("snapshots").join("index.json")
}

pub fn group_selections_path(base: &Path) -> PathBuf {
    base.join("group-selections.json")
}

pub fn runtime_config_path(base: &Path) -> PathBuf {
    base.join("work").join("runtime-config.yaml")
}

pub fn runtime_backup_path(base: &Path) -> PathBuf {
    base.join("work").join("runtime-config.last-good.yaml")
}

pub fn load_settings(base: &Path) -> AppSettings {
    let mut settings: AppSettings = read_json_or_default(&settings_path(base));
    settings.advanced.normalize();
    settings.normalize_engine_mode();
    settings.normalize_pac_fields();
    settings
}

pub fn save_settings(base: &Path, settings: &AppSettings) -> Result<(), String> {
    ensure_dirs(base)?;
    let mut normalized = settings.clone();
    normalized.advanced.normalize();
    normalized.normalize_engine_mode();
    normalized.normalize_pac_fields();
    write_json(&settings_path(base), &normalized)
}

pub fn load_profile_store(base: &Path) -> ProfileStore {
    read_json_or_default(&profiles_index_path(base))
}

pub fn save_profile_store(base: &Path, store: &ProfileStore) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&profiles_index_path(base), store)
}

pub fn load_chains(base: &Path) -> Vec<ChainedProxyRule> {
    read_json_or_default(&chains_path(base))
}

pub fn save_chains(base: &Path, chains: &[ChainedProxyRule]) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&chains_path(base), &chains)
}

pub fn load_app_rules(base: &Path) -> Vec<AppProxyRule> {
    read_json_or_default(&app_rules_path(base))
}

pub fn save_app_rules(base: &Path, rules: &[AppProxyRule]) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&app_rules_path(base), &rules)
}

pub fn load_user_rules(base: &Path) -> Vec<UserRuleOverride> {
    read_json_or_default(&user_rules_path(base))
}

pub fn save_user_rules(base: &Path, rules: &[UserRuleOverride]) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&user_rules_path(base), &rules)
}

pub fn load_custom_fonts(base: &Path) -> Vec<CustomFontMeta> {
    read_json_or_default(&fonts_index_path(base))
}

pub fn save_custom_fonts(base: &Path, fonts: &[CustomFontMeta]) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&fonts_index_path(base), &fonts)
}

pub fn load_snapshots(base: &Path) -> Vec<RepairSnapshotMeta> {
    read_json_or_default(&snapshots_index_path(base))
}

pub fn save_snapshots(base: &Path, list: &[RepairSnapshotMeta]) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&snapshots_index_path(base), &list)
}

pub fn load_group_selections(base: &Path) -> HashMap<String, String> {
    read_json_or_default(&group_selections_path(base))
}

pub fn save_group_selections(base: &Path, map: &HashMap<String, String>) -> Result<(), String> {
    ensure_dirs(base)?;
    write_json(&group_selections_path(base), map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_json_is_backed_up_before_falling_back_to_default() {
        let tmp = std::env::temp_dir().join(format!("sparklex-storage-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let file = settings_path(&tmp);
        let broken = r#"{ "mixedPort": 17890, BROKEN_JSON"#;
        fs::write(&file, broken).unwrap();

        let loaded: AppSettings = read_json_or_default(&file);
        assert_eq!(loaded, AppSettings::default());

        let bak = tmp.join("settings.json.corrupt.bak");
        assert!(bak.is_file(), "corrupt backup must exist");
        assert_eq!(fs::read_to_string(&bak).unwrap(), broken);

        // Repeated reads with same corruption must not spam extra backup files
        let _: AppSettings = read_json_or_default(&file);
        let bak_count = fs::read_dir(&tmp)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt"))
            .count();
        assert_eq!(bak_count, 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn validate_safe_id_blocks_path_traversal_and_accepts_safe_ids() {
        assert!(validate_safe_id("demo-sg_01").is_ok());
        assert!(validate_safe_id("a1b2c3d4e5f6").is_ok());
        assert!(validate_safe_id("../settings").is_err());
        assert!(validate_safe_id("..\\settings").is_err());
        assert!(validate_safe_id("sub/dir").is_err());
        assert!(validate_safe_id("sub\\dir").is_err());
        assert!(validate_safe_id("bad\0id").is_err());
        assert!(validate_safe_id("   ").is_err());
    }

    #[test]
    fn atomic_write_keeps_existing_file_intact_on_replace_and_writes_new_content() {
        let tmp = std::env::temp_dir().join(format!("sparklex-atomic-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let target = tmp.join("runtime-config.yaml");
        atomic_write_str(&target, "v1").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "v1");

        atomic_write_str(&target, "v2-updated").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "v2-updated");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn icon_cache_path_is_deterministic_and_blocks_traversal() {
        let base = PathBuf::from(r"C:\Users\Test\AppData\Local\SparkleX");
        let k1 = compute_icon_cache_key(r"C:\Program Files\App\app.exe");
        let k2 = compute_icon_cache_key("c:/program files/app/app.exe");
        assert_eq!(k1, k2);
        assert_eq!(k1.len(), 64);
        assert!(k1.bytes().all(|b| b.is_ascii_hexdigit()));

        let valid = safe_icon_cache_path(&base, &k1).unwrap();
        assert_eq!(valid.parent().unwrap(), icon_cache_dir(&base).as_path());
        assert!(valid.ends_with(format!("{}.png", k1)));

        assert!(safe_icon_cache_path(&base, "../evil").is_err());
        assert!(safe_icon_cache_path(&base, "..\\evil").is_err());
        assert!(safe_icon_cache_path(&base, "sub/icon").is_err());
        assert!(safe_icon_cache_path(&base, "bad:name").is_err());
        assert!(safe_icon_cache_path(&base, "").is_err());
    }

    #[test]
    fn isolated_dir_and_instance_lock_prevent_same_dir_reentry() {
        let live = default_app_data_dir();
        assert!(!is_isolated_data_dir(&live));
        let dir_a = std::env::temp_dir().join(format!("sparklex-lock-a-{}", Uuid::new_v4()));
        let dir_b = std::env::temp_dir().join(format!("sparklex-lock-b-{}", Uuid::new_v4()));
        assert!(is_isolated_data_dir(&dir_a));

        let lock_a1 = acquire_instance_lock(&dir_a).unwrap();
        assert!(lock_a1.is_some());
        #[cfg(target_os = "windows")]
        {
            let lock_a2 = acquire_instance_lock(&dir_a).unwrap();
            assert!(lock_a2.is_none());
        }
        let lock_b1 = acquire_instance_lock(&dir_b).unwrap();
        assert!(lock_b1.is_some());

        drop(lock_a1);
        let lock_a3 = acquire_instance_lock(&dir_a).unwrap();
        assert!(lock_a3.is_some());
        drop(lock_a3);
        drop(lock_b1);
        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn resolve_data_dir_priority_and_portable_mode() {
        let tmp = std::env::temp_dir().join(format!("prismline-portable-{}", Uuid::new_v4().simple()));
        let exe_dir = tmp.join("app");
        let local_app = tmp.join("local");
        let home_dir = tmp.join("home");
        let env_dir = tmp.join("env");
        fs::create_dir_all(&exe_dir).unwrap();

        let (p1, portable1) = resolve_data_dir_with(None, Some(&exe_dir), Some(local_app.clone()), Some(home_dir.clone()));
        assert_eq!(p1, local_app.join("Prismline"));
        assert!(!portable1);

        fs::write(exe_dir.join("portable.flag"), b"").unwrap();
        let (p2, portable2) = resolve_data_dir_with(None, Some(&exe_dir), Some(local_app.clone()), Some(home_dir.clone()));
        assert_eq!(p2, exe_dir.join("data"));
        assert!(portable2);

        let _ = fs::remove_file(exe_dir.join("portable.flag"));
        fs::create_dir_all(exe_dir.join("data")).unwrap();
        let (p3, portable3) = resolve_data_dir_with(None, Some(&exe_dir), Some(local_app.clone()), Some(home_dir.clone()));
        assert_eq!(p3, exe_dir.join("data"));
        assert!(portable3);

        let (p4, portable4) = resolve_data_dir_with(Some(env_dir.clone()), Some(&exe_dir), Some(local_app.clone()), Some(home_dir.clone()));
        assert_eq!(p4, env_dir);
        assert!(!portable4);

        let plain_exe = tmp.join("plain");
        fs::create_dir_all(&plain_exe).unwrap();
        let (p5, portable5) = resolve_data_dir_with(None, Some(&plain_exe), None, Some(home_dir.clone()));
        assert_eq!(p5, home_dir.join(".prismline"));
        assert!(!portable5);

        assert_eq!(
            legacy_sparklex_data_dir_with(Some(local_app.clone()), Some(home_dir.clone())),
            Some(local_app.join("SparkleX"))
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn migrates_legacy_sparklex_dir_non_destructively_and_respects_isolation() {
        let tmp = std::env::temp_dir().join(format!("prismline-migrate-{}", Uuid::new_v4().simple()));
        let legacy = tmp.join("SparkleX");
        let target = tmp.join("Prismline");
        fs::create_dir_all(legacy.join("profiles")).unwrap();
        fs::create_dir_all(legacy.join("logs")).unwrap();
        fs::create_dir_all(legacy.join("cache")).unwrap();
        fs::create_dir_all(legacy.join("work")).unwrap();
        fs::write(legacy.join("instance.lock"), b"lock").unwrap();
        fs::write(legacy.join("system-proxy-lease.json"), b"{}").unwrap();
        fs::write(legacy.join("logs").join("startup.log"), b"old log").unwrap();
        fs::write(legacy.join("profiles").join("p1.yaml"), b"mixed-port: 17890\n").unwrap();
        fs::write(legacy.join("profiles.json"), b"{\"activeId\":\"p1\",\"items\":[]}").unwrap();

        let mut s = AppSettings::default();
        s.brand_name = "SparkleX".to_string();
        s.webdav.backup_path = "SparkleX".to_string();
        save_settings(&legacy, &s).unwrap();

        let migrated = maybe_migrate_from_legacy_sparklex_dir(&target, &legacy).unwrap();
        assert!(migrated);
        assert!(target.join(".migrated-from-sparklex").is_file());
        assert!(target.join("profiles").join("p1.yaml").is_file());
        assert!(target.join("profiles.json").is_file());
        assert!(!target.join("instance.lock").exists());
        assert!(!target.join("system-proxy-lease.json").exists());
        assert!(!target.join("logs").exists());
        assert!(!target.join("cache").exists());
        assert!(!target.join("work").exists());
        // No staging directories left behind after atomic rename
        let leftovers: Vec<_> = fs::read_dir(&tmp)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".migrating-"))
            .collect();
        assert!(leftovers.is_empty());

        // Legacy directory stays completely intact and untouched
        assert!(legacy.join("settings.json").is_file());
        assert!(legacy.join("instance.lock").is_file());
        assert_eq!(load_settings(&legacy).brand_name, "SparkleX");

        // Default brand_name upgraded to Prismline while WebDAV backup_path stays compatible
        let migrated_s = load_settings(&target);
        assert_eq!(migrated_s.brand_name, "Prismline");
        assert_eq!(migrated_s.webdav.backup_path, "SparkleX");

        // Idempotent: second run returns Ok(false)
        assert!(!maybe_migrate_from_legacy_sparklex_dir(&target, &legacy).unwrap());

        // Pre-created empty target directory migrates cleanly with deferred sentinels
        let target_precreated = tmp.join("Prismline-precreated");
        fs::create_dir_all(&target_precreated).unwrap();
        assert!(maybe_migrate_from_legacy_sparklex_dir(&target_precreated, &legacy).unwrap());
        assert!(target_precreated.join(".migrated-from-sparklex").is_file());
        assert!(target_precreated.join("profiles.json").is_file());
        assert!(target_precreated.join("profiles").join("p1.yaml").is_file());
        assert_eq!(load_settings(&target_precreated).brand_name, "Prismline");

        // Partial interrupted retry (non-sentinel copied, sentinels/marker missing) completes
        let target_partial = tmp.join("Prismline-partial");
        fs::create_dir_all(target_partial.join("profiles")).unwrap();
        fs::write(target_partial.join("profiles").join("p1.yaml"), b"mixed-port: 17890\n").unwrap();
        assert!(maybe_migrate_from_legacy_sparklex_dir(&target_partial, &legacy).unwrap());
        assert!(target_partial.join(".migrated-from-sparklex").is_file());
        assert!(target_partial.join("profiles.json").is_file());
        assert_eq!(load_settings(&target_partial).brand_name, "Prismline");

        // Custom brand_name preserved
        let target_custom = tmp.join("Prismline-custom");
        s.brand_name = "MyCustomProxy".to_string();
        save_settings(&legacy, &s).unwrap();
        assert!(maybe_migrate_from_legacy_sparklex_dir(&target_custom, &legacy).unwrap());
        assert_eq!(load_settings(&target_custom).brand_name, "MyCustomProxy");

        // Same directory is a no-op
        assert!(!maybe_migrate_from_legacy_sparklex_dir(&legacy, &legacy).unwrap());

        let _ = fs::remove_dir_all(&tmp);
    }
}
