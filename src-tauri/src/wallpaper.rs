use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine as _;

use crate::storage::atomic_write_bytes;

pub const MAX_WALLPAPER_BYTES: usize = 16 * 1024 * 1024;

pub fn wallpapers_dir(base: &Path) -> PathBuf {
    base.join("wallpapers")
}

/// Validates image magic bytes and returns `(ext, mime_type)`.
pub fn detect_image_format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(("png", "image/png"));
    }
    if bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF] {
        return Some(("jpg", "image/jpeg"));
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("webp", "image/webp"));
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some(("gif", "image/gif"));
    }
    if bytes.len() >= 2 && &bytes[..2] == b"BM" {
        return Some(("bmp", "image/bmp"));
    }
    None
}

fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let f = File::open(path).map_err(|e| format!("读取壁纸文件失败: {}", e))?;
    let mut buf = Vec::new();
    f.take(max_bytes as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取壁纸文件失败: {}", e))?;
    if buf.len() > max_bytes {
        return Err(format!(
            "壁纸文件过大（上限 {} MB）",
            max_bytes / (1024 * 1024)
        ));
    }
    Ok(buf)
}

pub fn import_custom_wallpaper_in_dir(base: &Path, source_path: &Path) -> Result<String, String> {
    if crate::service_ipc::has_reparse_point_in_ancestry(source_path) {
        return Err("安全限制：拒绝导入包含符号链接或重解析点的壁纸文件".to_string());
    }
    if !source_path.is_file() {
        return Err("所选壁纸文件不存在".to_string());
    }
    let meta = fs::metadata(source_path).map_err(|e| format!("读取壁纸文件信息失败: {}", e))?;
    if meta.len() == 0 {
        return Err("壁纸文件为空".to_string());
    }
    if meta.len() > MAX_WALLPAPER_BYTES as u64 {
        return Err(format!(
            "壁纸文件过大（上限 {} MB）",
            MAX_WALLPAPER_BYTES / (1024 * 1024)
        ));
    }
    let bytes = read_bounded_bytes(source_path, MAX_WALLPAPER_BYTES)?;
    let (ext, _mime) = detect_image_format(&bytes)
        .ok_or_else(|| "仅支持 PNG / JPEG / WebP / GIF / BMP 图片文件".to_string())?;

    let dir = wallpapers_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("创建壁纸目录失败: {}", e))?;
    let file_name = format!("custom.{}", ext);
    let dest = dir.join(&file_name);
    atomic_write_bytes(&dest, &bytes)?;
    // Clean older custom wallpaper copies after the new write succeeds.
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && p.file_name().and_then(|n| n.to_str()) != Some(file_name.as_str()) {
                let _ = fs::remove_file(p);
            }
        }
    }
    Ok(file_name)
}

pub fn clear_custom_wallpaper_in_dir(base: &Path) {
    let dir = wallpapers_dir(base);
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                let _ = fs::remove_file(p);
            }
        }
    }
}

pub fn read_custom_wallpaper_data_url_in_dir(
    base: &Path,
    file_name: &str,
) -> Result<Option<String>, String> {
    let clean = file_name.trim();
    if !matches!(
        clean,
        "custom.png" | "custom.jpg" | "custom.webp" | "custom.gif" | "custom.bmp"
    ) {
        return Ok(None);
    }
    let path = wallpapers_dir(base).join(clean);
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = read_bounded_bytes(&path, MAX_WALLPAPER_BYTES)?;
    let Some((_ext, mime)) = detect_image_format(&bytes) else {
        return Ok(None);
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(Some(format!("data:{};base64,{}", mime, b64)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn validates_magic_bytes_and_roundtrips_wallpaper() {
        let dir = std::env::temp_dir().join(format!("sparklex-wp-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bad = dir.join("bad.png");
        fs::write(&bad, b"<html>not an image</html>").unwrap();
        assert!(import_custom_wallpaper_in_dir(&dir, &bad).is_err());

        let png = dir.join("ok.png");
        let mut payload = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        payload.extend_from_slice(&[0, 0, 0, 13]);
        fs::write(&png, &payload).unwrap();
        let saved = import_custom_wallpaper_in_dir(&dir, &png).unwrap();
        assert_eq!(saved, "custom.png");
        let data_url = read_custom_wallpaper_data_url_in_dir(&dir, &saved)
            .unwrap()
            .unwrap();
        assert!(data_url.starts_with("data:image/png;base64,"));
        assert!(read_custom_wallpaper_data_url_in_dir(&dir, "../secret").unwrap().is_none());
        assert!(read_custom_wallpaper_data_url_in_dir(&dir, "C:secret.png").unwrap().is_none());
        clear_custom_wallpaper_in_dir(&dir);
        assert!(read_custom_wallpaper_data_url_in_dir(&dir, &saved).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
