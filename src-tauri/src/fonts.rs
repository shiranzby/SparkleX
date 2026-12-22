use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use std::fs;
use std::path::Path;
use uuid::Uuid;

use crate::models::{CustomFontMeta, FontInventory, SystemFontInfo};
use crate::storage::{atomic_write_bytes, load_custom_fonts, save_custom_fonts, validate_safe_id};

const MAX_FONT_BYTES: u64 = 32 * 1024 * 1024;

pub fn infer_font_weight_from_stem(stem: &str) -> u16 {
    let lower = stem.to_ascii_lowercase();
    if lower.contains("extralight") || lower.contains("ultralight") {
        200
    } else if lower.contains("thin") || lower.contains("hairline") {
        100
    } else if lower.contains("light") || stem.contains("细") {
        300
    } else if lower.contains("semibold") || lower.contains("demibold") || stem.contains("半粗") {
        600
    } else if lower.contains("medium") || stem.contains("中") {
        500
    } else if lower.contains("extrabold") || lower.contains("heavy") || lower.contains("black") {
        800
    } else if lower.contains("bold") || stem.contains("粗") {
        700
    } else {
        400
    }
}

fn sanitize_family_slug(stem: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "Font".to_string()
    } else {
        trimmed.chars().take(36).collect()
    }
}

fn build_isolated_family_name(
    stem: &str,
    weight: u16,
    family_hint: Option<&str>,
    existing: &[CustomFontMeta],
    id: &str,
) -> String {
    if let Some(hint) = family_hint.filter(|h| !h.trim().is_empty()) {
        return hint.trim().to_string();
    }
    let slug = sanitize_family_slug(stem);
    let lower_stem = stem.to_ascii_lowercase();
    let base = if lower_stem.contains("pingfang") || stem.contains("苹方") {
        format!("Prismline-PingFang-{}-w{}", slug, weight)
    } else {
        format!("Prismline-Custom-{}-w{}", slug, weight)
    };
    if existing.iter().any(|f| f.family_name == base) {
        format!("{}-{}", base, &id[..6.min(id.len())])
    } else {
        base
    }
}

pub fn detect_font_format(bytes: &[u8], ext: &str) -> Result<&'static str, String> {
    if bytes.len() < 12 {
        return Err("字体文件过小或已损坏".to_string());
    }
    let magic = &bytes[0..4];
    let is_ttf = magic == [0x00, 0x01, 0x00, 0x00] || magic == b"true";
    let is_otf = magic == b"OTTO";
    let is_ttc = magic == b"ttcf";
    let is_woff2 = magic == b"wOF2";
    let is_woff = magic == b"wOFF";

    let ext_lower = ext.trim_start_matches('.').to_ascii_lowercase();
    if ext_lower == "ttc" || is_ttc {
        return Err(
            "WebView2 不支持直接挂载 .ttc 字体集合容器，请先解包为独立 .ttf / .otf / .woff2 单字重文件后导入"
                .to_string(),
        );
    }

    let fmt = match ext_lower.as_str() {
        "ttf" if is_ttf => "truetype",
        "otf" if is_otf || is_ttf => "opentype",
        "woff2" if is_woff2 => "woff2",
        "woff" if is_woff => "woff",
        _ if is_woff2 => "woff2",
        _ if is_otf => "opentype",
        _ if is_ttf => "truetype",
        _ => {
            return Err(
                "不支持的字体格式或文件头校验失败（仅支持单字重 .ttf / .otf / .woff2）".to_string(),
            );
        }
    };
    Ok(fmt)
}

fn font_priority_rank(lower_name: &str, raw_name: &str) -> u8 {
    if lower_name.contains("pingfang") || raw_name.contains("苹方") {
        0
    } else if lower_name.contains("misans") {
        1
    } else if lower_name.contains("harmony") {
        2
    } else if lower_name.contains("noto sans sc") || lower_name.contains("source han") || raw_name.contains("思源黑体") {
        3
    } else if lower_name.contains("yahei") || raw_name.contains("雅黑") {
        4
    } else if lower_name.contains("segoe ui") || lower_name.contains("inter") || lower_name.contains("sarasa") {
        5
    } else {
        6
    }
}

pub fn normalize_windows_font_family(raw_registry_name: &str) -> String {
    let mut base = raw_registry_name.trim().to_string();
    for marker in [
        "(TrueType)",
        "(OpenType)",
        "(All res)",
        "(WOFF2)",
        "(Variable)",
    ] {
        base = base.replace(marker, "");
    }
    // Split multi-face registry names like "Microsoft YaHei UI & Microsoft YaHei" and keep primary
    if let Some((first, _)) = base.split_once('&') {
        base = first.to_string();
    }
    let style_tokens = [
        "extralight",
        "ultralight",
        "extrabold",
        "ultrabold",
        "semibold",
        "demibold",
        "regular",
        "medium",
        "normal",
        "light",
        "heavy",
        "black",
        "bold",
        "italic",
        "oblique",
        "thin",
        "hairline",
        "variable",
        "vf",
    ];
    let cjk_suffixes = [
        "极细体",
        "特粗体",
        "半粗体",
        "常规体",
        "细体",
        "粗体",
        "常规",
        "中等",
        "半粗",
    ];

    let mut cleaned = base.trim().to_string();
    loop {
        let before = cleaned.clone();
        for suffix in cjk_suffixes {
            if let Some(stripped) = cleaned.strip_suffix(suffix) {
                cleaned = stripped.trim_end_matches([' ', '-', '_']).to_string();
                break;
            }
        }
        let lower = cleaned.to_ascii_lowercase();
        for token in style_tokens {
            if lower.ends_with(token) {
                let split_at = cleaned.len() - token.len();
                let prev = cleaned[..split_at].chars().last();
                if matches!(prev, Some(' ') | Some('-') | Some('_')) {
                    cleaned = cleaned[..split_at]
                        .trim_end_matches([' ', '-', '_'])
                        .to_string();
                    break;
                }
            }
        }
        if cleaned == before || cleaned.is_empty() {
            break;
        }
    }

    if cleaned.is_empty() {
        base.trim().to_string()
    } else {
        cleaned
    }
}

pub fn scan_system_fonts() -> Vec<SystemFontInfo> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;

        let mut list = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let subkey = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts";

        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            let rk = RegKey::predef(root);
            if let Ok(fonts_key) = rk.open_subkey(subkey) {
                for (name, val) in fonts_key.enum_values().flatten() {
                    let file = val.to_string();
                    let lower_file = file.to_ascii_lowercase();
                    // Skip bitmap .fon / printer drivers; keep modern scalable outline fonts
                    if !(lower_file.ends_with(".ttf")
                        || lower_file.ends_with(".ttc")
                        || lower_file.ends_with(".otf"))
                    {
                        continue;
                    }
                    let family = normalize_windows_font_family(&name);
                    if family.is_empty() || family.starts_with('@') {
                        continue;
                    }
                    let lower = name.to_ascii_lowercase();
                    let is_pingfang = lower.contains("pingfang") || name.contains("苹方");
                    let dedup_key = family.to_ascii_lowercase();
                    if seen.insert(dedup_key) {
                        list.push(SystemFontInfo {
                            name,
                            family,
                            file,
                            is_pingfang,
                        });
                    }
                }
            }
        }
        list.sort_by(|a, b| {
            let ra = font_priority_rank(&a.name.to_ascii_lowercase(), &a.name);
            let rb = font_priority_rank(&b.name.to_ascii_lowercase(), &b.name);
            ra.cmp(&rb).then_with(|| a.family.cmp(&b.family))
        });
        list
    }
    #[cfg(not(target_os = "windows"))]
    {
        Vec::new()
    }
}

pub fn get_font_inventory(base: &Path) -> FontInventory {
    let system_fonts = scan_system_fonts();
    let pingfang_installed = system_fonts.iter().any(|f| f.is_pingfang);
    let custom_fonts = load_custom_fonts(base);
    FontInventory {
        pingfang_installed,
        system_fonts,
        custom_fonts,
    }
}

pub fn import_custom_font_file(
    base: &Path,
    source_path: &Path,
    family_hint: Option<&str>,
) -> Result<CustomFontMeta, String> {
    use std::io::Read;
    if crate::service_ipc::has_reparse_point_in_ancestry(source_path) {
        return Err("安全限制：拒绝导入包含符号链接或重解析点的字体文件".to_string());
    }
    let meta = fs::symlink_metadata(source_path)
        .map_err(|e| format!("无法读取字体文件 {}: {}", source_path.display(), e))?;
    if !meta.file_type().is_file() {
        return Err("所选字体路径不是常规文件".to_string());
    }
    if meta.len() > MAX_FONT_BYTES {
        return Err(format!("字体文件过大（上限 32MB，当前 {} 字节）", meta.len()));
    }
    let file = fs::File::open(source_path)
        .map_err(|e| format!("打开字体文件失败 {}: {}", source_path.display(), e))?;
    let mut bytes = Vec::new();
    file.take(MAX_FONT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取字体文件失败 {}: {}", source_path.display(), e))?;
    if bytes.len() as u64 > MAX_FONT_BYTES {
        return Err("字体文件过大（上限 32MB）".to_string());
    }
    let ext = source_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    let fmt = detect_font_format(&bytes, ext)?;

    let stem = source_path
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or("CustomPingFang");

    let id = Uuid::new_v4().simple().to_string();
    let safe_ext = if ext.is_empty() {
        "ttf".to_string()
    } else {
        ext.to_ascii_lowercase()
    };
    let safe_ext_ref = validate_safe_id(&safe_ext).unwrap_or("ttf");
    let stored_name = format!("{}.{}", id, safe_ext_ref);
    let dest = base.join("fonts").join(&stored_name);
    atomic_write_bytes(&dest, &bytes)?;

    let weight = infer_font_weight_from_stem(stem);
    let mut list = load_custom_fonts(base);
    let family_name = build_isolated_family_name(stem, weight, family_hint, &list, &id);

    let item = CustomFontMeta {
        id,
        display_name: stem.to_string(),
        family_name,
        file_name: stored_name,
        format: fmt.to_string(),
        weight,
        size_bytes: bytes.len() as u64,
        imported_at: Utc::now().to_rfc3339(),
    };

    list.push(item.clone());
    save_custom_fonts(base, &list)?;
    Ok(item)
}

pub fn read_custom_font_data_url(base: &Path, font_id: &str) -> Result<String, String> {
    let clean_id = validate_safe_id(font_id)?;
    let list = load_custom_fonts(base);
    let meta = list
        .into_iter()
        .find(|f| f.id == clean_id)
        .ok_or_else(|| format!("未找到自定义字体 {}", clean_id))?;
    let path = base.join("fonts").join(&meta.file_name);
    let bytes = fs::read(&path).map_err(|e| format!("读取已导入字体失败: {}", e))?;
    let mime = match meta.format.as_str() {
        "woff2" => "font/woff2",
        "opentype" => "font/otf",
        "woff" => "font/woff",
        _ => "font/ttf",
    };
    Ok(format!("data:{};base64,{}", mime, BASE64.encode(&bytes)))
}

pub fn delete_custom_font_entry(base: &Path, font_id: &str) -> Result<(), String> {
    let clean_id = validate_safe_id(font_id)?;
    let mut list = load_custom_fonts(base);
    if let Some(pos) = list.iter().position(|f| f.id == clean_id) {
        let removed = list.remove(pos);
        let path = base.join("fonts").join(&removed.file_name);
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        save_custom_fonts(base, &list)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_magic_headers_rejects_html_and_warns_on_ttc() {
        let fake_html = b"<!DOCTYPE html>404 Not Found".to_vec();
        assert!(detect_font_format(&fake_html, "ttf").is_err());

        let ttc = b"ttcf\x00\x01\x00\x00\x00\x00\x00\x02".to_vec();
        let ttc_err = detect_font_format(&ttc, "ttc").unwrap_err();
        assert!(ttc_err.contains(".ttc"));

        let woff2 = b"wOF2\x00\x01\x00\x00\x00\x00\x00\x00\x00".to_vec();
        assert_eq!(detect_font_format(&woff2, "woff2").unwrap(), "woff2");

        let ttf = b"\x00\x01\x00\x00\x00\x0c\x00\x80\x00\x03\x00\x40".to_vec();
        assert_eq!(detect_font_format(&ttf, "ttf").unwrap(), "truetype");

        let otf = b"OTTO\x00\x0c\x00\x80\x00\x03\x00\x40".to_vec();
        assert_eq!(detect_font_format(&otf, "otf").unwrap(), "opentype");
    }

    #[test]
    fn multi_weight_pingfang_fonts_are_isolated_and_font_id_traversal_is_blocked() {
        let tmp = std::env::temp_dir().join(format!("sparklex-font-test-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let valid_ttf = vec![0x00, 0x01, 0x00, 0x00, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

        let reg_src = tmp.join("PingFangSC-Regular.ttf");
        let med_src = tmp.join("PingFangSC-Medium.ttf");
        let reg_dup_src = tmp.join("dup").join("PingFangSC-Regular.ttf");
        fs::create_dir_all(reg_dup_src.parent().unwrap()).unwrap();
        fs::write(&reg_src, &valid_ttf).unwrap();
        fs::write(&med_src, &valid_ttf).unwrap();
        fs::write(&reg_dup_src, &valid_ttf).unwrap();

        let f_reg = import_custom_font_file(&tmp, &reg_src, None).unwrap();
        let f_med = import_custom_font_file(&tmp, &med_src, None).unwrap();
        let f_dup = import_custom_font_file(&tmp, &reg_dup_src, None).unwrap();

        assert_eq!(f_reg.weight, 400);
        assert_eq!(f_med.weight, 500);
        assert_ne!(f_reg.family_name, f_med.family_name);
        assert_ne!(f_reg.family_name, f_dup.family_name);
        assert_eq!(f_reg.format, "truetype");

        let data_url = read_custom_font_data_url(&tmp, &f_reg.id).unwrap();
        assert!(data_url.starts_with("data:font/ttf;base64,"));

        // Path traversal font IDs must be rejected
        assert!(read_custom_font_data_url(&tmp, "../settings").is_err());
        assert!(delete_custom_font_entry(&tmp, "..\\settings").is_err());

        delete_custom_font_entry(&tmp, &f_reg.id).unwrap();
        assert!(read_custom_font_data_url(&tmp, &f_reg.id).is_err());
        assert!(read_custom_font_data_url(&tmp, &f_med.id).is_ok());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn normalizes_windows_registry_font_names_for_directwrite() {
        assert_eq!(
            normalize_windows_font_family("Noto Sans SC Regular (TrueType)"),
            "Noto Sans SC"
        );
        assert_eq!(
            normalize_windows_font_family("Microsoft YaHei UI & Microsoft YaHei (TrueType)"),
            "Microsoft YaHei UI"
        );
        assert_eq!(
            normalize_windows_font_family("PingFang SC Semibold (OpenType)"),
            "PingFang SC"
        );
        assert_eq!(
            normalize_windows_font_family("MiSans VF (TrueType)"),
            "MiSans"
        );
    }
}
