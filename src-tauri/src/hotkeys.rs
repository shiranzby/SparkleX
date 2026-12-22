use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use crate::models::HotkeyConfig;

pub const HOTKEY_ID_TOGGLE_WINDOW: i32 = 1;
pub const HOTKEY_ID_CYCLE_SYSPROXY: i32 = 2;
pub const HOTKEY_ID_TOGGLE_TUN: i32 = 3;
pub const HOTKEY_ID_CYCLE_PROXY_MODE: i32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyAction {
    ToggleWindow,
    CycleSysproxy,
    ToggleTun,
    CycleProxyMode,
}

impl HotkeyAction {
    pub fn id(self) -> i32 {
        match self {
            Self::ToggleWindow => HOTKEY_ID_TOGGLE_WINDOW,
            Self::CycleSysproxy => HOTKEY_ID_CYCLE_SYSPROXY,
            Self::ToggleTun => HOTKEY_ID_TOGGLE_TUN,
            Self::CycleProxyMode => HOTKEY_ID_CYCLE_PROXY_MODE,
        }
    }

    pub fn from_id(id: i32) -> Option<Self> {
        match id {
            HOTKEY_ID_TOGGLE_WINDOW => Some(Self::ToggleWindow),
            HOTKEY_ID_CYCLE_SYSPROXY => Some(Self::CycleSysproxy),
            HOTKEY_ID_TOGGLE_TUN => Some(Self::ToggleTun),
            HOTKEY_ID_CYCLE_PROXY_MODE => Some(Self::CycleProxyMode),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHotkey {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub win: bool,
    pub vk: u32,
    pub normalized: String,
}

fn parse_key_token(token: &str) -> Option<(u32, String)> {
    let upper = token.trim().to_ascii_uppercase();
    if upper.len() == 1 {
        let b = upper.as_bytes()[0];
        if b.is_ascii_uppercase() || b.is_ascii_digit() {
            return Some((b as u32, upper));
        }
    }
    if let Some(rest) = upper.strip_prefix('F') {
        if let Ok(n) = rest.parse::<u32>() {
            if (1..=12).contains(&n) {
                return Some((0x70 + (n - 1), format!("F{}", n)));
            }
        }
    }
    match upper.as_str() {
        "SPACE" => Some((0x20, "Space".to_string())),
        "INSERT" | "INS" => Some((0x2D, "Insert".to_string())),
        "DELETE" | "DEL" => Some((0x2E, "Delete".to_string())),
        "HOME" => Some((0x24, "Home".to_string())),
        "END" => Some((0x23, "End".to_string())),
        "PAGEUP" | "PGUP" => Some((0x21, "PageUp".to_string())),
        "PAGEDOWN" | "PGDN" => Some((0x22, "PageDown".to_string())),
        _ => None,
    }
}

pub fn parse_hotkey_combo(raw: &str) -> Result<Option<ParsedHotkey>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 64 || trimmed.chars().any(|c| c.is_control()) {
        return Err("快捷键格式非法".to_string());
    }

    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut win = false;
    let mut main_key: Option<(u32, String)> = None;

    for part in trimmed.split('+').map(str::trim).filter(|s| !s.is_empty()) {
        match part.to_ascii_uppercase().as_str() {
            "CTRL" | "CONTROL" => ctrl = true,
            "ALT" => alt = true,
            "SHIFT" => shift = true,
            "WIN" | "META" | "SUPER" => win = true,
            _ => {
                if main_key.is_some() {
                    return Err(format!("快捷键只能包含一个主键: {}", trimmed));
                }
                let parsed = parse_key_token(part)
                    .ok_or_else(|| format!("不支持的快捷键按键: {}", part))?;
                main_key = Some(parsed);
            }
        }
    }

    let (vk, key_label) =
        main_key.ok_or_else(|| format!("快捷键缺少主键: {}", trimmed))?;
    if !ctrl && !alt && !shift && !win {
        return Err(format!(
            "全局快捷键必须至少包含一个修饰键 (Ctrl/Alt/Shift/Win): {}",
            trimmed
        ));
    }
    let is_fkey = (0x70..=0x7B).contains(&vk);
    if !ctrl && !alt && !win && shift && !is_fkey {
        return Err(format!(
            "请勿仅使用 Shift + 字符作为全局快捷键（请搭配 Ctrl / Alt / Win）: {}",
            trimmed
        ));
    }
    if ctrl && !alt && !shift && !win {
        if matches!(key_label.as_str(), "C" | "V" | "X" | "Z" | "A" | "S" | "W" | "Q") {
            return Err(format!(
                "快捷键 Ctrl+{} 为系统常用编辑键，请改用组合键（如 Ctrl+Alt+{}）",
                key_label, key_label
            ));
        }
    }

    let mut parts = Vec::new();
    if ctrl {
        parts.push("Ctrl");
    }
    if alt {
        parts.push("Alt");
    }
    if shift {
        parts.push("Shift");
    }
    if win {
        parts.push("Win");
    }
    parts.push(&key_label);

    Ok(Some(ParsedHotkey {
        ctrl,
        alt,
        shift,
        win,
        vk,
        normalized: parts.join("+"),
    }))
}

pub fn normalize_hotkey_config(cfg: &mut HotkeyConfig) {
    let norm = |s: &mut String| {
        if let Ok(Some(parsed)) = parse_hotkey_combo(s) {
            *s = parsed.normalized;
        } else {
            *s = s.trim().to_string();
        }
    };
    norm(&mut cfg.toggle_window);
    norm(&mut cfg.cycle_sysproxy);
    norm(&mut cfg.toggle_tun);
    norm(&mut cfg.cycle_proxy_mode);
}

pub fn validate_hotkey_config(cfg: &HotkeyConfig) -> Result<(), String> {
    let entries = [
        ("显隐主窗口", cfg.toggle_window.as_str()),
        ("切换系统代理模式", cfg.cycle_sysproxy.as_str()),
        ("切换 TUN 开关", cfg.toggle_tun.as_str()),
        ("切换代理模式", cfg.cycle_proxy_mode.as_str()),
    ];
    let mut seen = HashSet::new();
    for (label, raw) in entries {
        if let Some(parsed) = parse_hotkey_combo(raw)? {
            if !seen.insert(parsed.normalized.clone()) {
                return Err(format!(
                    "快捷键冲突：「{}」的 {} 已被其他动作占用",
                    label, parsed.normalized
                ));
            }
        }
    }
    Ok(())
}

struct HotkeyThreadState {
    thread_id: u32,
    stop_flag: Arc<AtomicBool>,
    join: JoinHandle<()>,
    fingerprint: String,
    all_registered: bool,
}

pub struct HotkeyManager {
    reconcile_lock: Mutex<()>,
    inner: Mutex<Option<HotkeyThreadState>>,
}

impl Default for HotkeyManager {
    fn default() -> Self {
        Self {
            reconcile_lock: Mutex::new(()),
            inner: Mutex::new(None),
        }
    }
}

impl Drop for HotkeyManager {
    fn drop(&mut self) {
        self.stop();
    }
}

impl HotkeyManager {
    fn stop_unlocked(&self) {
        let taken = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.take()
        };
        if let Some(st) = taken {
            st.stop_flag.store(true, Ordering::Release);
            #[cfg(target_os = "windows")]
            unsafe {
                use windows::Win32::Foundation::{LPARAM, WPARAM};
                use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_QUIT};
                let _ = PostThreadMessageW(st.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
            }
            let _ = st.join.join();
        }
    }

    pub fn stop(&self) {
        let _reconcile = self.reconcile_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.stop_unlocked();
    }

    pub fn reconcile_if_live_app_dir(
        &self,
        base: &Path,
        cfg: &HotkeyConfig,
        app: &tauri::AppHandle,
    ) {
        let _reconcile = self.reconcile_lock.lock().unwrap_or_else(|e| e.into_inner());
        if crate::storage::is_isolated_data_dir(base) || !crate::storage::is_live_app_dir(base) {
            self.stop_unlocked();
            return;
        }
        let bindings: Vec<(HotkeyAction, ParsedHotkey)> = [
            (HotkeyAction::ToggleWindow, cfg.toggle_window.as_str()),
            (HotkeyAction::CycleSysproxy, cfg.cycle_sysproxy.as_str()),
            (HotkeyAction::ToggleTun, cfg.toggle_tun.as_str()),
            (HotkeyAction::CycleProxyMode, cfg.cycle_proxy_mode.as_str()),
        ]
        .into_iter()
        .filter_map(|(action, raw)| parse_hotkey_combo(raw).ok().flatten().map(|p| (action, p)))
        .collect();

        let fingerprint = bindings
            .iter()
            .map(|(a, p)| format!("{}={}", a.id(), p.normalized))
            .collect::<Vec<_>>()
            .join(";");

        {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref st) = *guard {
                if st.fingerprint == fingerprint && st.all_registered {
                    return;
                }
            }
        }

        self.stop_unlocked();
        if bindings.is_empty() {
            return;
        }

        #[cfg(target_os = "windows")]
        {
            let app_handle = app.clone();
            let base_dir = base.to_path_buf();
            let stop_flag = Arc::new(AtomicBool::new(false));
            let stop_for_thread = Arc::clone(&stop_flag);
            let (ready_tx, ready_rx) = std::sync::mpsc::channel::<(u32, bool)>();
            let join = std::thread::Builder::new()
                .name("prismline-hotkeys".to_string())
                .spawn(move || unsafe {
                    use tauri::{Emitter, Manager};
                    use windows::Win32::System::Threading::GetCurrentThreadId;
                    use windows::Win32::UI::Input::KeyboardAndMouse::{
                        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_ALT, MOD_CONTROL,
                        MOD_NOREPEAT, MOD_SHIFT, MOD_WIN,
                    };
                    use windows::Win32::UI::WindowsAndMessaging::{
                        GetMessageW, PeekMessageW, MSG, PM_NOREMOVE, WM_HOTKEY,
                    };

                    // Ensure the thread message queue exists before publishing thread_id.
                    let mut init_msg = MSG::default();
                    let _ = PeekMessageW(&mut init_msg, None, 0, 0, PM_NOREMOVE);
                    let tid = GetCurrentThreadId();
                    if stop_for_thread.load(Ordering::Acquire) {
                        let _ = ready_tx.send((tid, false));
                        return;
                    }

                    let mut registered_ids = Vec::new();
                    let mut failed_labels = Vec::new();
                    for (action, hk) in &bindings {
                        if stop_for_thread.load(Ordering::Acquire) {
                            break;
                        }
                        let mut mods = HOT_KEY_MODIFIERS(MOD_NOREPEAT.0);
                        if hk.ctrl {
                            mods |= MOD_CONTROL;
                        }
                        if hk.alt {
                            mods |= MOD_ALT;
                        }
                        if hk.shift {
                            mods |= MOD_SHIFT;
                        }
                        if hk.win {
                            mods |= MOD_WIN;
                        }
                        if RegisterHotKey(None, action.id(), mods, hk.vk).is_ok() {
                            registered_ids.push(action.id());
                        } else {
                            failed_labels.push(hk.normalized.clone());
                            crate::startup::append_startup_log(
                                &base_dir,
                                &format!("hotkey register failed: {}", hk.normalized),
                            );
                        }
                    }
                    let all_ok = failed_labels.is_empty();
                    if !all_ok && !stop_for_thread.load(Ordering::Acquire) {
                        let _ = app_handle.emit(
                            "prismline://tray-error",
                            format!("全局快捷键注册失败（可能被其他程序占用）：{}", failed_labels.join(", ")),
                        );
                    }
                    let _ = ready_tx.send((tid, all_ok));
                    if stop_for_thread.load(Ordering::Acquire) {
                        for id in registered_ids {
                            let _ = UnregisterHotKey(None, id);
                        }
                        return;
                    }

                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                        if stop_for_thread.load(Ordering::Acquire) {
                            break;
                        }
                        if msg.message == WM_HOTKEY {
                            if let Some(action) = HotkeyAction::from_id(msg.wParam.0 as i32) {
                                let handle = app_handle.clone();
                                let base_cl = base_dir.clone();
                                match action {
                                    HotkeyAction::ToggleWindow => {
                                        let h_main = handle.clone();
                                        let _ = handle.run_on_main_thread(move || {
                                            if let Some(w) = h_main.get_webview_window("main") {
                                                let vis = w.is_visible().unwrap_or(false);
                                                let min = w.is_minimized().unwrap_or(false);
                                                if vis && !min {
                                                    let _ = w.hide();
                                                } else {
                                                    crate::tray::show_main_window(&h_main);
                                                }
                                            }
                                        });
                                    }
                                    HotkeyAction::CycleSysproxy => {
                                        tauri::async_runtime::spawn(async move {
                                            let st = handle.state::<crate::commands::AppState>();
                                            if let Err(err) = crate::commands::mutate_settings_in_dir(
                                                &base_cl,
                                                &st,
                                                |s| {
                                                    let next = match s.effective_system_proxy_mode() {
                                                        "off" => "manual",
                                                        "manual" => "pac",
                                                        _ => "off",
                                                    };
                                                    s.system_proxy_mode = next.to_string();
                                                    s.system_proxy_enabled = next != "off";
                                                },
                                            )
                                            .await
                                            {
                                                crate::startup::append_startup_log(&base_cl, &format!("hotkey sysproxy failed: {}", err));
                                                let _ = handle.emit("prismline://tray-error", err);
                                            }
                                            crate::tray::refresh_tray(&handle);
                                            let _ = handle.emit("prismline://state-changed", "hotkey-sysproxy");
                                        });
                                    }
                                    HotkeyAction::ToggleTun => {
                                        tauri::async_runtime::spawn(async move {
                                            let st = handle.state::<crate::commands::AppState>();
                                            if let Err(err) = crate::commands::mutate_settings_in_dir(
                                                &base_cl,
                                                &st,
                                                |s| {
                                                    s.tun_enabled = !s.tun_enabled;
                                                },
                                            )
                                            .await
                                            {
                                                crate::startup::append_startup_log(&base_cl, &format!("hotkey tun failed: {}", err));
                                                let _ = handle.emit("prismline://tray-error", err);
                                            }
                                            crate::tray::refresh_tray(&handle);
                                            let _ = handle.emit("prismline://state-changed", "hotkey-tun");
                                        });
                                    }
                                    HotkeyAction::CycleProxyMode => {
                                        tauri::async_runtime::spawn(async move {
                                            let st = handle.state::<crate::commands::AppState>();
                                            if let Err(err) = crate::commands::mutate_settings_in_dir(
                                                &base_cl,
                                                &st,
                                                |s| {
                                                    s.proxy_mode = match s.proxy_mode.trim().to_ascii_lowercase().as_str() {
                                                        "rule" => "global",
                                                        "global" => "direct",
                                                        _ => "rule",
                                                    }
                                                    .to_string();
                                                },
                                            )
                                            .await
                                            {
                                                crate::startup::append_startup_log(&base_cl, &format!("hotkey mode failed: {}", err));
                                                let _ = handle.emit("prismline://tray-error", err);
                                            }
                                            crate::tray::refresh_tray(&handle);
                                            let _ = handle.emit("prismline://state-changed", "hotkey-mode");
                                        });
                                    }
                                }
                            }
                        }
                    }

                    for id in registered_ids {
                        let _ = UnregisterHotKey(None, id);
                    }
                });

            if let Ok(handle) = join {
                match ready_rx.recv_timeout(std::time::Duration::from_secs(2)) {
                    Ok((thread_id, all_registered)) => {
                        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        *guard = Some(HotkeyThreadState {
                            thread_id,
                            stop_flag,
                            join: handle,
                            fingerprint,
                            all_registered,
                        });
                    }
                    Err(_) => {
                        stop_flag.store(true, Ordering::Release);
                    }
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, fingerprint);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hotkey_parser_normalizes_and_rejects_bare_or_duplicate_keys() {
        assert_eq!(parse_hotkey_combo("").unwrap(), None);
        let parsed = parse_hotkey_combo("alt+ctrl+shift+k").unwrap().unwrap();
        assert_eq!(parsed.normalized, "Ctrl+Alt+Shift+K");
        assert_eq!(parsed.vk, b'K' as u32);
        assert!(parsed.ctrl && parsed.alt && parsed.shift && !parsed.win);

        let fkey = parse_hotkey_combo("Ctrl+F10").unwrap().unwrap();
        assert_eq!(fkey.normalized, "Ctrl+F10");
        assert_eq!(fkey.vk, 0x79);

        assert!(parse_hotkey_combo("K").is_err());
        assert!(parse_hotkey_combo("Shift+K").is_err());
        assert!(parse_hotkey_combo("Ctrl+C").is_err());
        assert!(parse_hotkey_combo("Ctrl+Shift").is_err());
        assert!(parse_hotkey_combo("Ctrl+A+B").is_err());
        assert!(parse_hotkey_combo("Ctrl+UnknownKey").is_err());

        let dup = HotkeyConfig {
            toggle_window: "Ctrl+Alt+S".to_string(),
            toggle_tun: "alt+ctrl+s".to_string(),
            ..Default::default()
        };
        assert!(validate_hotkey_config(&dup).is_err());

        let ok = HotkeyConfig {
            toggle_window: "Ctrl+Alt+S".to_string(),
            toggle_tun: "Ctrl+Alt+T".to_string(),
            ..Default::default()
        };
        assert!(validate_hotkey_config(&ok).is_ok());
    }
}
