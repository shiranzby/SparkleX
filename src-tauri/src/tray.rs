use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Wry,
};

use crate::commands::{
    activate_profile_in_dir, mutate_settings_in_dir, select_proxy_in_dir, start_core_in_dir,
    stop_core_in_dir, AppState,
};
use crate::mihomo::fetch_proxies;
use crate::startup::append_startup_log;
use crate::storage::{
    app_data_dir, load_app_rules, load_chains, load_group_selections, load_profile_store,
    load_settings, safe_profile_yaml_path,
};
use crate::sysproxy;
use crate::yaml_engine::{
    build_offline_proxies_snapshot, extract_group_order_from_yaml, is_info_only_proxy_group_view,
};

static TRAY_REFRESH_SEQ: AtomicU64 = AtomicU64::new(0);
static TRAY_SNAP_LOCK: Mutex<()> = Mutex::new(());

enum TrayActionTarget {
    Profile(String),
    Node { group: String, node: String },
}

pub struct TrayMenuState {
    tray_id: String,
    applied_seq: AtomicU64,
    action_targets: Mutex<HashMap<String, TrayActionTarget>>,
}

const MAIN_TRAY_ID: &str = "prismline-main-tray";
const MAX_TRAY_PROFILES: usize = 12;
const MAX_TRAY_NODES: usize = 16;

struct TraySnapshot {
    status_label: String,
    toggle_label: String,
    tooltip: String,
    sysproxy_mode: String,
    tun_checked: bool,
    floating_widget_checked: bool,
    mode: String,
    profiles: Vec<(String, String, bool)>,
    primary_group: Option<(String, String, Vec<String>)>,
}

struct LiveSnapContext {
    snap: crate::models::ProxiesSnapshot,
    active_id: Option<String>,
    controller_port: u16,
    controller_secret: String,
}

fn escape_menu_mnemonic(label: &str) -> String {
    label.replace('&', "&&")
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_always_on_top(true);
        let _ = w.set_always_on_top(false);
        let _ = w.set_focus();
    }
}

fn notify_tray_error(app: &AppHandle, action: &str, err: &str, focus_window: bool) {
    let base = app_data_dir();
    append_startup_log(&base, &format!("tray action '{}' failed: {}", action, err));
    let _ = app.emit("prismline://tray-error", err.to_string());
    if focus_window {
        show_main_window(app);
    }
}

#[cfg(target_os = "windows")]
fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    use std::ffi::c_void;
    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: isize) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(u_format: u32, h_mem: isize) -> isize;
        fn CloseClipboard() -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> isize;
        fn GlobalLock(h_mem: isize) -> *mut c_void;
        fn GlobalUnlock(h_mem: isize) -> i32;
        fn GlobalFree(h_mem: isize) -> isize;
    }

    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes_len = wide
        .len()
        .checked_mul(2)
        .ok_or_else(|| "剪贴板文本过长".to_string())?;
    unsafe {
        if OpenClipboard(0) == 0 {
            return Err("无法打开系统剪贴板".to_string());
        }
        let res = (|| -> Result<(), String> {
            if EmptyClipboard() == 0 {
                return Err("清空剪贴板失败".to_string());
            }
            let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes_len);
            if hmem == 0 {
                return Err("分配剪贴板内存失败".to_string());
            }
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                let _ = GlobalFree(hmem);
                return Err("锁定剪贴板内存失败".to_string());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, ptr as *mut u8, bytes_len);
            let _ = GlobalUnlock(hmem);
            if SetClipboardData(CF_UNICODETEXT, hmem) == 0 {
                let _ = GlobalFree(hmem);
                return Err("写入剪贴板失败".to_string());
            }
            Ok(())
        })();
        let _ = CloseClipboard();
        res
    }
}

#[cfg(not(target_os = "windows"))]
fn copy_text_to_clipboard(_text: &str) -> Result<(), String> {
    Err("仅支持 Windows 剪贴板写入".to_string())
}

fn select_primary_group_from_snapshot(
    snap: &crate::models::ProxiesSnapshot,
    mode: &str,
    preferred_order: &[String],
    dashboard_quick_group: &str,
    hidden_groups: &[String],
    saved: &HashMap<String, String>,
) -> Option<(String, String, Vec<String>)> {
    let pick_dedup_with_now = |all: &[String], now: &str| -> Vec<String> {
        let mut seen = HashSet::new();
        let mut uniq: Vec<String> = Vec::new();
        for n in all {
            if seen.insert(n.clone()) {
                uniq.push(n.clone());
            }
        }
        let mut out: Vec<String> = uniq.iter().take(MAX_TRAY_NODES).cloned().collect();
        if !now.is_empty() && !out.iter().any(|x| x == now) && uniq.iter().any(|x| x == now) {
            if out.len() == MAX_TRAY_NODES {
                out.pop();
            }
            out.push(now.to_string());
        }
        out
    };

    if mode == "global" {
        let g = snap.nodes.get("GLOBAL")?;
        let now = saved
            .get("GLOBAL")
            .filter(|c| g.all.iter().any(|x| x == *c))
            .cloned()
            .or_else(|| g.now.clone())
            .unwrap_or_else(|| "DIRECT".to_string());
        return Some(("GLOBAL".to_string(), now.clone(), pick_dedup_with_now(&g.all, &now)));
    }

    let hidden_set: HashSet<&str> = hidden_groups.iter().map(|s| s.trim()).collect();
    let selectors: Vec<&crate::models::ProxyGroupView> = snap
        .groups
        .iter()
        .filter(|g| {
            !g.hidden
                && g.group_type.eq_ignore_ascii_case("Selector")
                && !hidden_set.contains(g.name.trim())
                && !is_info_only_proxy_group_view(g, &snap.nodes)
        })
        .collect();
    let quick_trimmed = dashboard_quick_group.trim();
    let chosen = (!quick_trimmed.is_empty())
        .then(|| selectors.iter().copied().find(|g| g.name == quick_trimmed))
        .flatten()
        .or_else(|| {
            preferred_order
                .iter()
                .find_map(|name| selectors.iter().copied().find(|g| g.name == *name))
        })
        .or_else(|| selectors.first().copied())?;
    let now = saved
        .get(&chosen.name)
        .filter(|c| chosen.all.iter().any(|x| x == *c))
        .cloned()
        .unwrap_or_else(|| chosen.now.clone());
    Some((chosen.name.clone(), now.clone(), pick_dedup_with_now(&chosen.all, &now)))
}

fn collect_tray_snapshot_sync(
    app: &AppHandle,
    live_ctx: Option<LiveSnapContext>,
) -> TraySnapshot {
    let base = app_data_dir();
    let settings = load_settings(&base);
    let running = app
        .try_state::<AppState>()
        .map(|s| s.mihomo.status(&base, &settings).running)
        .unwrap_or(false);
    let mode = settings.proxy_mode.trim().to_ascii_lowercase();
    let store = load_profile_store(&base);
    let mut profiles: Vec<(String, String, bool)> = store
        .profiles
        .iter()
        .take(MAX_TRAY_PROFILES)
        .map(|p| {
            let active = store.active_id.as_deref() == Some(p.id.as_str());
            (p.id.clone(), p.name.clone(), active)
        })
        .collect();
    if let Some(active_id) = store.active_id.as_deref() {
        if !profiles.iter().any(|(id, _, _)| id == active_id) {
            if let Some(p) = store.profiles.iter().find(|p| p.id == active_id) {
                if profiles.len() == MAX_TRAY_PROFILES {
                    profiles.pop();
                }
                profiles.push((p.id.clone(), p.name.clone(), true));
            }
        }
    }

    let valid_live = live_ctx.filter(|ctx| {
        running
            && store.active_id == ctx.active_id
            && settings.controller_port == ctx.controller_port
            && settings.controller_secret == ctx.controller_secret
    });

    let primary_group = if mode == "direct" {
        None
    } else if let Some(ref ctx) = valid_live {
        // Never overlay stale group_selections.json onto a live Mihomo snapshot.
        let empty = HashMap::new();
        select_primary_group_from_snapshot(
            &ctx.snap,
            &mode,
            &settings.advanced.proxy_group_order,
            &settings.advanced.dashboard_quick_group,
            &settings.advanced.hidden_proxy_groups,
            &empty,
        )
    } else {
        let saved = load_group_selections(&base);
        store
            .active_id
            .as_deref()
            .and_then(|aid| safe_profile_yaml_path(&base, aid).ok())
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|raw| {
                let chains = load_chains(&base);
                let rules = load_app_rules(&base);
                build_offline_proxies_snapshot(&raw, &settings, &chains, &rules).ok()
            })
            .and_then(|snap| {
                select_primary_group_from_snapshot(
                    &snap,
                    &mode,
                    &settings.advanced.proxy_group_order,
                    &settings.advanced.dashboard_quick_group,
                    &settings.advanced.hidden_proxy_groups,
                    &saved,
                )
            })
    };

    TraySnapshot {
        status_label: if running {
            format!("内核运行中 · Mixed :{}", settings.mixed_port)
        } else {
            "内核已停止 · 待命".to_string()
        },
        toggle_label: if running {
            "停止 Mihomo 内核".to_string()
        } else {
            "启动 Mihomo 内核".to_string()
        },
        tooltip: if running {
            format!("Prismline · 运行中 (:{})", settings.mixed_port)
        } else {
            "Prismline · 已停止".to_string()
        },
        sysproxy_mode: settings.effective_system_proxy_mode().to_string(),
        tun_checked: settings.tun_enabled,
        floating_widget_checked: settings.floating_widget_enabled,
        mode,
        profiles,
        primary_group,
    }
}

fn build_tray_menu<M: tauri::Manager<Wry>>(
    manager: &M,
    snap: &TraySnapshot,
    gen_seq: u64,
) -> tauri::Result<(Menu<Wry>, HashMap<String, TrayActionTarget>)> {
    let mut targets = HashMap::new();
    let status_item = MenuItem::with_id(manager, "status", &snap.status_label, false, None::<&str>)?;
    let toggle_core_item =
        MenuItem::with_id(manager, "toggle_core", &snap.toggle_label, true, None::<&str>)?;
    let sysproxy_submenu = {
        let label = match snap.sysproxy_mode.as_str() {
            "pac" => "系统代理：PAC 自动",
            "manual" => "系统代理：手动代理",
            _ => "系统代理：关闭",
        };
        let sub = Submenu::with_id(manager, "submenu_sysproxy", label, true)?;
        let sp_off = CheckMenuItem::with_id(
            manager,
            "sysproxy_off",
            "关闭系统代理",
            true,
            snap.sysproxy_mode == "off",
            None::<&str>,
        )?;
        let sp_manual = CheckMenuItem::with_id(
            manager,
            "sysproxy_manual",
            "手动系统代理",
            true,
            snap.sysproxy_mode == "manual",
            None::<&str>,
        )?;
        let sp_pac = CheckMenuItem::with_id(
            manager,
            "sysproxy_pac",
            "PAC 自动代理",
            true,
            snap.sysproxy_mode == "pac",
            None::<&str>,
        )?;
        sub.append(&sp_off)?;
        sub.append(&sp_manual)?;
        sub.append(&sp_pac)?;
        sub
    };
    let tun_item = CheckMenuItem::with_id(
        manager,
        "toggle_tun",
        "TUN 虚拟网卡",
        true,
        snap.tun_checked,
        None::<&str>,
    )?;
    let mode_rule_item = CheckMenuItem::with_id(
        manager,
        "mode_rule",
        "规则模式 (Rule)",
        true,
        snap.mode == "rule",
        None::<&str>,
    )?;
    let mode_global_item = CheckMenuItem::with_id(
        manager,
        "mode_global",
        "全局模式 (Global)",
        true,
        snap.mode == "global",
        None::<&str>,
    )?;
    let mode_direct_item = CheckMenuItem::with_id(
        manager,
        "mode_direct",
        "直连模式 (Direct)",
        true,
        snap.mode == "direct",
        None::<&str>,
    )?;

    let profile_submenu = {
        let sub = Submenu::with_id(manager, "submenu_profiles", "切换订阅配置", true)?;
        if snap.profiles.is_empty() {
            let empty =
                MenuItem::with_id(manager, "profiles_empty", "暂无订阅配置", false, None::<&str>)?;
            sub.append(&empty)?;
        } else {
            for (idx, (id, name, active)) in snap.profiles.iter().enumerate() {
                let item_id = format!("tray_g{}_p_{}", gen_seq, idx);
                targets.insert(item_id.clone(), TrayActionTarget::Profile(id.clone()));
                let item = CheckMenuItem::with_id(
                    manager,
                    item_id,
                    escape_menu_mnemonic(name),
                    true,
                    *active,
                    None::<&str>,
                )?;
                sub.append(&item)?;
            }
        }
        sub
    };

    let group_submenu = {
        let title = snap
            .primary_group
            .as_ref()
            .map(|(gname, _, _)| format!("主策略组 · {}", escape_menu_mnemonic(gname)))
            .unwrap_or_else(|| {
                if snap.mode == "direct" {
                    "主策略组（直连模式已绕过）".to_string()
                } else {
                    "主策略组节点".to_string()
                }
            });
        let sub = Submenu::with_id(manager, "submenu_nodes", title, true)?;
        match &snap.primary_group {
            Some((gname, now, nodes)) if !nodes.is_empty() => {
                for (idx, node) in nodes.iter().enumerate() {
                    let item_id = format!("tray_g{}_n_{}", gen_seq, idx);
                    targets.insert(
                        item_id.clone(),
                        TrayActionTarget::Node {
                            group: gname.clone(),
                            node: node.clone(),
                        },
                    );
                    let item = CheckMenuItem::with_id(
                        manager,
                        item_id,
                        escape_menu_mnemonic(node),
                        true,
                        node == now,
                        None::<&str>,
                    )?;
                    sub.append(&item)?;
                }
            }
            _ => {
                let empty_label = if snap.mode == "direct" {
                    "直连模式下策略组不生效"
                } else {
                    "暂无可切换节点"
                };
                let empty =
                    MenuItem::with_id(manager, "nodes_empty", empty_label, false, None::<&str>)?;
                sub.append(&empty)?;
            }
        }
        sub
    };

    let copy_env_item =
        MenuItem::with_id(manager, "copy_env", "复制终端代理命令", true, None::<&str>)?;
    let floating_item = CheckMenuItem::with_id(
        manager,
        "toggle_floating_widget",
        "悬浮流量状态窗",
        true,
        snap.floating_widget_checked,
        None::<&str>,
    )?;
    let show_item = MenuItem::with_id(manager, "show", "打开主面板", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(manager, "quit", "退出 Prismline", true, None::<&str>)?;

    let sep1 = PredefinedMenuItem::separator(manager)?;
    let sep2 = PredefinedMenuItem::separator(manager)?;
    let sep3 = PredefinedMenuItem::separator(manager)?;
    let sep4 = PredefinedMenuItem::separator(manager)?;

    let menu = Menu::with_items(
        manager,
        &[
            &status_item,
            &toggle_core_item,
            &sep1,
            &sysproxy_submenu,
            &tun_item,
            &sep2,
            &mode_rule_item,
            &mode_global_item,
            &mode_direct_item,
            &sep3,
            &profile_submenu,
            &group_submenu,
            &sep4,
            &copy_env_item,
            &floating_item,
            &show_item,
            &quit_item,
        ],
    )?;
    Ok((menu, targets))
}

/// Allocates `seq` synchronously before spawning async work, keeps all filesystem/status
/// calls inside `spawn_blocking`, validates any live snapshot before use, and only swaps
/// `action_targets` after `tray.set_menu(Some(menu))` succeeds on the main thread.
pub fn refresh_tray(app: &AppHandle) {
    if app.try_state::<TrayMenuState>().is_none() {
        return;
    }
    let seq = TRAY_REFRESH_SEQ.fetch_add(1, Ordering::AcqRel) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let handle_pre = handle.clone();
        let pre = tauri::async_runtime::spawn_blocking(move || {
            let base = app_data_dir();
            let settings = load_settings(&base);
            let store = load_profile_store(&base);
            let running = handle_pre
                .try_state::<AppState>()
                .map(|s| s.mihomo.status(&base, &settings).running)
                .unwrap_or(false);
            (base, settings, store.active_id, running)
        })
        .await;
        let Ok((base_for_fetch, settings, pre_active_id, pre_running)) = pre else {
            return;
        };
        if seq < TRAY_REFRESH_SEQ.load(Ordering::Acquire) {
            return;
        }

        let live_ctx = if pre_running {
            let client = handle
                .try_state::<AppState>()
                .map(|s| s.mihomo.http_client.clone());
            if let Some(http_client) = client {
                let preferred_order = if !settings.advanced.proxy_group_order.is_empty() {
                    settings.advanced.proxy_group_order.clone()
                } else {
                    let rt_path = crate::storage::runtime_config_path(&base_for_fetch);
                    tokio::task::spawn_blocking(move || {
                        std::fs::read_to_string(rt_path)
                            .ok()
                            .as_deref()
                            .map(extract_group_order_from_yaml)
                            .unwrap_or_default()
                    })
                    .await
                    .unwrap_or_default()
                };
                fetch_proxies(&http_client, &settings, &preferred_order)
                    .await
                    .ok()
                    .map(|snap| LiveSnapContext {
                        snap,
                        active_id: pre_active_id,
                        controller_port: settings.controller_port,
                        controller_secret: settings.controller_secret.clone(),
                    })
            } else {
                None
            }
        } else {
            None
        };
        if seq < TRAY_REFRESH_SEQ.load(Ordering::Acquire) {
            return;
        }

        let handle_for_snap = handle.clone();
        let res = tauri::async_runtime::spawn_blocking(move || {
            let _guard = TRAY_SNAP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            if seq < TRAY_REFRESH_SEQ.load(Ordering::Acquire) {
                return None;
            }
            Some(collect_tray_snapshot_sync(&handle_for_snap, live_ctx))
        })
        .await;
        let Ok(Some(snap)) = res else {
            return;
        };
        let app_for_ui = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let Some(tray_state) = app_for_ui.try_state::<TrayMenuState>() else {
                return;
            };
            let prev_seq = tray_state.applied_seq.load(Ordering::Acquire);
            if seq <= prev_seq {
                return;
            }
            tray_state.applied_seq.store(seq, Ordering::Release);
            if let Some(tray) = app_for_ui.tray_by_id(&tray_state.tray_id) {
                match build_tray_menu(&app_for_ui, &snap, seq) {
                    Ok((menu, targets)) => match tray.set_menu(Some(menu)) {
                        Ok(()) => {
                            if let Ok(mut guard) = tray_state.action_targets.lock() {
                                *guard = targets;
                            }
                        }
                        Err(e) => {
                            append_startup_log(
                                &app_data_dir(),
                                &format!("tray set_menu failed: {}", e),
                            );
                        }
                    },
                    Err(e) => {
                        append_startup_log(
                            &app_data_dir(),
                            &format!("build_tray_menu failed: {}", e),
                        );
                    }
                }
                let _ = tray.set_tooltip(Some(&snap.tooltip));
            }
        });
    });
}

fn spawn_tray_settings_mutation<F>(app: AppHandle, reason: &'static str, mutate: F)
where
    F: FnOnce(&mut crate::models::AppSettings) + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let base = app_data_dir();
        let state = app.state::<AppState>();
        if let Err(err) = mutate_settings_in_dir(&base, &state, mutate).await {
            notify_tray_error(&app, reason, &err, true);
        }
        refresh_tray(&app);
        let _ = app.emit("prismline://state-changed", reason);
    });
}

pub fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let snap = collect_tray_snapshot_sync(app.handle(), None);
    let (menu, targets) = build_tray_menu(app, &snap, 0)?;

    app.manage(TrayMenuState {
        tray_id: MAIN_TRAY_ID.to_string(),
        applied_seq: AtomicU64::new(0),
        action_targets: Mutex::new(targets),
    });

    let tray_icon = app
        .default_window_icon()
        .cloned()
        .unwrap_or_else(|| tauri::include_image!("icons/icon.png"));

    let _tray = TrayIconBuilder::with_id(MAIN_TRAY_ID)
        .icon(tray_icon)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(&snap.tooltip)
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            let resolved_target = app
                .try_state::<TrayMenuState>()
                .and_then(|st| {
                    st.action_targets.lock().ok().and_then(|m| {
                        m.get(id).map(|t| match t {
                            TrayActionTarget::Profile(p) => (true, String::new(), p.clone()),
                            TrayActionTarget::Node { group, node } => {
                                (false, group.clone(), node.clone())
                            }
                        })
                    })
                });
            if let Some((is_profile, group, val)) = resolved_target {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let base = app_data_dir();
                    let state = handle.state::<AppState>();
                    let res = if is_profile {
                        activate_profile_in_dir(&base, &val, &state).await.map(|_| ())
                    } else {
                        select_proxy_in_dir(&base, &group, &val, &state).await
                    };
                    if let Err(err) = res {
                        notify_tray_error(
                            &handle,
                            if is_profile { "switch-profile" } else { "switch-node" },
                            &err,
                            true,
                        );
                    }
                    refresh_tray(&handle);
                    let _ = handle.emit(
                        "prismline://state-changed",
                        if is_profile { "tray-profile" } else { "tray-node" },
                    );
                });
                return;
            }
            match id {
                "show" => show_main_window(app),
                "toggle_core" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let base = app_data_dir();
                        let s = load_settings(&base);
                        let state = handle.state::<AppState>();
                        let running = state.mihomo.status(&base, &s).running;
                        let res = if running {
                            stop_core_in_dir(&base, &state).await
                        } else {
                            start_core_in_dir(&base, &state).await
                        };
                        if let Err(err) = res {
                            notify_tray_error(&handle, "toggle_core", &err, true);
                        }
                        refresh_tray(&handle);
                        let _ = handle.emit("prismline://state-changed", "tray-core");
                    });
                }
                "toggle_sysproxy" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-sysproxy", |s| {
                        let next_on = !s.system_proxy_enabled;
                        s.system_proxy_enabled = next_on;
                        s.system_proxy_mode = if next_on { "manual" } else { "off" }.to_string();
                    });
                }
                "sysproxy_off" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-sysproxy", |s| {
                        s.system_proxy_enabled = false;
                        s.system_proxy_mode = "off".to_string();
                    });
                }
                "sysproxy_manual" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-sysproxy", |s| {
                        s.system_proxy_enabled = true;
                        s.system_proxy_mode = "manual".to_string();
                    });
                }
                "sysproxy_pac" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-sysproxy", |s| {
                        s.system_proxy_enabled = true;
                        s.system_proxy_mode = "pac".to_string();
                    });
                }
                "toggle_tun" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-tun", |s| {
                        s.tun_enabled = !s.tun_enabled;
                    });
                }
                "mode_rule" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-mode", |s| {
                        s.proxy_mode = "rule".to_string();
                    });
                }
                "mode_global" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-mode", |s| {
                        s.proxy_mode = "global".to_string();
                    });
                }
                "mode_direct" => {
                    spawn_tray_settings_mutation(app.clone(), "tray-mode", |s| {
                        s.proxy_mode = "direct".to_string();
                    });
                }
                "copy_env" => {
                    let base = app_data_dir();
                    let s = load_settings(&base);
                    let cmd = format!(
                        "$env:HTTP_PROXY=\"http://127.0.0.1:{0}\"; $env:HTTPS_PROXY=\"http://127.0.0.1:{0}\"",
                        s.mixed_port
                    );
                    if let Err(err) = copy_text_to_clipboard(&cmd) {
                        notify_tray_error(app, "copy_env", &err, false);
                    }
                }
                "toggle_floating_widget" => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let base = app_data_dir();
                        let state = handle.state::<AppState>();
                        match mutate_settings_in_dir(&base, &state, |s| {
                            s.floating_widget_enabled = !s.floating_widget_enabled;
                        })
                        .await
                        {
                            Ok(saved) => {
                                let h2 = handle.clone();
                                let base_cl = base.clone();
                                let _ = handle.run_on_main_thread(move || {
                                    crate::reconcile_floating_widget_window(&h2, &saved, &base_cl);
                                });
                            }
                            Err(err) => {
                                notify_tray_error(&handle, "tray-floating-widget", &err, false);
                            }
                        }
                        refresh_tray(&handle);
                        let _ = handle.emit("prismline://state-changed", "tray-floating-widget");
                    });
                }
                "quit" => {
                    let base = app_data_dir();
                    let s = load_settings(&base);
                    app.state::<AppState>().hotkeys.stop();
                    let _ = sysproxy::reconcile_system_proxy_if_live_app_dir(&base, &s, false);
                    if let Some(fw) = app.get_webview_window(crate::FLOATING_WIDGET_LABEL) {
                        let _ = fw.destroy();
                    }
                    app.state::<AppState>().pac_server.stop();
                    let _ = app.state::<AppState>().traffic_stats.flush_if_dirty();
                    app.state::<AppState>().overlay_mesh.stop();
                    app.state::<AppState>().multipath_mux.stop();
                    app.state::<AppState>().rate_limiter.stop_all();
                    app.state::<AppState>().probe_worker.stop();
                    let _ = app.state::<AppState>().mihomo.stop();
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProxiesSnapshot, ProxyGroupView};

    #[test]
    fn tray_primary_group_keeps_selected_node_past_limit_and_escapes_mnemonic() {
        assert_eq!(escape_menu_mnemonic("A & B"), "A && B");
        let mut nodes_list: Vec<String> = (0..22).map(|i| format!("Node-{i}")).collect();
        nodes_list.push("Node-0".to_string()); // duplicate
        let mut saved = HashMap::new();
        saved.insert("PROXY".to_string(), "Node-20".to_string());
        let snap = ProxiesSnapshot {
            groups: vec![ProxyGroupView {
                name: "PROXY".to_string(),
                group_type: "Selector".to_string(),
                now: "Node-0".to_string(),
                all: nodes_list,
                icon: None,
                hidden: false,
            }],
            nodes: HashMap::new(),
            core_running: false,
        };
        let (gname, now, picked) =
            select_primary_group_from_snapshot(&snap, "rule", &[], "", &[], &saved).unwrap();
        assert_eq!(gname, "PROXY");
        assert_eq!(now, "Node-20");
        assert_eq!(picked.len(), MAX_TRAY_NODES);
        assert!(picked.iter().any(|n| n == "Node-20"));

        // Live snapshots pass an empty saved map so live Mihomo `now` wins untouched
        let (_, live_now, _) =
            select_primary_group_from_snapshot(&snap, "rule", &[], "", &[], &HashMap::new()).unwrap();
        assert_eq!(live_now, "Node-0");
    }
}
