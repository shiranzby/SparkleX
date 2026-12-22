pub mod apps;
pub mod backup_webdav;
pub mod commands;
pub mod config_guard;
pub mod egress_probe;
pub mod fonts;
pub mod hotkeys;
pub mod mihomo;
pub mod models;
pub mod multipath_mux;
pub mod net_monitor;
pub mod net_probes;
pub mod node_monitor;
pub mod overlay_mesh;
pub mod overrides;
pub mod pac_server;
pub mod probe_worker;
pub mod proxy_pool;
pub mod rate_limiter;
pub mod service_client;
pub mod service_ipc;
pub mod socks5_udp;
pub mod startup;
pub mod storage;
pub mod sysproxy;
pub mod toolbox;
pub mod traffic_stats;
pub mod tray;
pub mod url_scheme;
pub mod wallpaper;
pub mod windivert;
pub mod yaml_engine;

use commands::AppState;
use std::path::Path;
use tauri::{AppHandle, Emitter, Manager, WebviewWindowBuilder};

fn create_main_window(
    app: &AppHandle,
    base_dir: &Path,
    primary_wv2_dir: &Path,
    allow_recovery_fallback: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let win_cfg = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("missing main window config in tauri.conf.json")?;

    let _ = std::fs::create_dir_all(primary_wv2_dir);

    let start_minimized = storage::load_settings(base_dir).start_minimized;
    match WebviewWindowBuilder::from_config(app, &win_cfg)?
        .visible(!start_minimized)
        .data_directory(primary_wv2_dir.to_path_buf())
        .build()
    {
        Ok(_) => {
            if let Ok(mut guard) = app.state::<AppState>().active_wv2_dir.lock() {
                *guard = Some(primary_wv2_dir.to_path_buf());
            }
            startup::append_startup_log(base_dir, "main window created successfully");
            Ok(())
        }
        Err(first_err) => {
            startup::append_startup_log(
                base_dir,
                &format!(
                    "primary WebView2 creation failed ({}): {}",
                    primary_wv2_dir.display(),
                    first_err
                ),
            );
            if let Some(partial) = app.get_webview_window("main") {
                let _ = partial.destroy();
            }
            if !allow_recovery_fallback {
                return Err(Box::new(first_err));
            }
            let recovery_dir = startup::recovery_webview2_data_dir(base_dir, std::process::id());
            let _ = std::fs::create_dir_all(&recovery_dir);
            startup::append_startup_log(
                base_dir,
                &format!(
                    "retrying main window creation with recovery dir={}",
                    recovery_dir.display()
                ),
            );
            WebviewWindowBuilder::from_config(app, &win_cfg)?
                .visible(!start_minimized)
                .data_directory(recovery_dir.clone())
                .build()?;
            if let Ok(mut guard) = app.state::<AppState>().active_wv2_dir.lock() {
                *guard = Some(recovery_dir);
            }
            startup::append_startup_log(
                base_dir,
                "main window created successfully (recovery dir)",
            );
            Ok(())
        }
    }
}

pub const FLOATING_WIDGET_LABEL: &str = "floating-widget";

pub fn clamp_floating_widget_coord(v: i32) -> i32 {
    v.clamp(-16000, 16000)
}

fn is_point_on_any_monitor(app: &AppHandle, x: i32, y: i32) -> bool {
    let Ok(monitors) = app.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        let right = pos.x.saturating_add(size.width as i32);
        let bottom = pos.y.saturating_add(size.height as i32);
        x >= pos.x && x < right.saturating_sub(40) && y >= pos.y && y < bottom.saturating_sub(24)
    })
}

pub fn reconcile_floating_widget_window(
    app: &AppHandle,
    settings: &models::AppSettings,
    base_dir: &Path,
) {
    if !settings.floating_widget_enabled {
        if let Some(w) = app.get_webview_window(FLOATING_WIDGET_LABEL) {
            let _ = w.destroy();
        }
        return;
    }
    if let Some(w) = app.get_webview_window(FLOATING_WIDGET_LABEL) {
        let _ = w.show();
        return;
    }
    let wv2_dir = app
        .state::<AppState>()
        .active_wv2_dir
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_else(|| {
            let elevated = startup::is_process_elevated();
            let env_wv2 = std::env::var("WEBVIEW2_USER_DATA_FOLDER").ok();
            startup::resolve_webview2_data_dir(base_dir, elevated, env_wv2.as_deref())
        });
    let _ = std::fs::create_dir_all(&wv2_dir);
    let builder = WebviewWindowBuilder::new(
        app,
        FLOATING_WIDGET_LABEL,
        tauri::WebviewUrl::App("index.html?window=floating-widget".into()),
    )
    .title("Prismline 悬浮窗")
    .inner_size(220.0, 64.0)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(true)
    .data_directory(wv2_dir);
    match builder.build() {
        Ok(win) => {
            let saved_pos = match (settings.floating_widget_x, settings.floating_widget_y) {
                (Some(x), Some(y)) if x > -30000 && y > -30000 => {
                    let cx = clamp_floating_widget_coord(x);
                    let cy = clamp_floating_widget_coord(y);
                    if is_point_on_any_monitor(app, cx, cy) {
                        Some((cx, cy))
                    } else {
                        None
                    }
                }
                _ => None,
            };
            if let Some((px, py)) = saved_pos {
                let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
                    px, py,
                )));
            }
        }
        Err(err) => {
            startup::append_startup_log(
                base_dir,
                &format!("floating widget creation failed: {}", err),
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let base_dir = storage::app_data_dir();
    startup::install_panic_hook(base_dir.clone());
    if startup::is_process_low_integrity() {
        let exe_path = std::env::current_exe().ok();
        let low_base = startup::low_integrity_log_base();
        let log_file = low_base.as_deref().map(startup::startup_log_path);
        if let Some(ref lb) = low_base {
            startup::append_startup_log(
                lb,
                &format!(
                    "BLOCKED low-integrity launch pid={} exe={}",
                    std::process::id(),
                    exe_path
                        .as_deref()
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|| "<unknown>".to_string())
                ),
            );
        }
        let msg =
            startup::format_low_integrity_message(exe_path.as_deref(), log_file.as_deref());
        startup::show_fatal_error_dialog("Prismline 受限权限拦截", &msg);
        std::process::exit(1);
    }
    let is_isolated_data_dir = storage::is_isolated_data_dir(&base_dir);
    if !is_isolated_data_dir && !storage::is_portable_mode() {
        match storage::migrate_legacy_data_dir_if_needed(&base_dir) {
            Ok(true) => startup::append_startup_log(
                &base_dir,
                "migrated configuration non-destructively from legacy SparkleX data dir",
            ),
            Ok(false) => {}
            Err(e) => startup::append_startup_log(
                &base_dir,
                &format!("legacy SparkleX data dir migration skipped/failed: {}", e),
            ),
        }
    }
    let _isolated_instance_lock = if is_isolated_data_dir {
        match storage::acquire_instance_lock(&base_dir) {
            Ok(Some(file)) => Some(file),
            Ok(None) => {
                startup::append_startup_log(
                    &base_dir,
                    &format!(
                        "exiting pid={}: another instance already holds isolated data dir lock",
                        std::process::id()
                    ),
                );
                return;
            }
            Err(e) => {
                startup::append_startup_log(&base_dir, &format!("instance lock error: {}", e));
                return;
            }
        }
    } else {
        None
    };

    let elevated = startup::is_process_elevated();
    let env_wv2 = std::env::var("WEBVIEW2_USER_DATA_FOLDER").ok();
    let primary_wv2_dir =
        startup::resolve_webview2_data_dir(&base_dir, elevated, env_wv2.as_deref());
    let allow_recovery_fallback = env_wv2.as_deref().map(str::trim).unwrap_or("").is_empty();
    startup::append_startup_log(
        &base_dir,
        &format!(
            "starting pid={} elevated={} wv2_dir={}",
            std::process::id(),
            elevated,
            primary_wv2_dir.display()
        ),
    );

    let app_state = AppState::default();
    if let Some(link) = std::env::args()
        .skip(1)
        .find_map(|arg| commands::unwrap_subscription_deep_link(&arg))
    {
        if let Ok(mut guard) = app_state.pending_deep_link.lock() {
            *guard = Some(link);
        }
    }
    let mihomo_for_exit = app_state.mihomo.clone();
    let probe_for_exit = app_state.probe_worker.clone();
    let rate_for_exit = app_state.rate_limiter.clone();
    let traffic_for_exit = app_state.traffic_stats.clone();
    let mux_for_exit = app_state.multipath_mux.clone();
    let overlay_for_exit = app_state.overlay_mesh.clone();
    let pac_for_exit = app_state.pac_server.clone();
    let hotkeys_for_exit = app_state.hotkeys.clone();
    let base_for_setup = base_dir.clone();
    let base_for_exit = base_dir.clone();
    let primary_wv2_for_setup = primary_wv2_dir.clone();
    let is_primary_instance = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let is_primary_for_setup = is_primary_instance.clone();
    let is_primary_for_exit = is_primary_instance.clone();

    let mut builder = tauri::Builder::default();
    if !is_isolated_data_dir {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            tray::show_main_window(app);
            if let Some(link) = args
                .iter()
                .skip(1)
                .find_map(|arg| commands::unwrap_subscription_deep_link(arg))
            {
                if let Some(st) = app.try_state::<AppState>() {
                    if let Ok(mut guard) = st.pending_deep_link.lock() {
                        *guard = Some(link.clone());
                    }
                }
                let _ = app.emit("prismline://deep-link-import", link);
            }
        }));
    }
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .setup(move |app| {
            is_primary_for_setup.store(true, std::sync::atomic::Ordering::Release);
            startup::cleanup_stale_recovery_dirs(&base_for_setup, std::process::id());
            // Clean up only orphan Prismline-managed <base>/bin/mihomo.exe and stale system proxy leases from a prior crash.
            startup::reap_orphan_managed_mihomo_in_dir(&base_for_setup);
            let _ = sysproxy::reconcile_system_proxy_if_live_app_dir(
                &base_for_setup,
                &storage::load_settings(&base_for_setup),
                false,
            );

            tray::setup_tray(app)?;

            create_main_window(
                app.handle(),
                &base_for_setup,
                &primary_wv2_for_setup,
                allow_recovery_fallback,
            )?;

            {
                let init_s = storage::load_settings(&base_for_setup);
                app.state::<AppState>().hotkeys.reconcile_if_live_app_dir(
                    &base_for_setup,
                    &init_s.hotkeys,
                    app.handle(),
                );
                reconcile_floating_widget_window(app.handle(), &init_s, &base_for_setup);
            }

            // Lightweight background subscription auto-update scheduler (every 10 minutes after 30s warm-up)
            let app_handle_for_sub = app.handle().clone();
            let base_for_sub = base_for_setup.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                loop {
                    let store = storage::load_profile_store(&base_for_sub);
                    let now = chrono::Utc::now();
                    let mut updated_any = false;
                    for p in store.profiles {
                        if !p.auto_update || p.url.is_none() {
                            continue;
                        }
                        let interval_hours = p.update_interval_hours.unwrap_or(24).clamp(1, 8760);
                        let interval_secs = interval_hours.saturating_mul(3600) as i64;
                        let due = chrono::DateTime::parse_from_rfc3339(&p.updated_at)
                            .map(|dt| (now - dt.with_timezone(&chrono::Utc)).num_seconds() >= interval_secs)
                            .unwrap_or(false);
                        if due {
                            let state = app_handle_for_sub.state::<AppState>();
                            if commands::update_profile_by_id_in_dir(
                                &base_for_sub,
                                p.id,
                                None,
                                &state,
                            )
                            .await
                            .is_ok()
                            {
                                updated_any = true;
                            }
                        }
                    }
                    if updated_any {
                        tray::refresh_tray(&app_handle_for_sub);
                        let _ = app_handle_for_sub.emit("prismline://state-changed", "profile-auto-updated");
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(600)).await;
                }
            });

            // Lightweight 2-second PC physical NIC traffic counter sampler (non-blocking flush)
            let traffic_for_nic = app.state::<AppState>().traffic_stats.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let sampled_at = std::time::Instant::now();
                    let samples = tokio::task::spawn_blocking(net_monitor::collect_physical_nic_counters)
                        .await
                        .unwrap_or_default();
                    let now_ms = chrono::Utc::now().timestamp_millis();
                    if traffic_for_nic.ingest_nic_samples_no_flush_at(&samples, now_ms, sampled_at)
                    {
                        traffic_for_nic.spawn_flush_if_needed();
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                }
            });

            // Lightweight 3-second background proxy /connections traffic, rule-hit, and crash monitor
            let app_handle_for_conn = app.handle().clone();
            let base_for_conn = base_for_setup.clone();
            tauri::async_runtime::spawn(async move {
                let mut was_running = false;
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    let state = app_handle_for_conn.state::<AppState>();
                    // Scope tx_lock strictly to status check & crash cleanup; drop before polling /connections
                    // so record_rule_hits_from_connections_in_dir can lock tx_lock without self-deadlocking.
                    let (settings, running) = {
                        let Ok(_tx) = state.tx_lock.try_lock() else {
                            continue;
                        };
                        let settings = storage::load_settings(&base_for_conn);
                        let running = state.mihomo.status(&base_for_conn, &settings).running;
                        if was_running && !running {
                            state.traffic_stats.reset_cursors();
                            state.overlay_mesh.stop();
                            state.multipath_mux.stop();
                            state.rate_limiter.stop_all();
                            let _ = sysproxy::reconcile_system_proxy_if_live_app_dir(
                                &base_for_conn,
                                &settings,
                                false,
                            );
                            state.pac_server.stop();
                            tray::refresh_tray(&app_handle_for_conn);
                            let _ = app_handle_for_conn
                                .emit("prismline://state-changed", "core-stopped");
                        } else if !was_running && running {
                            tray::refresh_tray(&app_handle_for_conn);
                            let _ = app_handle_for_conn
                                .emit("prismline://state-changed", "core-started");
                        }
                        was_running = running;
                        (settings, running)
                    };
                    if running {
                        if let Ok(_guard) = state.conn_poll_lock.try_lock() {
                            let _ = commands::poll_and_reconcile_core_connections_unlocked(
                                &base_for_conn,
                                &settings,
                                &state,
                            )
                            .await;
                        }
                    }
                }
            });

            // The managed core is always started with the desktop app. This is
            // independent from the user's System Proxy and TUN switches, which
            // remain opt-in and are reconciled separately after the core starts.
            let mut initial_settings = storage::load_settings(&base_for_setup);
            if !initial_settings.auto_start_core {
                initial_settings.auto_start_core = true;
                let _ = storage::save_settings(&base_for_setup, &initial_settings);
            }
            let app_handle_core = app.handle().clone();
            let base_for_core = base_for_setup.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                let store = storage::load_profile_store(&base_for_core);
                let has_config = store.active_id.is_some()
                    || storage::runtime_config_path(&base_for_core).is_file();
                if !has_config {
                    startup::append_startup_log(
                        &base_for_core,
                        "auto-start-core skipped: no active profile or runtime-config",
                    );
                    return;
                }
                let state = app_handle_core.state::<AppState>();
                let s = storage::load_settings(&base_for_core);
                if !state.mihomo.status(&base_for_core, &s).running {
                    match commands::start_core_in_dir(&base_for_core, &state).await {
                        Ok(st) => {
                            startup::append_startup_log(
                                &base_for_core,
                                &format!(
                                    "auto-start-core succeeded pid={:?} mixed={} ctrl={}",
                                    st.pid, st.mixed_port, st.controller_port
                                ),
                            );
                        }
                        Err(err) => {
                            startup::append_startup_log(
                                &base_for_core,
                                &format!("auto-start-core failed: {}", err),
                            );
                        }
                    }
                    tray::refresh_tray(&app_handle_core);
                    let _ = app_handle_core
                        .emit("prismline://state-changed", "auto-start-core");
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == FLOATING_WIDGET_LABEL {
                    let app = window.app_handle().clone();
                    let _ = window.hide();
                    api.prevent_close();
                    tauri::async_runtime::spawn(async move {
                        let base = storage::app_data_dir();
                        let state = app.state::<AppState>();
                        let _ = commands::mutate_settings_in_dir(&base, &state, |s| {
                            s.floating_widget_enabled = false;
                        })
                        .await;
                        tray::refresh_tray(&app);
                        let _ = app.emit("prismline://state-changed", "floating-widget-closed");
                    });
                    return;
                }
                let s = storage::load_settings(&storage::app_data_dir());
                if s.close_to_tray {
                    let _ = window.hide();
                    api.prevent_close();
                } else {
                    if let Some(fw) = window.app_handle().get_webview_window(FLOATING_WIDGET_LABEL) {
                        let _ = fw.destroy();
                    }
                    let base = storage::app_data_dir();
                    let state = window.app_handle().state::<AppState>();
                    // Stop hotkeys BEFORE clearing system proxy so queued WM_HOTKEY cannot mutate during teardown.
                    state.hotkeys.stop();
                    let _ = sysproxy::reconcile_system_proxy_if_live_app_dir(&base, &s, false);
                    state.pac_server.stop();
                    let _ = state.traffic_stats.flush_if_dirty();
                    state.overlay_mesh.stop();
                    state.multipath_mux.stop();
                    state.rate_limiter.stop_all();
                    state.probe_worker.stop();
                    let _ = state.mihomo.stop();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::window_minimize_cmd,
            commands::window_toggle_maximize_cmd,
            commands::window_is_maximized_cmd,
            commands::window_start_dragging_cmd,
            commands::window_close_cmd,
            commands::get_settings,
            commands::save_settings_cmd,
            commands::get_font_inventory_cmd,
            commands::import_custom_font_cmd,
            commands::read_custom_font_data_url_cmd,
            commands::delete_custom_font_cmd,
            commands::list_profiles_cmd,
            commands::import_profile_yaml_cmd,
            commands::import_profile_url_cmd,
            commands::get_profile_yaml_cmd,
            commands::save_profile_yaml_cmd,
            commands::activate_profile_cmd,
            commands::delete_profile_cmd,
            commands::update_profile_url_cmd,
            commands::get_runtime_yaml_cmd,
            commands::get_parsed_rules_cmd,
            commands::list_chains_cmd,
            commands::save_chain_cmd,
            commands::delete_chain_cmd,
            commands::list_app_rules_cmd,
            commands::save_app_rule_cmd,
            commands::delete_app_rule_cmd,
            commands::scan_installed_apps_cmd,
            commands::scan_running_processes_cmd,
            commands::resolve_shortcut_cmd,
            commands::extract_app_icon_cmd,
            commands::get_core_status_cmd,
            commands::start_core_cmd,
            commands::stop_core_cmd,
            commands::get_proxies_snapshot_cmd,
            commands::select_proxy_cmd,
            commands::test_proxy_delay_cmd,
            commands::test_group_delay_cmd,
            commands::probe_proxy_node_ippure_cmd,
            commands::get_cached_node_ippure_cmd,
            commands::launch_proxied_terminal_cmd,
            commands::get_connections_cmd,
            commands::get_system_connections_cmd,
            commands::close_connection_cmd,
            commands::close_process_connections_cmd,
            commands::get_core_logs_cmd,
            commands::get_windivert_status_cmd,
            commands::set_windivert_running_cmd,
            commands::run_six_layer_audit_cmd,
            commands::execute_safe_repair_cmd,
            commands::rollback_repair_snapshot_cmd,
            commands::list_repair_snapshots_cmd,
            commands::run_connectivity_matrix_cmd,
            commands::validate_custom_probe_url_cmd,
            commands::check_exit_ip_cmd,
            commands::get_live_telemetry_cmd,
            commands::probe_egress_and_ai_cmd,
            commands::get_traffic_stats_cmd,
            commands::clear_traffic_stats_cmd,
            commands::reorder_profiles_cmd,
            commands::update_profile_info_cmd,
            commands::list_user_rules_cmd,
            commands::save_user_rules_cmd,
            commands::save_user_rule_cmd,
            commands::delete_user_rule_cmd,
            commands::preview_app_injected_rules_cmd,
            commands::get_rule_providers_cmd,
            commands::update_rule_provider_cmd,
            commands::get_proxy_providers_cmd,
            commands::update_proxy_provider_cmd,
            commands::healthcheck_proxy_provider_cmd,
            commands::get_geo_assets_cmd,
            commands::check_mihomo_update_cmd,
            commands::probe_dns_hijack_cmd,
            commands::probe_target_latency_cmd,
            commands::run_deep_net_probes_cmd,
            commands::list_uwp_loopback_cmd,
            commands::flush_fakeip_cache_cmd,
            commands::update_geo_databases_cmd,
            commands::open_data_dir_cmd,
            commands::get_app_logs_cmd,
            commands::clear_core_logs_cmd,
            commands::clear_app_logs_cmd,
            commands::take_pending_deep_link_cmd,
            commands::import_local_profile_file_cmd,
            commands::export_profile_yaml_to_file_cmd,
            commands::export_local_backup_to_file_cmd,
            commands::import_local_backup_from_file_cmd,
            commands::export_diagnostic_bundle_cmd,
            commands::import_custom_wallpaper_cmd,
            commands::clear_custom_wallpaper_cmd,
            commands::read_custom_wallpaper_data_url_cmd,
            commands::export_local_backup_cmd,
            commands::import_local_backup_cmd,
            commands::webdav_upload_backup_cmd,
            commands::webdav_list_backups_cmd,
            commands::webdav_restore_backup_cmd,
            commands::get_proxy_pool_cmd,
            commands::save_proxy_pool_cmd,
            commands::batch_assign_proxy_pool_cmd,
            commands::start_proxy_pool_engine_cmd,
            commands::probe_proxy_pool_cmd,
            commands::get_node_monitor_snapshot_cmd,
            commands::save_node_monitor_config_cmd,
            commands::probe_node_monitor_target_cmd,
            commands::run_node_monitor_bandwidth_cmd,
            commands::clear_node_monitor_logs_cmd,
            commands::evaluate_node_monitor_switch_cmd,
            commands::get_link_aggregation_snapshot_cmd,
            commands::save_link_aggregation_config_cmd,
            commands::set_link_aggregation_running_cmd,
            commands::run_link_aggregation_selftest_cmd,
            commands::get_overlay_mesh_snapshot_cmd,
            commands::save_overlay_mesh_config_cmd,
            commands::set_managed_easytier_running_cmd,
            commands::ping_overlay_peer_cmd,
            commands::preview_overlay_yaml_rules_cmd,
            commands::get_pac_script_preview_cmd,
            commands::set_floating_widget_visible_cmd,
            commands::save_floating_widget_position_cmd,
            commands::show_main_window_cmd,
            commands::cycle_proxy_mode_cmd,
            commands::get_service_status_cmd,
            commands::install_prismline_service_cmd,
            commands::uninstall_prismline_service_cmd,
            commands::list_overrides_cmd,
            commands::get_override_content_cmd,
            commands::save_override_cmd,
            commands::toggle_override_enabled_cmd,
            commands::delete_override_cmd,
            commands::reorder_overrides_cmd,
            commands::preview_overrides_diff_cmd,
            commands::save_override_rendered_yaml_cmd,
            commands::simulate_rule_match_cmd,
            commands::query_mihomo_dns_cmd,
            commands::get_url_scheme_status_cmd,
            commands::set_url_scheme_enabled_cmd,
            commands::download_and_verify_mihomo_cmd,
            commands::check_app_release_cmd,
        ]);

    match builder.build(tauri::generate_context!()) {
        Ok(app) => app.run(move |app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if is_primary_for_exit.load(std::sync::atomic::Ordering::Acquire) {
                    if let Some(fw) = app_handle.get_webview_window(FLOATING_WIDGET_LABEL) {
                        let _ = fw.destroy();
                    }
                    let s = storage::load_settings(&base_for_exit);
                    hotkeys_for_exit.stop();
                    let _ = sysproxy::reconcile_system_proxy_if_live_app_dir(&base_for_exit, &s, false);
                    pac_for_exit.stop();
                    let _ = traffic_for_exit.flush_if_dirty();
                    overlay_for_exit.stop();
                    mux_for_exit.stop();
                    rate_for_exit.stop_all();
                    probe_for_exit.stop();
                    let _ = mihomo_for_exit.stop();
                }
            }
        }),
        Err(err) => {
            startup::append_startup_log(&base_dir, &format!("FATAL builder.build failed: {}", err));
            let log_file = startup::startup_log_path(&base_dir);
            let dialog_body = format!(
                "Prismline 无法启动：\n\n{}\n\n诊断日志已写入：\n{}",
                err,
                log_file.display()
            );
            startup::show_fatal_error_dialog("Prismline 启动失败", &dialog_body);
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod floating_widget_tests {
    use super::clamp_floating_widget_coord;

    #[test]
    fn clamp_floating_widget_coord_bounds_extreme_values() {
        assert_eq!(clamp_floating_widget_coord(-99999), -16000);
        assert_eq!(clamp_floating_widget_coord(99999), 16000);
        assert_eq!(clamp_floating_widget_coord(120), 120);
    }
}
