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
    std::env::var("SPARKLEX_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// Resolves SparkleX data directory and whether Portable Mode is active.
/// Priority:
/// 1. Non-empty `SPARKLEX_DATA_DIR` env override -> `(path, false)`
/// 2. `<exe_dir>/data` when `portable.flag` file or `data/` directory exists (no reparse points) -> `(data_dir, true)`
/// 3. `%LOCALAPPDATA%\SparkleX` -> `$HOME/.sparklex` -> `<temp>/SparkleX` -> `(path, false)`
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
        return (local.join("SparkleX"), false);
    }
    if let Some(home) = home_dir {
        return (home.join(".sparklex"), false);
    }
    (std::env::temp_dir().join("SparkleX"), false)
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
                    "[SparkleX] JSON 解析失败 ({}): {}，已备份原文件并回退默认值",
                    path.display(),
                    e
                );
                backup_corrupt_file(path, &bytes);
                T::default()
            }
        },
        Err(e) if e.kind() == ErrorKind::NotFound => T::default(),
        Err(e) => {
            eprintln!("[SparkleX] 读取 JSON 文件失败 ({}): {}", path.display(), e);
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
        let tmp = std::env::temp_dir().join(format!("sparklex-portable-{}", Uuid::new_v4().simple()));
        let exe_dir = tmp.join("app");
        let local_app = tmp.join("local");
        let home_dir = tmp.join("home");
        let env_dir = tmp.join("env");
        fs::create_dir_all(&exe_dir).unwrap();

        let (p1, portable1) = resolve_data_dir_with(None, Some(&exe_dir), Some(local_app.clone()), Some(home_dir.clone()));
        assert_eq!(p1, local_app.join("SparkleX"));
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
        assert_eq!(p5, home_dir.join(".sparklex"));
        assert!(!portable5);

        let _ = fs::remove_dir_all(&tmp);
    }
}
