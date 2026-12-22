use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::service_ipc::has_reparse_point_in_ancestry;
use crate::storage::{is_isolated_data_dir, is_live_app_dir, is_portable_mode};

pub const SUPPORTED_SCHEMES: [&str; 3] = ["prismline", "clash", "mihomo"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlSchemeStatus {
    pub prismline_registered: bool,
    pub clash_registered: bool,
    pub mihomo_registered: bool,
    pub registered_exe: Option<String>,
    pub current_exe: String,
    pub portable_mode: bool,
    pub data_dir: String,
    pub can_manage: bool,
}

pub fn validate_handler_exe_path(exe: &Path) -> Result<String, String> {
    if !exe.is_absolute() {
        return Err("程序路径必须为绝对路径".to_string());
    }
    let raw = exe.to_string_lossy();
    let clean = raw.strip_prefix(r"\\?\").unwrap_or(&raw).trim();
    if clean.is_empty()
        || clean.contains('"')
        || clean.contains('\r')
        || clean.contains('\n')
        || clean.contains('\0')
    {
        return Err("程序路径包含非法字符".to_string());
    }
    if !clean.to_ascii_lowercase().ends_with(".exe") {
        return Err("协议处理器必须指向 .exe 可执行文件".to_string());
    }
    let clean_path = Path::new(clean);
    if has_reparse_point_in_ancestry(clean_path) {
        return Err("拒绝将包含符号链接或重解析点的路径写入 URL Scheme 注册表".to_string());
    }
    if !clean_path.is_file() {
        return Err("未找到可执行文件".to_string());
    }
    Ok(clean.to_string())
}

pub fn format_scheme_open_command(exe_path: &str) -> String {
    format!("\"{}\" \"%1\"", exe_path)
}

#[cfg(target_os = "windows")]
fn read_scheme_command(scheme: &str) -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey(format!(r"Software\Classes\{}\shell\open\command", scheme))
        .ok()?;
    key.get_value::<String, _>("").ok()
}

#[cfg(not(target_os = "windows"))]
fn read_scheme_command(_scheme: &str) -> Option<String> {
    None
}

fn extract_command_executable(cmd: &str) -> Option<String> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let token = if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        &rest[..end]
    } else {
        trimmed.split_whitespace().next()?
    };
    let clean = token.strip_prefix(r"\\?\").unwrap_or(token).trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.replace('/', "\\").to_ascii_lowercase())
    }
}

fn command_belongs_to_prismline(cmd: &str, current_exe: &str) -> bool {
    let Some(exe) = extract_command_executable(cmd) else {
        return false;
    };
    let cur_norm = current_exe
        .strip_prefix(r"\\?\")
        .unwrap_or(current_exe)
        .trim()
        .replace('/', "\\")
        .to_ascii_lowercase();
    if !cur_norm.is_empty() && exe == cur_norm {
        return true;
    }
    exe.rsplit('\\').next() == Some("prismline.exe")
}

pub fn get_url_scheme_status(base: &Path) -> UrlSchemeStatus {
    let current_exe = std::env::current_exe()
        .ok()
        .map(|p| {
            let s = p.to_string_lossy();
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        })
        .unwrap_or_default();
    let prismline_cmd = read_scheme_command("prismline");
    let clash_cmd = read_scheme_command("clash");
    let mihomo_cmd = read_scheme_command("mihomo");
    let prismline_registered = prismline_cmd
        .as_deref()
        .is_some_and(|c| command_belongs_to_prismline(c, &current_exe));
    let clash_registered = clash_cmd
        .as_deref()
        .is_some_and(|c| command_belongs_to_prismline(c, &current_exe));
    let mihomo_registered = mihomo_cmd
        .as_deref()
        .is_some_and(|c| command_belongs_to_prismline(c, &current_exe));
    let registered_exe = if prismline_registered {
        prismline_cmd.and_then(|c| extract_command_executable(&c))
    } else if clash_registered {
        clash_cmd.and_then(|c| extract_command_executable(&c))
    } else if mihomo_registered {
        mihomo_cmd.and_then(|c| extract_command_executable(&c))
    } else {
        None
    };
    let can_manage = cfg!(target_os = "windows")
        && !is_isolated_data_dir(base)
        && is_live_app_dir(base);

    UrlSchemeStatus {
        prismline_registered,
        clash_registered,
        mihomo_registered,
        registered_exe,
        current_exe,
        portable_mode: is_portable_mode(),
        data_dir: base.to_string_lossy().to_string(),
        can_manage,
    }
}

pub fn set_url_scheme_enabled(base: &Path, enabled: bool) -> Result<UrlSchemeStatus, String> {
    if is_isolated_data_dir(base) || !is_live_app_dir(base) {
        return Err("隔离测试环境禁止修改 HKCU URL Scheme 注册表".to_string());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        return Err("仅 Windows 支持 HKCU URL Scheme 注册".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let exe_path: PathBuf =
            std::env::current_exe().map_err(|e| format!("获取当前程序路径失败: {}", e))?;
        let clean_exe = validate_handler_exe_path(&exe_path)?;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        if enabled {
            let open_cmd = format_scheme_open_command(&clean_exe);
            for scheme in SUPPORTED_SCHEMES {
                let base_key_path = format!(r"Software\Classes\{}", scheme);
                let (scheme_key, _) = hkcu
                    .create_subkey(&base_key_path)
                    .map_err(|e| format!("写入 {} 协议键失败: {}", scheme, e))?;
                scheme_key
                    .set_value("", &"URL:Prismline Proxy Protocol")
                    .map_err(|e| format!("写入 {} 描述失败: {}", scheme, e))?;
                scheme_key
                    .set_value("URL Protocol", &"")
                    .map_err(|e| format!("写入 {} URL Protocol 标记失败: {}", scheme, e))?;
                let (cmd_key, _) = hkcu
                    .create_subkey(format!(r"{}\shell\open\command", base_key_path))
                    .map_err(|e| format!("写入 {} 启动命令失败: {}", scheme, e))?;
                cmd_key
                    .set_value("", &open_cmd)
                    .map_err(|e| format!("写入 {} 命令值失败: {}", scheme, e))?;
            }
        } else {
            for scheme in SUPPORTED_SCHEMES {
                let Some(existing) = read_scheme_command(scheme) else {
                    continue;
                };
                if !command_belongs_to_prismline(&existing, &clean_exe) {
                    continue;
                }
                let base_key_path = format!(r"Software\Classes\{}", scheme);
                let _ = hkcu.delete_subkey_all(&base_key_path);
            }
        }
        Ok(get_url_scheme_status(base))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn validates_exe_formats_command_and_refuses_isolated_dir() {
        assert!(validate_handler_exe_path(Path::new("relative\\Prismline.exe")).is_err());
        assert!(validate_handler_exe_path(Path::new(r#"C:\bad"path\Prismline.exe"#)).is_err());
        assert!(validate_handler_exe_path(Path::new(r"C:\bad\Prismline.bat")).is_err());

        let tmp = std::env::temp_dir().join(format!("prismline-urlscheme-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();
        let fake_exe = tmp.join("Prismline.exe");
        fs::write(&fake_exe, b"MZ").unwrap();
        let clean = validate_handler_exe_path(&fake_exe).unwrap();
        assert_eq!(
            format_scheme_open_command(&clean),
            format!("\"{}\" \"%1\"", clean)
        );
        assert!(command_belongs_to_prismline(&format_scheme_open_command(&clean), &clean));
        assert!(!command_belongs_to_prismline(r#""C:\Other\app.exe" "%1""#, &clean));
        assert!(!command_belongs_to_prismline(r#""C:\Other\my-prismline.exe" "%1""#, &clean));
        assert!(!command_belongs_to_prismline(r#""C:\Other\Prismline.exe.bak" "%1""#, &clean));
        assert!(!command_belongs_to_prismline(r#""C:\Other\viewer.exe" "C:\Prismline.exe""#, &clean));
        assert!(!command_belongs_to_prismline(r#""C:\Legacy\SparkleX.exe" "%1""#, &clean));

        // Isolation guard must always refuse registry writes for temp dirs
        assert!(set_url_scheme_enabled(&tmp, true).is_err());
        assert!(set_url_scheme_enabled(&tmp, false).is_err());
        let st = get_url_scheme_status(&tmp);
        assert!(!st.can_manage);

        let _ = fs::remove_dir_all(&tmp);
    }
}
