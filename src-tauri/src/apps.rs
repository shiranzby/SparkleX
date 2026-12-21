use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use quick_xml::events::Event;
use quick_xml::{Reader, XmlVersion};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};
use sysinfo::{ProcessRefreshKind, RefreshKind, System, UpdateKind};

const MAX_ICON_MEM_CACHE: usize = 1024;
const GENERIC_PARENT_STEMS: &[&str] = &[
    "explorer",
    "svchost",
    "services",
    "wininit",
    "sihost",
    "runtimebroker",
    "taskhostw",
    "cmd",
    "powershell",
    "pwsh",
    "conhost",
    "rundll32",
    "msiexec",
];
const GENERIC_STOP_DIRS: &[&str] = &[
    "program files",
    "program files (x86)",
    "programdata",
    "appdata",
    "local",
    "roaming",
    "locallow",
    "programs",
    "windows",
    "system32",
    "syswow64",
    "winsxs",
    "users",
    "common files",
    "windowsapps",
];

fn icon_mem_cache() -> &'static Mutex<HashMap<String, Option<String>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_installed_apps_store() -> &'static RwLock<Vec<InstalledAppInfo>> {
    static STORE: OnceLock<RwLock<Vec<InstalledAppInfo>>> = OnceLock::new();
    STORE.get_or_init(|| RwLock::new(Vec::new()))
}

fn get_cached_mem_icon(key: &str) -> Option<Option<String>> {
    icon_mem_cache().lock().ok()?.get(key).cloned()
}

fn set_cached_mem_icon(key: String, val: Option<String>) {
    if let Ok(mut guard) = icon_mem_cache().lock() {
        if guard.len() >= MAX_ICON_MEM_CACHE {
            guard.clear();
        }
        guard.insert(key, val);
    }
}

/// Returns true when `dir` is a filesystem root or generic OS/install container directory
/// where ancestor main-`.exe` scanning must stop so unrelated apps never cross-contaminate icons.
pub fn is_generic_stop_directory(dir: &Path) -> bool {
    if dir.parent().is_none() {
        return true;
    }
    let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
        return true;
    };
    let lower = name.trim().to_ascii_lowercase();
    lower.is_empty() || GENERIC_STOP_DIRS.contains(&lower.as_str())
}

fn is_generic_parent_stem(name: &str) -> bool {
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(name)
        .trim()
        .to_ascii_lowercase();
    GENERIC_PARENT_STEMS.contains(&stem.as_str())
}

use crate::models::{InstalledAppInfo, RunningProcessInfo};
use crate::storage::{
    app_data_dir, atomic_write_bytes, compute_icon_cache_key, safe_icon_cache_path,
};

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_ICON_ASSET_BYTES: u64 = 2 * 1024 * 1024;
const START_MENU_MAX_DEPTH: usize = 5;

const EXCLUDED_EXACT_STEMS: &[&str] = &[
    "update",
    "updater",
    "autoupdate",
    "autoupdater",
    "squirrel",
    "createdump",
    "elevation_service",
    "notification_helper",
    "chrome_pwa_launcher",
    "vc_redist",
];

const SYSTEM_SHELL_STEMS: &[&str] = &[
    "cmd",
    "powershell",
    "pwsh",
    "msiexec",
    "rundll32",
    "conhost",
    "control",
    "explorer",
    "regsvr32",
    "wscript",
    "cscript",
];

/// Returns true when `path` is not a `.exe` or belongs to an uninstaller,
/// crash reporter, or updater helper rather than an application's main binary.
pub fn is_excluded_helper_exe(path: &Path) -> bool {
    let is_exe = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !is_exe {
        return true;
    }
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return true;
    };
    let lower = stem.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    if lower.starts_with("unins")
        || lower.contains("uninstall")
        || stem.contains("卸载")
        || lower.contains("crashpad")
        || lower.contains("crashreporter")
        || lower.contains("crash_reporter")
        || lower.contains("breakpad")
    {
        return true;
    }
    EXCLUDED_EXACT_STEMS.contains(&lower.as_str())
}

fn is_system_shell_exe(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = stem.trim().to_ascii_lowercase();
    SYSTEM_SHELL_STEMS.contains(&lower.as_str())
}

fn normalize_alnum(input: &str) -> String {
    input
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Picks the most likely main application `.exe` from `candidates`, filtering
/// out uninstallers, crashpad handlers, and updaters first.
pub fn select_main_exe_from_candidates(candidates: &[PathBuf], app_name: &str) -> Option<PathBuf> {
    let norm_app = normalize_alnum(app_name);
    let words: Vec<String> = app_name
        .split(|c: char| !c.is_alphanumeric())
        .map(|w| w.trim().to_ascii_lowercase())
        .filter(|w| w.len() >= 2)
        .collect();

    let mut best: Option<(i64, String, PathBuf)> = None;

    for candidate in candidates {
        if is_excluded_helper_exe(candidate) {
            continue;
        }
        let stem = candidate
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        let lower_stem = stem.to_ascii_lowercase();
        let norm_stem = normalize_alnum(stem);

        let mut score: i64 = 0;
        if !norm_app.is_empty() && !norm_stem.is_empty() {
            if norm_stem == norm_app {
                score += 120;
            } else if norm_app.contains(&norm_stem) || norm_stem.contains(&norm_app) {
                score += 70;
            }
        }
        for w in &words {
            if lower_stem.contains(w) {
                score += 25;
            }
        }
        if let Some(parent_name) = candidate
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
        {
            let norm_parent = normalize_alnum(parent_name);
            if !norm_parent.is_empty() && norm_parent == norm_stem {
                score += 30;
            }
        }
        for penalty in [
            "helper", "service", "daemon", "console", "setup", "repair", "worker", "renderer",
            "gpu", "elevate",
        ] {
            if lower_stem.contains(penalty) {
                score -= 45;
            }
        }
        if let Ok(meta) = fs::metadata(candidate) {
            let size_bonus = (meta.len() / (64 * 1024)).min(15) as i64;
            score += size_bonus;
        }

        let sort_key = candidate.to_string_lossy().to_ascii_lowercase();
        let replace = match &best {
            None => true,
            Some((best_score, best_key, _)) => {
                score > *best_score || (score == *best_score && sort_key < *best_key)
            }
        };
        if replace {
            best = Some((score, sort_key, candidate.clone()));
        }
    }

    best.map(|(_, _, path)| path)
}

/// Extracts `<Target.exe>` from Squirrel `Update.exe --processStart <Target.exe>` arguments.
pub fn parse_squirrel_process_start(args: &str) -> Option<String> {
    let idx = args.to_ascii_lowercase().find("--processstart")?;
    let rest = args[idx + "--processstart".len()..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
    if rest.is_empty() {
        return None;
    }
    let token = if let Some(after_quote) = rest.strip_prefix('"') {
        let end = after_quote.find('"')?;
        &after_quote[..end]
    } else {
        rest.split_whitespace().next()?
    };
    let clean = token.trim().trim_matches('"');
    if clean.to_ascii_lowercase().ends_with(".exe") {
        Some(clean.to_string())
    } else {
        None
    }
}

fn resolve_squirrel_main_exe(update_exe: &Path, args: &str) -> Option<PathBuf> {
    let target_name = parse_squirrel_process_start(args)?;
    let root = update_exe.parent()?;
    let direct = root.join(&target_name);
    if direct.is_file() && !is_excluded_helper_exe(&direct) {
        return Some(direct);
    }
    let mut app_dirs: Vec<PathBuf> = fs::read_dir(root)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.to_ascii_lowercase().starts_with("app-"))
                    .unwrap_or(false)
        })
        .collect();
    app_dirs.sort_by(|a, b| b.cmp(a));
    for dir in app_dirs {
        let cand = dir.join(&target_name);
        if cand.is_file() && !is_excluded_helper_exe(&cand) {
            return Some(cand);
        }
    }
    None
}

fn clean_exe_path(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_string();
    if s.is_empty() {
        return None;
    }
    if let Some(comma) = s.rfind(',') {
        let tail = &s[comma + 1..];
        if tail.trim().chars().all(|c| c.is_ascii_digit() || c == '-') {
            s = s[..comma].trim().to_string();
        }
    }
    if s.starts_with('"') {
        if let Some(end) = s[1..].find('"') {
            s = s[1..1 + end].to_string();
        }
    } else if let Some(idx) = s.to_ascii_lowercase().find(".exe") {
        s = s[..idx + 4].to_string();
    }
    let s = s.trim_matches('"').trim().to_string();
    let path = Path::new(&s);
    if s.to_ascii_lowercase().ends_with(".exe") && path.is_file() && !is_excluded_helper_exe(path) {
        Some(s)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppxApplicationEntry {
    pub executable: String,
    pub display_name: Option<String>,
    pub logo: Option<String>,
    pub app_list_entry_none: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AppxManifestParsed {
    pub identity_name: Option<String>,
    pub display_name: Option<String>,
    pub publisher_display_name: Option<String>,
    pub properties_logo: Option<String>,
    pub is_framework: bool,
    pub is_resource_package: bool,
    pub applications: Vec<AppxApplicationEntry>,
}

fn attr_value(e: &quick_xml::events::BytesStart<'_>, keys: &[&str]) -> Option<String> {
    for attr in e.attributes().flatten() {
        let raw_key: &str = attr.key.as_ref();
        let local = raw_key.rsplit(':').next().unwrap_or(raw_key);
        if keys.iter().any(|k| local.eq_ignore_ascii_case(k)) {
            if let Ok(val) = attr.normalized_value(XmlVersion::Implicit1_0) {
                let s = val.trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
    }
    None
}

/// Parses an MSIX/Appx `AppxManifest.xml` into structured package and application metadata.
pub fn parse_appx_manifest_info(xml: &str) -> Option<AppxManifestParsed> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut out = AppxManifestParsed::default();
    let mut in_properties = false;
    let mut current_text_tag: Option<String> = None;
    let mut current_app: Option<AppxApplicationEntry> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => {
                let name_q = e.name();
                let full_name: &str = name_q.as_ref();
                let local = full_name.rsplit(':').next().unwrap_or(full_name);
                match local {
                    "Identity" => {
                        out.identity_name = attr_value(e, &["Name"]);
                    }
                    "Properties" => {
                        in_properties = true;
                    }
                    "Application" => {
                        let exe = attr_value(e, &["Executable"]).unwrap_or_default();
                        current_app = Some(AppxApplicationEntry {
                            executable: exe,
                            display_name: None,
                            logo: None,
                            app_list_entry_none: false,
                        });
                    }
                    "VisualElements" => {
                        if let Some(app) = current_app.as_mut() {
                            if let Some(dn) = attr_value(e, &["DisplayName"]) {
                                app.display_name = Some(dn);
                            }
                            if let Some(logo) =
                                attr_value(e, &["Square44x44Logo", "Square150x150Logo", "Logo"])
                            {
                                app.logo = Some(logo);
                            }
                            if let Some(entry) = attr_value(e, &["AppListEntry"]) {
                                if entry.eq_ignore_ascii_case("none") {
                                    app.app_list_entry_none = true;
                                }
                            }
                        }
                    }
                    _ if in_properties => {
                        current_text_tag = Some(local.to_string());
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                let name_q = e.name();
                let full_name: &str = name_q.as_ref();
                let local = full_name.rsplit(':').next().unwrap_or(full_name);
                match local {
                    "Identity" => {
                        out.identity_name = attr_value(e, &["Name"]);
                    }
                    "VisualElements" => {
                        if let Some(app) = current_app.as_mut() {
                            if let Some(dn) = attr_value(e, &["DisplayName"]) {
                                app.display_name = Some(dn);
                            }
                            if let Some(logo) =
                                attr_value(e, &["Square44x44Logo", "Square150x150Logo", "Logo"])
                            {
                                app.logo = Some(logo);
                            }
                            if let Some(entry) = attr_value(e, &["AppListEntry"]) {
                                if entry.eq_ignore_ascii_case("none") {
                                    app.app_list_entry_none = true;
                                }
                            }
                        }
                    }
                    "Application" => {
                        if let Some(exe) = attr_value(e, &["Executable"]) {
                            out.applications.push(AppxApplicationEntry {
                                executable: exe,
                                display_name: None,
                                logo: None,
                                app_list_entry_none: false,
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref t)) => {
                if in_properties {
                    if let Some(tag) = current_text_tag.as_deref() {
                        let decoded = t.xml_content(XmlVersion::Implicit1_0);
                        let val = decoded.trim().to_string();
                        if !val.is_empty() {
                            match tag {
                                "DisplayName" => out.display_name = Some(val),
                                "PublisherDisplayName" => {
                                    out.publisher_display_name = Some(val);
                                }
                                "Logo" => out.properties_logo = Some(val),
                                "Framework" => {
                                    out.is_framework = val.eq_ignore_ascii_case("true");
                                }
                                "ResourcePackage" => {
                                    out.is_resource_package = val.eq_ignore_ascii_case("true");
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let name_q = e.name();
                let full_name: &str = name_q.as_ref();
                let local = full_name.rsplit(':').next().unwrap_or(full_name);
                match local {
                    "Properties" => {
                        in_properties = false;
                        current_text_tag = None;
                    }
                    "Application" => {
                        if let Some(app) = current_app.take() {
                            if !app.executable.is_empty() {
                                out.applications.push(app);
                            }
                        }
                    }
                    _ if in_properties => {
                        current_text_tag = None;
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return None,
            _ => {}
        }
    }

    Some(out)
}

fn resolve_appx_logo_asset(package_root: &Path, relative_logo: &str) -> Option<PathBuf> {
    let clean = relative_logo.trim().replace('/', "\\");
    if clean.is_empty() {
        return None;
    }
    let base_rel = Path::new(&clean);
    let direct = package_root.join(base_rel);
    if direct.is_file() {
        return Some(direct);
    }
    let parent = direct.parent()?;
    let stem = base_rel.file_stem()?.to_str()?;
    let ext = base_rel.extension().and_then(|e| e.to_str()).unwrap_or("png");

    let suffixes = [
        "targetsize-48",
        "targetsize-48_altform-unplated",
        "targetsize-32",
        "scale-200",
        "scale-150",
        "scale-125",
        "scale-100",
    ];
    for suffix in suffixes {
        let candidate = parent.join(format!("{}.{}.{}", stem, suffix, ext));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Ok(entries) = fs::read_dir(parent) {
        let prefix = format!("{}.", stem.to_ascii_lowercase());
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(fname) = p.file_name().and_then(|n| n.to_str()) {
                    let lower = fname.to_ascii_lowercase();
                    if lower.starts_with(&prefix) && lower.ends_with(".png") {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

fn read_valid_png(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() == 0 || meta.len() > MAX_ICON_ASSET_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    if bytes.len() >= PNG_MAGIC.len() && &bytes[..8] == PNG_MAGIC {
        Some(bytes)
    } else {
        None
    }
}

fn is_cache_fresh(cache_path: &Path, source_path: &Path) -> bool {
    let Ok(cache_meta) = fs::metadata(cache_path) else {
        return false;
    };
    let Ok(src_meta) = fs::metadata(source_path) else {
        return true;
    };
    match (cache_meta.modified(), src_meta.modified()) {
        (Ok(c_time), Ok(s_time)) => c_time >= s_time,
        _ => true,
    }
}

#[cfg(target_os = "windows")]
mod win_native {
    use super::*;
    use std::mem::size_of;
    use windows::core::{Interface, HRESULT, PCWSTR};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
    };
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::{
        ExtractIconExW, SHGetFileInfoW, SHLoadIndirectString, IShellLinkW, ShellLink, SHFILEINFOW,
        SHGFI_ICON, SHGFI_LARGEICON, SLGP_RAWPATH,
    };
    use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct IconGuard(HICON);
    impl Drop for IconGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DestroyIcon(self.0);
                }
            }
        }
    }

    struct BitmapGuard(HBITMAP);
    impl Drop for BitmapGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteObject(HGDIOBJ(self.0 .0));
                }
            }
        }
    }

    struct ScreenDcGuard(HDC);
    impl Drop for ScreenDcGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = ReleaseDC(None, self.0);
                }
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn from_wide_buf(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len]).trim().to_string()
    }

    fn init_com_apartment() -> Result<ComGuard, String> {
        let hr: HRESULT = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if hr.0 == 0 || hr.0 == 1 {
            Ok(ComGuard(true))
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(ComGuard(false))
        } else {
            Err(format!("初始化 COM 组件失败: HRESULT(0x{:08X})", hr.0 as u32))
        }
    }

    pub fn resolve_lnk_native(lnk_path: &Path) -> Result<(String, String), String> {
        if !lnk_path.is_file() {
            return Err(format!("快捷方式不存在: {}", lnk_path.display()));
        }
        let _com = init_com_apartment()?;
        let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| format!("创建 ShellLink 实例失败: {}", e))?;
        let persist: IPersistFile = link
            .cast()
            .map_err(|e| format!("获取 IPersistFile 接口失败: {}", e))?;

        let wide_lnk = to_wide_null(&lnk_path.to_string_lossy());
        unsafe { persist.Load(PCWSTR(wide_lnk.as_ptr()), STGM_READ) }
            .map_err(|e| format!("读取快捷方式失败: {}", e))?;

        let mut path_buf = vec![0u16; 1024];
        let _ = unsafe { link.GetPath(&mut path_buf, std::ptr::null_mut(), 0) };
        let mut target = from_wide_buf(&path_buf);
        if target.is_empty() {
            path_buf.fill(0);
            let _ = unsafe {
                link.GetPath(&mut path_buf, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
            };
            target = from_wide_buf(&path_buf);
        }

        let mut args_buf = vec![0u16; 1024];
        let _ = unsafe { link.GetArguments(&mut args_buf) };
        let args = from_wide_buf(&args_buf);

        if target.is_empty() {
            return Err("快捷方式未指向有效可执行文件".to_string());
        }

        let target_path = PathBuf::from(&target);
        if target_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case("update.exe"))
            .unwrap_or(false)
        {
            if let Some(real_exe) = resolve_squirrel_main_exe(&target_path, &args) {
                return Ok((real_exe.to_string_lossy().to_string(), args));
            }
        }

        Ok((target, args))
    }

    pub fn resolve_indirect_string(raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if !trimmed.starts_with("@{") {
            return None;
        }
        let wide_src = to_wide_null(trimmed);
        let mut out = vec![0u16; 512];
        unsafe { SHLoadIndirectString(PCWSTR(wide_src.as_ptr()), &mut out, None) }.ok()?;
        let text = from_wide_buf(&out);
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }

    fn hicon_to_png_bytes(hicon: IconGuard) -> Option<Vec<u8>> {
        let mut info = ICONINFO::default();
        unsafe { GetIconInfo(hicon.0, &mut info) }.ok()?;
        let color_guard = BitmapGuard(info.hbmColor);
        let mask_guard = BitmapGuard(info.hbmMask);

        let target_bmp = if !color_guard.0.is_invalid() {
            color_guard.0
        } else {
            mask_guard.0
        };
        if target_bmp.is_invalid() {
            return None;
        }

        let mut bm = BITMAP::default();
        let got_obj = unsafe {
            GetObjectW(
                HGDIOBJ(target_bmp.0),
                size_of::<BITMAP>() as i32,
                Some(&mut bm as *mut _ as *mut _),
            )
        };
        if got_obj == 0 || bm.bmWidth <= 0 || bm.bmHeight <= 0 {
            return None;
        }

        let width = bm.bmWidth;
        let height = if color_guard.0.is_invalid() {
            (bm.bmHeight / 2).max(1)
        } else {
            bm.bmHeight
        };

        let pixel_count = usize::try_from(width).ok()?.checked_mul(usize::try_from(height).ok()?)?;
        let byte_len = pixel_count.checked_mul(4)?;
        let mut bgra = vec![0u8; byte_len];

        let screen_dc = ScreenDcGuard(unsafe { GetDC(None) });
        if screen_dc.0.is_invalid() {
            return None;
        }

        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };

        if !color_guard.0.is_invalid() {
            let lines = unsafe {
                GetDIBits(
                    screen_dc.0,
                    color_guard.0,
                    0,
                    height as u32,
                    Some(bgra.as_mut_ptr() as *mut _),
                    &mut bmi,
                    DIB_RGB_COLORS,
                )
            };
            if lines == 0 {
                return None;
            }
        }

        // Legacy 24bpp/8bpp/4bpp/1bpp icons store alpha=0 in hbmColor and use hbmMask for transparency.
        let needs_mask = color_guard.0.is_invalid() || bgra.chunks_exact(4).all(|px| px[3] == 0);
        if needs_mask && !mask_guard.0.is_invalid() {
            let mut mask_bgra = vec![0u8; byte_len];
            let mut mask_bmi = BITMAPINFO::default();
            mask_bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            };
            let mask_lines = unsafe {
                GetDIBits(
                    screen_dc.0,
                    mask_guard.0,
                    0,
                    height as u32,
                    Some(mask_bgra.as_mut_ptr() as *mut _),
                    &mut mask_bmi,
                    DIB_RGB_COLORS,
                )
            };
            if mask_lines > 0 {
                for (px, m) in bgra.chunks_exact_mut(4).zip(mask_bgra.chunks_exact(4)) {
                    let is_transparent = m[0] != 0 || m[1] != 0 || m[2] != 0;
                    px[3] = if is_transparent { 0 } else { 255 };
                }
            }
        }

        // Convert BGRA -> RGBA in place
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
        }

        let mut png_bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png_bytes, width as u32, height as u32);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().ok()?;
            writer.write_image_data(&bgra).ok()?;
        }
        Some(png_bytes)
    }

    /// Extracts ONLY an embedded PE icon via `ExtractIconExW`.
    /// Never falls back to `SHGetFileInfoW`, so helper binaries without custom icons return `None`
    /// and allow parent-app / ancestor-directory icon association to kick in.
    pub fn extract_embedded_pe_icon_png_bytes(exe_path: &Path) -> Option<Vec<u8>> {
        if !exe_path.is_file() {
            return None;
        }
        let wide = to_wide_null(&exe_path.to_string_lossy());
        let mut large_icon = HICON::default();
        let count = unsafe {
            ExtractIconExW(PCWSTR(wide.as_ptr()), 0, Some(&mut large_icon), None, 1)
        };
        if count == 0 || large_icon.is_invalid() {
            return None;
        }
        hicon_to_png_bytes(IconGuard(large_icon))
    }

    /// Fallback icon via `SHGetFileInfoW` (may return Windows' generic blank `.exe` icon).
    pub fn extract_shell_fallback_icon_png_bytes(exe_path: &Path) -> Option<Vec<u8>> {
        if !exe_path.is_file() {
            return None;
        }
        let wide = to_wide_null(&exe_path.to_string_lossy());
        let mut shfi = SHFILEINFOW::default();
        let res = unsafe {
            SHGetFileInfoW(
                PCWSTR(wide.as_ptr()),
                FILE_ATTRIBUTE_NORMAL,
                Some(&mut shfi),
                size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_LARGEICON,
            )
        };
        if res == 0 || shfi.hIcon.is_invalid() {
            return None;
        }
        hicon_to_png_bytes(IconGuard(shfi.hIcon))
    }
}

fn source_mtime_stamp(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Extracts strictly an embedded PE icon (or explicit MSIX PNG asset) and caches it under
/// `<base>/cache/icons/<sha256>.png`. Returns `None` if no real icon is embedded.
pub fn extract_and_cache_embedded_icon_data_url(
    base: &Path,
    exe_path: &str,
    preferred_asset: Option<&Path>,
) -> Option<String> {
    let trimmed = exe_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let source_path = preferred_asset.unwrap_or_else(|| Path::new(trimmed));
    let base_key = base.to_string_lossy().to_ascii_lowercase();
    let mtime_stamp = source_mtime_stamp(source_path);
    let mem_key = match preferred_asset {
        Some(a) => format!(
            "asset::{}::{}::{}::{}",
            base_key,
            trimmed.to_ascii_lowercase(),
            a.to_string_lossy().to_ascii_lowercase(),
            mtime_stamp
        ),
        None => format!("pe::{}::{}::{}", base_key, trimmed.to_ascii_lowercase(), mtime_stamp),
    };
    if let Some(hit) = get_cached_mem_icon(&mem_key) {
        return hit;
    }

    let cache_key = match preferred_asset {
        Some(a) => compute_icon_cache_key(&format!("asset::{}::{}", trimmed, a.to_string_lossy())),
        None => compute_icon_cache_key(trimmed),
    };
    let cache_path = safe_icon_cache_path(base, &cache_key).ok()?;

    if is_cache_fresh(&cache_path, source_path) {
        if let Some(cached_png) = read_valid_png(&cache_path) {
            let url = format!("data:image/png;base64,{}", BASE64.encode(&cached_png));
            set_cached_mem_icon(mem_key, Some(url.clone()));
            return Some(url);
        }
    }

    if let Some(asset_path) = preferred_asset {
        if let Some(asset_png) = read_valid_png(asset_path) {
            let _ = atomic_write_bytes(&cache_path, &asset_png);
            let url = format!("data:image/png;base64,{}", BASE64.encode(&asset_png));
            set_cached_mem_icon(mem_key, Some(url.clone()));
            return Some(url);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(png_bytes) = win_native::extract_embedded_pe_icon_png_bytes(Path::new(trimmed)) {
            let _ = atomic_write_bytes(&cache_path, &png_bytes);
            let url = format!("data:image/png;base64,{}", BASE64.encode(&png_bytes));
            set_cached_mem_icon(mem_key, Some(url.clone()));
            return Some(url);
        }
    }

    set_cached_mem_icon(mem_key, None);
    None
}

/// Extracts and caches a `SHGetFileInfoW` fallback icon under a separate `shell-fallback::` key
/// so generic blank `.exe` icons never poison the embedded PE icon cache.
pub fn extract_and_cache_shell_fallback_icon_data_url(
    base: &Path,
    exe_path: &str,
) -> Option<String> {
    let trimmed = exe_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let base_key = base.to_string_lossy().to_ascii_lowercase();
    let mtime_stamp = source_mtime_stamp(Path::new(trimmed));
    let mem_key = format!(
        "shell-fallback::{}::{}::{}",
        base_key,
        trimmed.to_ascii_lowercase(),
        mtime_stamp
    );
    if let Some(hit) = get_cached_mem_icon(&mem_key) {
        return hit;
    }

    let cache_key = compute_icon_cache_key(&format!("shell-fallback::{}", trimmed));
    let cache_path = safe_icon_cache_path(base, &cache_key).ok()?;
    if is_cache_fresh(&cache_path, Path::new(trimmed)) {
        if let Some(cached_png) = read_valid_png(&cache_path) {
            let url = format!("data:image/png;base64,{}", BASE64.encode(&cached_png));
            set_cached_mem_icon(mem_key, Some(url.clone()));
            return Some(url);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(png_bytes) = win_native::extract_shell_fallback_icon_png_bytes(Path::new(trimmed)) {
            let _ = atomic_write_bytes(&cache_path, &png_bytes);
            let url = format!("data:image/png;base64,{}", BASE64.encode(&png_bytes));
            set_cached_mem_icon(mem_key, Some(url.clone()));
            return Some(url);
        }
    }

    set_cached_mem_icon(mem_key, None);
    None
}

/// Finds the best main application `.exe` in ancestor directories (up to 5 levels above `exe_path`),
/// stopping before generic container directories (`Program Files`, `AppData`, `Windows`, etc.).
pub fn find_ancestor_main_exe(exe_path: &Path) -> Option<PathBuf> {
    let self_lower = exe_path.to_string_lossy().to_ascii_lowercase();
    let mut cur = exe_path.parent()?;
    for _ in 0..5 {
        if is_generic_stop_directory(cur) {
            break;
        }
        let dir_name = cur
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        if let Ok(entries) = fs::read_dir(cur) {
            let candidates: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.to_string_lossy().to_ascii_lowercase() != self_lower
                })
                .collect();
            if let Some(picked) = select_main_exe_from_candidates(&candidates, dir_name) {
                return Some(picked);
            }
        }
        cur = match cur.parent() {
            Some(p) => p,
            None => break,
        };
    }
    None
}

fn find_installed_app_icon_by_prefix(
    exe_path: &Path,
    installed_apps: &[InstalledAppInfo],
) -> Option<String> {
    let exe_parent = exe_path.parent()?;
    let mut best: Option<(usize, &str)> = None;
    for app in installed_apps {
        let Some(ref icon) = app.icon_data_url else {
            continue;
        };
        let Some(app_dir) = Path::new(&app.exe_path).parent() else {
            continue;
        };
        if is_generic_stop_directory(app_dir) {
            continue;
        }
        if exe_parent.starts_with(app_dir) || exe_path.starts_with(app_dir) {
            let depth = app_dir.components().count();
            if best.map(|(d, _)| depth > d).unwrap_or(true) {
                best = Some((depth, icon.as_str()));
            }
        }
    }
    best.map(|(_, icon)| icon.to_string())
}

fn resolve_tiers_1_to_3(
    base: &Path,
    exe_path: &str,
    installed_apps: &[InstalledAppInfo],
) -> Option<String> {
    let trimmed = exe_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Tier 1: direct embedded PE icon
    if let Some(icon) = extract_and_cache_embedded_icon_data_url(base, trimmed, None) {
        return Some(icon);
    }
    let path = Path::new(trimmed);
    // Tier 2: installed-app directory prefix match (deepest non-generic match)
    if let Some(icon) = find_installed_app_icon_by_prefix(path, installed_apps) {
        return Some(icon);
    }
    // Tier 3: ancestor directory main `.exe` icon
    if let Some(main_exe) = find_ancestor_main_exe(path) {
        if let Some(icon) =
            extract_and_cache_embedded_icon_data_url(base, &main_exe.to_string_lossy(), None)
        {
            return Some(icon);
        }
    }
    None
}

/// 5-tier associated app icon resolver for helper/child binaries:
/// 1. Direct PE embedded icon (`ExtractIconExW` only)
/// 2. Deepest non-generic installed-app folder prefix
/// 3. Ancestor folder main `.exe` walk (up to 5 levels, stops at generic OS dirs)
/// 4. Live `parent_pid` chain walk (up to 6 hops, skips generic shells/hosts)
/// 5. Separate `SHGetFileInfoW` shell fallback cache
pub fn resolve_associated_app_icon(
    base: &Path,
    exe_path: Option<&str>,
    pid: Option<u32>,
    installed_apps: &[InstalledAppInfo],
    sys: Option<&System>,
) -> Option<String> {
    if let Some(p) = exe_path {
        if let Some(icon) = resolve_tiers_1_to_3(base, p, installed_apps) {
            return Some(icon);
        }
    }

    // Tier 4: live parent_pid walk
    if let (Some(system), Some(start_pid)) = (sys, pid) {
        let mut visited = HashSet::new();
        visited.insert(start_pid);
        let mut cursor = system
            .process(sysinfo::Pid::from_u32(start_pid))
            .and_then(|p| p.parent());
        for _ in 0..6 {
            let Some(parent_pid) = cursor else {
                break;
            };
            let raw_pid = parent_pid.as_u32();
            if !visited.insert(raw_pid) {
                break;
            }
            let Some(parent_proc) = system.process(parent_pid) else {
                break;
            };
            let parent_name = parent_proc.name().to_string_lossy().to_string();
            if !is_generic_parent_stem(&parent_name) {
                if let Some(parent_exe) = parent_proc.exe() {
                    if let Some(icon) = resolve_tiers_1_to_3(
                        base,
                        &parent_exe.to_string_lossy(),
                        installed_apps,
                    ) {
                        return Some(icon);
                    }
                }
            }
            cursor = parent_proc.parent();
        }
    }

    // Tier 5: Shell fallback (separate cache key so it never poisons PE cache)
    if let Some(p) = exe_path {
        return extract_and_cache_shell_fallback_icon_data_url(base, p);
    }
    None
}

/// Extracts only real installed-app icons (MSIX PNG asset, embedded PE, or ancestor main `.exe`)
/// without falling back to `SHGetFileInfoW`, preventing generic blank `.exe` icons from poisoning
/// Tier 2 prefix matching for child/helper processes.
fn extract_real_installed_icon(
    base: &Path,
    exe_path: &str,
    preferred_asset: Option<&Path>,
) -> Option<String> {
    if preferred_asset.is_some() {
        if let Some(icon) = extract_and_cache_embedded_icon_data_url(base, exe_path, preferred_asset)
        {
            return Some(icon);
        }
    }
    if let Some(icon) = extract_and_cache_embedded_icon_data_url(base, exe_path, None) {
        return Some(icon);
    }
    if let Some(main_exe) = find_ancestor_main_exe(Path::new(exe_path)) {
        if let Some(icon) =
            extract_and_cache_embedded_icon_data_url(base, &main_exe.to_string_lossy(), None)
        {
            return Some(icon);
        }
    }
    None
}

/// Extracts an app icon (preferring an explicit PNG asset for MSIX packages or Win32 embedded icon),
/// falling back through ancestor main `.exe` and finally `SHGetFileInfoW` under a separate cache key.
pub fn extract_and_cache_icon_data_url(
    base: &Path,
    exe_path: &str,
    preferred_asset: Option<&Path>,
) -> Option<String> {
    if preferred_asset.is_some() {
        if let Some(icon) = extract_and_cache_embedded_icon_data_url(base, exe_path, preferred_asset)
        {
            return Some(icon);
        }
    }
    let installed = last_installed_apps_store()
        .read()
        .map(|g| g.clone())
        .unwrap_or_default();
    resolve_associated_app_icon(base, Some(exe_path), None, &installed, None)
}

pub fn extract_app_icon_for_exe(exe_path: &str) -> Option<String> {
    let base = app_data_dir();
    extract_and_cache_icon_data_url(&base, exe_path, None)
}

fn collect_exes_in_install_dir(dir: &Path, app_name: &str) -> Option<String> {
    if !dir.is_dir() {
        return None;
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    let entries = fs::read_dir(dir).ok()?;
    let mut subdirs: Vec<PathBuf> = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            candidates.push(p);
        } else if p.is_dir() {
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                let lower = name.to_ascii_lowercase();
                if lower.starts_with("app-") || lower == "bin" || lower == "application" {
                    subdirs.push(p);
                }
            }
        }
    }

    if let Some(picked) = select_main_exe_from_candidates(&candidates, app_name) {
        return Some(picked.to_string_lossy().to_string());
    }

    subdirs.sort_by(|a, b| b.cmp(a));
    for sub in subdirs {
        if let Ok(sub_entries) = fs::read_dir(sub) {
            let sub_files: Vec<PathBuf> = sub_entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_file())
                .collect();
            if let Some(picked) = select_main_exe_from_candidates(&sub_files, app_name) {
                return Some(picked.to_string_lossy().to_string());
            }
        }
    }
    None
}

fn collect_lnk_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > START_MENU_MAX_DEPTH || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_lnk_files(&p, depth + 1, out);
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("lnk"))
            .unwrap_or(false)
        {
            out.push(p);
        }
    }
}

#[cfg(target_os = "windows")]
fn resolve_msix_display_name(
    manifest: &AppxManifestParsed,
    reg_display_name: Option<&str>,
    pkg_full_name: &str,
) -> Option<String> {
    let app_dn = manifest
        .applications
        .iter()
        .find(|a| !a.app_list_entry_none)
        .and_then(|a| a.display_name.as_deref());

    for candidate in [
        app_dn,
        manifest.display_name.as_deref(),
        reg_display_name,
    ]
    .into_iter()
    .flatten()
    {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("@{") {
            if let Some(resolved) = win_native::resolve_indirect_string(trimmed) {
                return Some(resolved);
            }
            continue;
        }
        if let Some(res_key) = trimmed.strip_prefix("ms-resource:") {
            let pkg_name = manifest.identity_name.as_deref().unwrap_or("");
            let cleaned_key = res_key.trim_start_matches('/');
            let attempts = [
                format!("@{{{}?ms-resource://{}/resources/{}}}", pkg_full_name, pkg_name, cleaned_key),
                format!("@{{{}?ms-resource://{}/{}}}", pkg_full_name, pkg_name, cleaned_key),
                format!("@{{{}?{}}}", pkg_full_name, trimmed),
            ];
            for attempt in attempts {
                if let Some(resolved) = win_native::resolve_indirect_string(&attempt) {
                    return Some(resolved);
                }
            }
            continue;
        }
        return Some(trimmed.to_string());
    }

    None
}

#[cfg(target_os = "windows")]
fn scan_registry_apps(
    base: &Path,
    apps: &mut Vec<InstalledAppInfo>,
    seen_paths: &mut HashSet<String>,
) {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let subkeys = [
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
    ];

    for (root, path) in subkeys {
        let Ok(uninstall) = RegKey::predef(root).open_subkey(path) else {
            continue;
        };
        for key_name in uninstall.enum_keys().flatten() {
            let Ok(item) = uninstall.open_subkey(&key_name) else {
                continue;
            };
            let sys_comp: u32 = item.get_value("SystemComponent").unwrap_or(0);
            let parent_key: String = item.get_value("ParentKeyName").unwrap_or_default();
            let release_type: String = item.get_value("ReleaseType").unwrap_or_default();
            if sys_comp == 1
                || !parent_key.trim().is_empty()
                || matches!(
                    release_type.trim(),
                    "Hotfix" | "Update" | "Security Update"
                )
            {
                continue;
            }

            let name: String = item.get_value("DisplayName").unwrap_or_default();
            let trimmed_name = name.trim();
            if trimmed_name.is_empty() {
                continue;
            }
            let icon: String = item.get_value("DisplayIcon").unwrap_or_default();
            let loc: String = item.get_value("InstallLocation").unwrap_or_default();
            let publisher: Option<String> = item
                .get_value::<String, _>("Publisher")
                .ok()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty());

            let exe = clean_exe_path(&icon)
                .or_else(|| collect_exes_in_install_dir(Path::new(loc.trim()), trimmed_name));

            if let Some(exe_path) = exe {
                if seen_paths.insert(exe_path.to_ascii_lowercase()) {
                    let icon_data_url = extract_real_installed_icon(base, &exe_path, None);
                    apps.push(InstalledAppInfo {
                        id: key_name,
                        name: trimmed_name.to_string(),
                        exe_path,
                        source: "Registry".to_string(),
                        publisher,
                        icon_data_url,
                    });
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn scan_start_menu_shortcuts(
    base: &Path,
    apps: &mut Vec<InstalledAppInfo>,
    seen_paths: &mut HashSet<String>,
) {
    let mut lnk_roots: Vec<PathBuf> = Vec::new();
    if let Ok(pd) = std::env::var("ProgramData") {
        lnk_roots.push(PathBuf::from(pd).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    if let Ok(ad) = std::env::var("APPDATA") {
        lnk_roots.push(PathBuf::from(ad).join(r"Microsoft\Windows\Start Menu\Programs"));
    }
    let mut lnk_files: Vec<PathBuf> = Vec::new();
    for root_dir in lnk_roots {
        collect_lnk_files(&root_dir, 0, &mut lnk_files);
    }
    for lnk_path in lnk_files {
        let Some(stem) = lnk_path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let trimmed_name = stem.trim();
        let lower_name = trimmed_name.to_ascii_lowercase();
        if trimmed_name.is_empty()
            || lower_name.contains("uninstall")
            || trimmed_name.contains("卸载")
        {
            continue;
        }
        let Ok((target, _args)) = win_native::resolve_lnk_native(&lnk_path) else {
            continue;
        };
        let target_path = Path::new(&target);
        if !target_path.is_file()
            || is_excluded_helper_exe(target_path)
            || is_system_shell_exe(target_path)
        {
            continue;
        }
        if seen_paths.insert(target.to_ascii_lowercase()) {
            let icon_data_url = extract_real_installed_icon(base, &target, None);
            apps.push(InstalledAppInfo {
                id: format!("lnk-{}", &compute_icon_cache_key(&target)[..12]),
                name: trimmed_name.to_string(),
                exe_path: target,
                source: "StartMenu".to_string(),
                publisher: None,
                icon_data_url,
            });
        }
    }
}

#[cfg(target_os = "windows")]
fn scan_msix_apps(
    base: &Path,
    apps: &mut Vec<InstalledAppInfo>,
    seen_paths: &mut HashSet<String>,
) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let appx_key = r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";
    let Ok(packages) = hkcu.open_subkey(appx_key) else {
        return;
    };

    for pkg_full_name in packages.enum_keys().flatten() {
        let Ok(pkg_item) = packages.open_subkey(&pkg_full_name) else {
            continue;
        };
        let pkg_root_str: String = pkg_item.get_value("PackageRootFolder").unwrap_or_default();
        let pkg_root = Path::new(pkg_root_str.trim());
        if pkg_root_str.trim().is_empty() || !pkg_root.is_dir() {
            continue;
        }
        let Ok(manifest_xml) = fs::read_to_string(pkg_root.join("AppxManifest.xml")) else {
            continue;
        };
        let Some(manifest) = parse_appx_manifest_info(&manifest_xml) else {
            continue;
        };
        if manifest.is_framework || manifest.is_resource_package {
            continue;
        }

        let Some(app_entry) = manifest
            .applications
            .iter()
            .find(|a| !a.app_list_entry_none && !is_excluded_helper_exe(Path::new(&a.executable)))
        else {
            continue;
        };

        let reg_dn: Option<String> = pkg_item.get_value("DisplayName").ok();
        let Some(display_name) =
            resolve_msix_display_name(&manifest, reg_dn.as_deref(), &pkg_full_name)
        else {
            continue;
        };

        let exe_buf = pkg_root.join(&app_entry.executable);
        if !exe_buf.is_file() || is_excluded_helper_exe(&exe_buf) {
            continue;
        }
        let exe_path = exe_buf.to_string_lossy().to_string();
        if !seen_paths.insert(exe_path.to_ascii_lowercase()) {
            continue;
        }

        let logo_asset = app_entry
            .logo
            .as_deref()
            .or(manifest.properties_logo.as_deref())
            .and_then(|rel| resolve_appx_logo_asset(pkg_root, rel));

        let icon_data_url = extract_real_installed_icon(base, &exe_path, logo_asset.as_deref());
        let publisher = manifest
            .publisher_display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with("ms-resource:") && !s.starts_with("@{"))
            .map(|s| s.to_string());

        apps.push(InstalledAppInfo {
            id: pkg_full_name,
            name: display_name,
            exe_path,
            source: "MSIX".to_string(),
            publisher,
            icon_data_url,
        });
    }
}

pub fn scan_installed_apps_in_dir(base: &Path) -> Vec<InstalledAppInfo> {
    let mut apps: Vec<InstalledAppInfo> = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    #[cfg(target_os = "windows")]
    {
        scan_registry_apps(base, &mut apps, &mut seen_paths);
        scan_start_menu_shortcuts(base, &mut apps, &mut seen_paths);
        scan_msix_apps(base, &mut apps, &mut seen_paths);
    }

    let _ = (base, &mut seen_paths);
    apps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    // Store only real (Tier 1/3/MSIX) icons for Tier 2 prefix matching before applying Tier 5 display fallbacks
    if let Ok(mut store) = last_installed_apps_store().write() {
        *store = apps.clone();
    }
    for app in &mut apps {
        if app.icon_data_url.is_none() {
            app.icon_data_url = extract_and_cache_shell_fallback_icon_data_url(base, &app.exe_path);
        }
    }
    apps
}

pub fn scan_installed_apps() -> Vec<InstalledAppInfo> {
    let base = app_data_dir();
    scan_installed_apps_in_dir(&base)
}

pub fn scan_running_processes() -> Vec<RunningProcessInfo> {
    let base = app_data_dir();
    let installed_apps = last_installed_apps_store()
        .read()
        .map(|g| g.clone())
        .unwrap_or_default();

    let refresh = RefreshKind::new().with_processes(
        ProcessRefreshKind::new()
            .with_exe(UpdateKind::OnlyIfNotSet)
            .with_cmd(UpdateKind::OnlyIfNotSet),
    );
    let sys = System::new_with_specifics(refresh);
    let mut icon_memo: HashMap<(String, Option<u32>), Option<String>> = HashMap::new();

    let mut list: Vec<RunningProcessInfo> = sys
        .processes()
        .iter()
        .map(|(pid, proc_info)| {
            let raw_pid = pid.as_u32();
            let exe_path = proc_info.exe().map(|p| p.to_string_lossy().to_string());
            let cmd_joined = proc_info
                .cmd()
                .iter()
                .map(|s| s.to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join(" ");
            let parent_pid = proc_info.parent().map(|p| p.as_u32());
            let parent_name = proc_info
                .parent()
                .and_then(|ppid| sys.process(ppid))
                .map(|pp| pp.name().to_string_lossy().to_string());
            let icon_data_url = match exe_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(exe_non_empty) => {
                    let memo_key = (exe_non_empty.to_ascii_lowercase(), parent_pid);
                    if let Some(cached) = icon_memo.get(&memo_key) {
                        cached.clone()
                    } else {
                        let resolved = resolve_associated_app_icon(
                            &base,
                            Some(exe_non_empty),
                            Some(raw_pid),
                            &installed_apps,
                            Some(&sys),
                        );
                        icon_memo.insert(memo_key, resolved.clone());
                        resolved
                    }
                }
                None => resolve_associated_app_icon(
                    &base,
                    None,
                    Some(raw_pid),
                    &installed_apps,
                    Some(&sys),
                ),
            };
            RunningProcessInfo {
                pid: raw_pid,
                name: proc_info.name().to_string_lossy().to_string(),
                exe_path,
                cmdline: if cmd_joined.is_empty() {
                    None
                } else {
                    Some(cmd_joined)
                },
                parent_pid,
                parent_name,
                icon_data_url,
            }
        })
        .collect();

    list.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then(a.pid.cmp(&b.pid))
    });
    list
}

pub fn resolve_shortcut_target(lnk_path: &str) -> Result<String, String> {
    let trimmed = lnk_path.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with(".exe") {
        if !Path::new(trimmed).exists() {
            return Err(format!("可执行文件不存在: {}", trimmed));
        }
        return Ok(trimmed.to_string());
    }
    if !lower.ends_with(".lnk") {
        return Err("仅支持 .exe 或 .lnk 快捷方式文件".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let (target, _args) = win_native::resolve_lnk_native(Path::new(trimmed))?;
        Ok(target)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("当前操作系统不支持 .lnk 解析".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn filters_unins_crashpad_update_and_selects_main_executable() {
        assert!(is_excluded_helper_exe(Path::new(r"C:\App\unins000.exe")));
        assert!(is_excluded_helper_exe(Path::new(r"C:\App\Uninstall.exe")));
        assert!(is_excluded_helper_exe(Path::new(r"C:\App\chrome_crashpad_handler.exe")));
        assert!(is_excluded_helper_exe(Path::new(r"C:\App\Update.exe")));
        assert!(is_excluded_helper_exe(Path::new(r"C:\App\readme.txt")));
        assert!(!is_excluded_helper_exe(Path::new(r"C:\App\Antigravity.exe")));

        let tmp = std::env::temp_dir().join(format!("sparklex-apps-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let unins = tmp.join("unins000.exe");
        let crash = tmp.join("crashpad_handler.exe");
        let update = tmp.join("Update.exe");
        let helper = tmp.join("MyAppHelper.exe");
        let main_exe = tmp.join("MyApp.exe");

        for p in [&unins, &crash, &update, &helper] {
            fs::write(p, b"MZ-small").unwrap();
        }
        fs::write(&main_exe, vec![b'M'; 128 * 1024]).unwrap();

        let picked = select_main_exe_from_candidates(
            &[unins, crash, update, helper, main_exe.clone()],
            "MyApp Desktop",
        )
        .unwrap();
        assert_eq!(picked, main_exe);

        assert_eq!(
            parse_squirrel_process_start(r#"--processStart "Discord.exe" --foo"#).as_deref(),
            Some("Discord.exe")
        );
        assert_eq!(
            parse_squirrel_process_start("--processStart=Slack.exe").as_deref(),
            Some("Slack.exe")
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_appx_manifest_and_caches_icon_safely() {
        let sample_xml = r#"<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10">
  <Identity Name="Test.NanaZip" Publisher="CN=Test" Version="1.0.0.0" />
  <Properties>
    <DisplayName>NanaZip</DisplayName>
    <PublisherDisplayName>MouriNaruto</PublisherDisplayName>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>
  <Applications>
    <Application Id="Console" Executable="NanaZip.Console.exe">
      <uap:VisualElements AppListEntry="none" DisplayName="NanaZip" Square44x44Logo="Assets\Logo.png" />
    </Application>
    <Application Id="Main" Executable="NanaZip.Modern.exe">
      <uap:VisualElements DisplayName="NanaZip" Square44x44Logo="Assets\Square44x44Logo.png" />
    </Application>
  </Applications>
</Package>"#;

        let parsed = parse_appx_manifest_info(sample_xml).unwrap();
        assert!(!parsed.is_framework);
        assert_eq!(parsed.display_name.as_deref(), Some("NanaZip"));
        assert_eq!(parsed.publisher_display_name.as_deref(), Some("MouriNaruto"));
        assert_eq!(parsed.applications.len(), 2);
        assert!(parsed.applications[0].app_list_entry_none);
        assert!(!parsed.applications[1].app_list_entry_none);
        assert_eq!(parsed.applications[1].executable, "NanaZip.Modern.exe");

        // Test icon PNG caching under <base>/cache/icons/<sha256>.png
        let tmp = std::env::temp_dir().join(format!("sparklex-icon-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let asset = tmp.join("Square44x44Logo.png");
        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, 2, 2);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut w = enc.write_header().unwrap();
            w.write_image_data(&[255u8; 16]).unwrap();
        }
        fs::write(&asset, &png_bytes).unwrap();

        let fake_exe = tmp.join("NanaZip.Modern.exe");
        fs::write(&fake_exe, b"MZ").unwrap();

        let data_url = extract_and_cache_icon_data_url(
            &tmp,
            &fake_exe.to_string_lossy(),
            Some(&asset),
        )
        .unwrap();
        assert!(data_url.starts_with("data:image/png;base64,"));

        let key = compute_icon_cache_key(&format!(
            "asset::{}::{}",
            fake_exe.to_string_lossy(),
            asset.to_string_lossy()
        ));
        let cached_file = safe_icon_cache_path(&tmp, &key).unwrap();
        assert!(cached_file.is_file());
        assert_eq!(fs::read(&cached_file).unwrap(), png_bytes);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn resolves_real_windows_shortcut_natively_without_powershell() {
        let pd = std::env::var("ProgramData").unwrap_or_default();
        let start_menu = PathBuf::from(pd).join(r"Microsoft\Windows\Start Menu\Programs");
        let mut lnks = Vec::new();
        collect_lnk_files(&start_menu, 0, &mut lnks);
        if let Some(sample_lnk) = lnks.into_iter().find(|p| {
            win_native::resolve_lnk_native(p)
                .map(|(t, _)| Path::new(&t).is_file())
                .unwrap_or(false)
        }) {
            let resolved = resolve_shortcut_target(&sample_lnk.to_string_lossy()).unwrap();
            assert!(Path::new(&resolved).is_file());
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn scans_real_installed_apps_filters_helpers_and_caches_png_icons() {
        let tmp = std::env::temp_dir().join(format!("sparklex-scan-{}", Uuid::new_v4().simple()));
        crate::storage::ensure_dirs(&tmp).unwrap();

        let apps = scan_installed_apps_in_dir(&tmp);
        assert!(!apps.is_empty(), "expected installed apps on Windows");

        // Every returned app must pass helper exe exclusion filter
        for app in &apps {
            assert!(
                !is_excluded_helper_exe(Path::new(&app.exe_path)),
                "unexpected helper exe in scan result: {} ({})",
                app.name,
                app.exe_path
            );
        }

        // Verify PNG icons were extracted and cached into <tmp>/cache/icons
        let with_icons = apps
            .iter()
            .filter(|a| {
                a.icon_data_url
                    .as_deref()
                    .map(|u| u.starts_with("data:image/png;base64,"))
                    .unwrap_or(false)
            })
            .count();
        assert!(with_icons > 0, "expected at least one app with PNG icon");

        let cached_pngs = fs::read_dir(crate::storage::icon_cache_dir(&tmp))
            .unwrap()
            .flatten()
            .filter(|e| {
                e.path()
                    .extension()
                    .and_then(|x| x.to_str())
                    .map(|x| x.eq_ignore_ascii_case("png"))
                    .unwrap_or(false)
            })
            .count();
        assert!(cached_pngs > 0, "expected cached PNG files on disk");

        // Verify scan_running_processes executes cleanly in single pass
        let procs = scan_running_processes();
        assert!(!procs.is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn stops_at_generic_dirs_and_finds_ancestor_main_exe_for_helpers() {
        assert!(is_generic_stop_directory(Path::new(r"C:\Program Files")));
        assert!(is_generic_stop_directory(Path::new(r"C:\Users\me\AppData\Local\Programs")));
        assert!(is_generic_stop_directory(Path::new(r"C:\Windows\System32")));
        assert!(!is_generic_stop_directory(Path::new(r"C:\Program Files\MyStudio")));

        let tmp = std::env::temp_dir().join(format!("sparklex-anc-{}", Uuid::new_v4().simple()));
        let app_root = tmp.join("MyStudio");
        let helper_dir = app_root.join("resources").join("app").join("bin");
        fs::create_dir_all(&helper_dir).unwrap();
        let main_exe = app_root.join("MyStudio.exe");
        let helper_exe = helper_dir.join("helper.exe");
        fs::write(&main_exe, vec![b'M'; 128 * 1024]).unwrap();
        fs::write(&helper_exe, b"MZ").unwrap();

        let found = find_ancestor_main_exe(&helper_exe).expect("ancestor main exe");
        assert_eq!(found, main_exe);

        // An installed app without a real Tier 1/3 icon must not short-circuit Tier 2 prefix matching
        let uniconed = InstalledAppInfo {
            id: "stub".to_string(),
            name: "MyStudio".to_string(),
            exe_path: main_exe.to_string_lossy().to_string(),
            source: "Registry".to_string(),
            publisher: None,
            icon_data_url: None,
        };
        assert!(find_installed_app_icon_by_prefix(&helper_exe, &[uniconed]).is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}
