use chrono::Utc;
use prismline_lib::backup_webdav::{build_backup_bundle, FullBackupBundle};
use prismline_lib::commands::{
    activate_profile_in_dir, evaluate_node_monitor_switch_in_dir, get_proxies_snapshot_in_dir,
    restore_backup_with_rollback_in_dir, save_app_rule_in_dir, save_chain_in_dir,
    save_link_aggregation_config_in_dir, save_node_monitor_config_in_dir,
    save_overlay_mesh_config_in_dir, save_proxy_pool_in_dir, save_settings_in_dir,
    select_proxy_in_dir, start_core_in_dir, start_proxy_pool_engine_in_dir, stop_core_in_dir,
    AppState,
};
use prismline_lib::config_guard::validate_with_mihomo_binary_async;
use prismline_lib::mihomo::{select_proxy_node, test_proxy_delay};
use prismline_lib::models::{
    AppProxyRule, AppSettings, ChainedProxyRule, LinkAggregationConfig, LinkAggregationLeg,
    MatchKind, OverlayMeshConfig, ProfileMeta, ProxyPoolConfig, ProxyPoolEntry,
    RouteTarget, WebDavConfig,
};
use prismline_lib::multipath_mux::MultipathMuxManager;
use prismline_lib::node_monitor::{MonitorPolicy, MonitorTargetConfig, NodeMonitorConfig};
use prismline_lib::overlay_mesh::OVERLAY_OUTBOUND_NAME;
use prismline_lib::storage::{
    atomic_write_str, ensure_dirs, is_live_app_dir, load_group_selections, load_settings,
    runtime_config_path, safe_profile_yaml_path, save_profile_store, save_settings,
};
use prismline_lib::toolbox::{execute_safe_repair, rollback_repair_snapshot};
use prismline_lib::yaml_engine::build_runtime_yaml_with_extensions;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener as StdTcpListener};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::{copy_bidirectional, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

fn real_mihomo_bin() -> String {
    if let Ok(raw) = std::env::var("SPARKLEX_MIHOMO_BIN") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return p.to_string_lossy().to_string();
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local_path = PathBuf::from(local);
        let prismline_bin = local_path.join("Prismline").join("bin").join("mihomo.exe");
        if prismline_bin.is_file() {
            return prismline_bin.to_string_lossy().to_string();
        }
        let legacy_bin = local_path.join("SparkleX").join("bin").join("mihomo.exe");
        if legacy_bin.is_file() {
            return legacy_bin.to_string_lossy().to_string();
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("mihomo.exe");
            if p.is_file() {
                return p.to_string_lossy().to_string();
            }
        }
    }
    panic!("未找到用于隔离集成测试的 mihomo.exe，请设置环境变量 SPARKLEX_MIHOMO_BIN 指向有效内核文件");
}

fn alloc_high_port(avoid: &HashSet<u16>) -> u16 {
    const RESERVED: &[u16] = &[7890, 7891, 7897, 17890, 17897];
    let seed = (Uuid::new_v4().as_u128() % 15000) as u16;
    for offset in 0..15000u16 {
        let port = 25000 + ((seed + offset) % 15000);
        if RESERVED.contains(&port) || avoid.contains(&port) {
            continue;
        }
        if StdTcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    panic!("无法在 25000..=39999 分配空闲回环端口");
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HostSnapshot {
    internet_settings: String,
    run_keys: String,
    url_scheme_classes: String,
    port_7890_owners: Vec<String>,
    live_dir_entries: BTreeMap<String, (u64, u64)>,
    live_prismline_dir_entries: BTreeMap<String, (u64, u64)>,
}

fn query_reg_value(key: &str, value_name: Option<&str>) -> String {
    let mut cmd = Command::new("reg");
    cmd.args(["query", key]);
    if let Some(name) = value_name {
        cmd.args(["/v", name]);
    }
    match cmd.output() {
        Ok(out) => format!(
            "exit={}\n{}\n{}",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).trim(),
            String::from_utf8_lossy(&out.stderr).trim()
        ),
        Err(e) => format!("err={}", e),
    }
}

fn query_port_7890_owners() -> Vec<String> {
    let out = match Command::new("netstat").args(["-ano", "-p", "tcp"]).output() {
        Ok(o) => o,
        Err(_) => return vec![],
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut owners: Vec<String> = text
        .lines()
        .filter(|line| line.contains("LISTENING") && line.contains(":7890 "))
        .map(|line| {
            line.split_whitespace()
                .last()
                .unwrap_or("")
                .to_string()
        })
        .collect();
    owners.sort();
    owners.dedup();
    owners
}

fn snapshot_dir_recursive(root: &Path, dir: &Path, map: &mut BTreeMap<String, (u64, u64)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .to_string();
        if let Ok(meta) = entry.metadata() {
            let secs = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            if meta.is_dir() {
                map.insert(format!("{}/", rel), (0, secs));
                snapshot_dir_recursive(root, &path, map);
            } else {
                map.insert(rel, (meta.len(), secs));
            }
        }
    }
}

fn snapshot_live_dir() -> BTreeMap<String, (u64, u64)> {
    let mut map = BTreeMap::new();
    let Ok(local) = std::env::var("LOCALAPPDATA") else {
        return map;
    };
    let live = PathBuf::from(local).join("SparkleX");
    snapshot_dir_recursive(&live, &live, &mut map);
    map
}

fn snapshot_live_prismline_dir() -> BTreeMap<String, (u64, u64)> {
    let mut map = BTreeMap::new();
    let Ok(local) = std::env::var("LOCALAPPDATA") else {
        return map;
    };
    let live = PathBuf::from(local).join("Prismline");
    snapshot_dir_recursive(&live, &live, &mut map);
    map
}

fn snapshot_host() -> HostSnapshot {
    let inet = format!(
        "{}|{}|{}|{}",
        query_reg_value(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            Some("ProxyEnable")
        ),
        query_reg_value(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            Some("ProxyServer")
        ),
        query_reg_value(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            Some("ProxyOverride")
        ),
        query_reg_value(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            Some("AutoConfigURL")
        )
    );
    let run_keys = format!(
        "{}|{}",
        query_reg_value(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            Some("SparkleX"),
        ),
        query_reg_value(
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            Some("Prismline"),
        ),
    );
    let url_scheme_classes = format!(
        "{}|{}|{}",
        query_reg_value(r"HKCU\Software\Classes\prismline\shell\open\command", None),
        query_reg_value(r"HKCU\Software\Classes\clash\shell\open\command", None),
        query_reg_value(r"HKCU\Software\Classes\mihomo\shell\open\command", None),
    );
    HostSnapshot {
        internet_settings: inet,
        run_keys,
        url_scheme_classes,
        port_7890_owners: query_port_7890_owners(),
        live_dir_entries: snapshot_live_dir(),
        live_prismline_dir_entries: snapshot_live_prismline_dir(),
    }
}

fn find_orphan_mihomo_in_dir(tmp_dir: &Path) -> Vec<String> {
    let needle = tmp_dir
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase();
    let script = "Get-Process mihomo -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.Id)|$($_.Path)\" }";
    let Ok(out) = Command::new("powershell")
        .args(["-NoProfile", "-Command", script])
        .output()
    else {
        return vec![];
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.to_lowercase().contains(&needle) {
                Some(trimmed.to_string())
            } else {
                None
            }
        })
        .collect()
}

struct IsolatedHostGuard {
    tmp_dir: PathBuf,
    state: AppState,
    before: HostSnapshot,
}

impl IsolatedHostGuard {
    fn new(tag: &str) -> Self {
        let tmp_dir = std::env::temp_dir().join(format!(
            "sparklex-it-{}-{}",
            tag,
            Uuid::new_v4().simple()
        ));
        ensure_dirs(&tmp_dir).unwrap();
        let state = AppState::for_dir(&tmp_dir);
        Self {
            tmp_dir,
            state,
            before: snapshot_host(),
        }
    }

    fn base(&self) -> &Path {
        &self.tmp_dir
    }
}

impl Drop for IsolatedHostGuard {
    fn drop(&mut self) {
        self.state.pac_server.stop();
        self.state.overlay_mesh.stop();
        self.state.multipath_mux.stop();
        self.state.rate_limiter.stop_all();
        self.state.probe_worker.stop();
        let _ = self.state.mihomo.stop();
        let orphans = find_orphan_mihomo_in_dir(&self.tmp_dir);
        let after = snapshot_host();
        let _ = fs::remove_dir_all(&self.tmp_dir);
        if !std::thread::panicking() {
            assert!(
                orphans.is_empty(),
                "检测到隔离目录残留 mihomo 进程: {:?}",
                orphans
            );
            assert_eq!(
                self.before.internet_settings, after.internet_settings,
                "宿主机 Internet Settings 被意外修改！"
            );
            assert_eq!(
                self.before.run_keys, after.run_keys,
                "宿主机 HKCU\\Run\\{{SparkleX,Prismline}} 被意外修改！"
            );
            assert_eq!(
                self.before.url_scheme_classes, after.url_scheme_classes,
                "宿主机 HKCU\\Software\\Classes\\{{prismline,clash,mihomo}} 被意外修改！"
            );
            assert_eq!(
                self.before.port_7890_owners, after.port_7890_owners,
                "宿主机 :7890 监听归属发生漂移！"
            );
            assert_eq!(
                self.before.live_dir_entries, after.live_dir_entries,
                "宿主机 %LOCALAPPDATA%\\SparkleX 被意外修改！"
            );
            assert_eq!(
                self.before.live_prismline_dir_entries, after.live_prismline_dir_entries,
                "宿主机 %LOCALAPPDATA%\\Prismline 被意外修改！"
            );
        }
    }
}

struct LoopbackServerHandle {
    port: u16,
    hits: Arc<AtomicUsize>,
    shutdown: Option<oneshot::Sender<()>>,
}

impl Drop for LoopbackServerHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

async fn spawn_http_echo_server() -> LoopbackServerHandle {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_cl = hits.clone();
    let (tx, mut rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                accepted = listener.accept() => {
                    let Ok((mut sock, _)) = accepted else { break };
                    let hits_req = hits_cl.clone();
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        hits_req.fetch_add(1, Ordering::SeqCst);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        let resp = if first_line.contains("/generate_204") {
                            "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".to_string()
                        } else {
                            let body = "sparklex-loopback-ok";
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            )
                        };
                        let _ = sock.write_all(resp.as_bytes()).await;
                    });
                }
            }
        }
    });

    LoopbackServerHandle {
        port,
        hits,
        shutdown: Some(tx),
    }
}

async fn spawn_socks5_stub() -> LoopbackServerHandle {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_cl = hits.clone();
    let (tx, mut rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                accepted = listener.accept() => {
                    let Ok((mut sock, _)) = accepted else { break };
                    let hits_conn = hits_cl.clone();
                    tokio::spawn(async move {
                        let mut hdr = [0u8; 2];
                        if sock.read_exact(&mut hdr).await.is_err() || hdr[0] != 0x05 {
                            return;
                        }
                        let mut methods = vec![0u8; hdr[1] as usize];
                        if sock.read_exact(&mut methods).await.is_err() {
                            return;
                        }
                        if sock.write_all(&[0x05, 0x00]).await.is_err() {
                            return;
                        }
                        let mut req_hdr = [0u8; 4];
                        if sock.read_exact(&mut req_hdr).await.is_err() || req_hdr[1] != 0x01 {
                            return;
                        }
                        let target_addr = match req_hdr[3] {
                            0x01 => {
                                let mut ip = [0u8; 4];
                                if sock.read_exact(&mut ip).await.is_err() {
                                    return;
                                }
                                let mut p = [0u8; 2];
                                if sock.read_exact(&mut p).await.is_err() {
                                    return;
                                }
                                SocketAddr::new(IpAddr::V4(Ipv4Addr::from(ip)), u16::from_be_bytes(p))
                                    .to_string()
                            }
                            0x03 => {
                                let mut len = [0u8; 1];
                                if sock.read_exact(&mut len).await.is_err() {
                                    return;
                                }
                                let mut host = vec![0u8; len[0] as usize];
                                if sock.read_exact(&mut host).await.is_err() {
                                    return;
                                }
                                let mut p = [0u8; 2];
                                if sock.read_exact(&mut p).await.is_err() {
                                    return;
                                }
                                let host = String::from_utf8_lossy(&host);
                                let rewritten = if host.eq_ignore_ascii_case("echo.sparklex.test") {
                                    "127.0.0.1"
                                } else {
                                    host.as_ref()
                                };
                                format!(
                                    "{}:{}",
                                    rewritten,
                                    u16::from_be_bytes(p)
                                )
                            }
                            0x04 => {
                                let mut ip = [0u8; 16];
                                if sock.read_exact(&mut ip).await.is_err() {
                                    return;
                                }
                                let mut p = [0u8; 2];
                                if sock.read_exact(&mut p).await.is_err() {
                                    return;
                                }
                                SocketAddr::new(IpAddr::V6(Ipv6Addr::from(ip)), u16::from_be_bytes(p))
                                    .to_string()
                            }
                            _ => return,
                        };
                        match TcpStream::connect(&target_addr).await {
                            Ok(mut upstream) => {
                                hits_conn.fetch_add(1, Ordering::SeqCst);
                                let reply = [0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
                                if sock.write_all(&reply).await.is_err() {
                                    return;
                                }
                                let _ = copy_bidirectional(&mut sock, &mut upstream).await;
                            }
                            Err(_) => {
                                let reply = [0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
                                let _ = sock.write_all(&reply).await;
                            }
                        }
                    });
                }
            }
        }
    });

    LoopbackServerHandle {
        port,
        hits,
        shutdown: Some(tx),
    }
}

fn seed_profile(base: &Path, id: &str, name: &str, yaml: &str) {
    atomic_write_str(&safe_profile_yaml_path(base, id).unwrap(), yaml).unwrap();
    let mut store = prismline_lib::storage::load_profile_store(base);
    store.profiles.retain(|p| p.id != id);
    store.profiles.push(ProfileMeta {
        id: id.to_string(),
        name: name.to_string(),
        url: None,
        updated_at: Utc::now().to_rfc3339(),
        proxy_count: 2,
        group_count: 2,
        chained_count: 0,
        rule_count: 2,
        provider_count: 0,
        upload_bytes: None,
        download_bytes: None,
        total_bytes: None,
        expire_ts: None,
        ..Default::default()
    });
    if store.active_id.is_none() {
        store.active_id = Some(id.to_string());
    }
    save_profile_store(base, &store).unwrap();
}

fn make_base_settings(mixed_port: u16, ctrl_port: u16, _echo_port: u16) -> AppSettings {
    let mut s = AppSettings::default();
    s.mixed_port = mixed_port;
    s.controller_port = ctrl_port;
    s.controller_secret = "it-isolated-secret".to_string();
    s.system_proxy_enabled = false;
    s.tun_enabled = false;
    s.launch_at_login = false;
    s.delay_test_url = "https://www.gstatic.com/generate_204".to_string();
    s.mihomo_path = Some(real_mihomo_bin());
    s
}

#[tokio::test]
async fn it_01_shiran_profile_quick_switch_hot_reload_and_tolerant_profile_switch() {
    let guard = IsolatedHostGuard::new("it01");
    let base = guard.base();
    let state = &guard.state;

    let node_a = spawn_socks5_stub().await;
    let node_b = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;

    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);

    let settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    save_settings(base, &settings).unwrap();

    let yaml_a = format!(
        r#"
proxies:
  - name: "剩余流量：853G"
    type: direct
  - name: "NODE-A"
    type: socks5
    server: 127.0.0.1
    port: {pa}
  - name: "NODE-B"
    type: socks5
    server: 127.0.0.1
    port: {pb}
proxy-groups:
  - name: "账号信息"
    type: select
    proxies:
      - "剩余流量：853G"
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-A"
      - "NODE-B"
  - name: "自有VPS"
    type: select
    proxies:
      - "NODE-A"
      - "NODE-B"
rules:
  - MATCH,PROXY
"#,
        pa = node_a.port,
        pb = node_b.port
    );
    let yaml_b = format!(
        r#"
proxies:
  - name: "ALT-NODE"
    type: socks5
    server: 127.0.0.1
    port: {pa}
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "ALT-NODE"
rules:
  - MATCH,PROXY
"#,
        pa = node_a.port
    );
    seed_profile(base, "p-shiran", "Shiran-Like", &yaml_a);
    seed_profile(base, "p-alt", "Profile-B", &yaml_b);

    // Add chain referencing NODE-B (missing in Profile B)
    save_chain_in_dir(
        base,
        ChainedProxyRule {
            id: "c-ab".into(),
            name: "A->B".into(),
            dialer_proxy: "NODE-A".into(),
            landing_node: "NODE-B".into(),
            enabled: true,
            note: "multi-profile chain".into(),
            ..Default::default()
        },
        state,
    )
    .await
    .unwrap();

    let started = start_core_in_dir(base, state).await.unwrap();
    assert!(started.running);

    // Select NODE-B in PROXY and verify persistence across hot-reload & stop/start
    select_proxy_in_dir(base, "PROXY", "NODE-B", state)
        .await
        .unwrap();
    assert_eq!(
        load_group_selections(base).get("PROXY").map(String::as_str),
        Some("NODE-B")
    );

    // Hot-reload via DNS mode change
    let mut reloaded = load_settings(base);
    reloaded.dns_enhanced_mode = "fake-ip".into();
    save_settings_in_dir(base, reloaded, state).await.unwrap();
    let snap_after_reload = get_proxies_snapshot_in_dir(base, state).await.unwrap();
    let proxy_group = snap_after_reload
        .groups
        .iter()
        .find(|g| g.name == "PROXY")
        .unwrap();
    assert_eq!(
        proxy_group.now, "NODE-B",
        "hot-reload must replay saved group selection without snap-back"
    );

    // Stop / Start replay
    stop_core_in_dir(base, state).await.unwrap();
    start_core_in_dir(base, state).await.unwrap();
    let snap_after_restart = get_proxies_snapshot_in_dir(base, state).await.unwrap();
    assert_eq!(
        snap_after_restart
            .groups
            .iter()
            .find(|g| g.name == "PROXY")
            .unwrap()
            .now,
        "NODE-B"
    );

    // Switch to Profile B (NODE-B does NOT exist -> must tolerate missing chain & clear selections)
    activate_profile_in_dir(base, "p-alt", state).await.unwrap();
    assert!(
        load_group_selections(base).is_empty(),
        "activating another profile must clear stale group-selections.json"
    );
    let snap_b = get_proxies_snapshot_in_dir(base, state).await.unwrap();
    assert!(snap_b.core_running);
    assert!(snap_b.groups.iter().any(|g| g.name == "PROXY"));
}

#[tokio::test]
async fn it_02_app_proxy_group_follow_vs_node_lock_modes_dns_and_ui_fast_path() {
    let guard = IsolatedHostGuard::new("it02");
    let base = guard.base();
    let state = &guard.state;

    let node_a = spawn_socks5_stub().await;
    let node_b = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;

    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);

    let settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    save_settings(base, &settings).unwrap();

    let yaml = format!(
        r#"
proxies:
  - name: "剩余流量：853G"
    type: direct
  - name: "NODE-A"
    type: socks5
    server: 127.0.0.1
    port: {pa}
  - name: "NODE-B"
    type: socks5
    server: 127.0.0.1
    port: {pb}
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-A"
      - "NODE-B"
rules:
  - DOMAIN,echo.sparklex.test,PROXY
  - MATCH,PROXY
"#,
        pa = node_a.port,
        pb = node_b.port
    );
    seed_profile(base, "p-it02", "Route-Test", &yaml);

    // AppProxy rule: Group follow + locked node + Windows PROCESS-PATH backslash normalization
    save_app_rule_in_dir(
        base,
        AppProxyRule {
            id: "r-follow".into(),
            name: "FollowApp".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "follow.exe".into(),
            target: RouteTarget::ProxyGroup {
                group: "PROXY".into(),
            },
            ..Default::default()
        },
        state,
    )
    .await
    .unwrap();
    save_app_rule_in_dir(
        base,
        AppProxyRule {
            id: "r-lock".into(),
            name: "LockedApp".into(),
            enabled: true,
            match_kind: MatchKind::ExePath,
            match_value: "locked.exe".into(),
            exe_path: Some(r"C:\Apps\Locked\locked.exe".into()),
            target: RouteTarget::ProxyNode {
                group: "PROXY".into(),
                node: "NODE-B".into(),
            },
            ..Default::default()
        },
        state,
    )
    .await
    .unwrap();

    let rt_yaml = fs::read_to_string(runtime_config_path(base)).unwrap();
    assert!(
        rt_yaml.contains("PROCESS-NAME,follow.exe,PROXY"),
        "expected ProxyGroup rule in runtime YAML"
    );
    assert!(
        rt_yaml.contains(r"PROCESS-PATH,C:\Apps\Locked\locked.exe,NODE-B"),
        "expected normalized Windows PROCESS-PATH locked-node rule in runtime YAML"
    );

    let started = start_core_in_dir(base, state).await.unwrap();
    let initial_pid = started.pid;
    assert!(started.running);

    let proxy_url = format!("http://127.0.0.1:{}", mixed_port);
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(&proxy_url).unwrap())
        .timeout(Duration::from_secs(6))
        .build()
        .unwrap();
    let echo_proxy_url = format!("http://echo.sparklex.test:{}/echo", echo.port);
    let echo_direct_url = format!("http://127.0.0.1:{}/echo", echo.port);

    // 1. Switch PROXY -> NODE-A, confirm HTTP flows through NODE-A
    select_proxy_in_dir(base, "PROXY", "NODE-A", state)
        .await
        .unwrap();
    let before_a = node_a.hits.load(Ordering::SeqCst);
    let resp_a = client.get(&echo_proxy_url).send().await.unwrap();
    assert_eq!(resp_a.status().as_u16(), 200);
    assert!(
        node_a.hits.load(Ordering::SeqCst) > before_a,
        "expected proxied loopback request to traverse NODE-A"
    );

    // 2. Switch mode -> global -> NODE-B
    let mut s_global = load_settings(base);
    s_global.proxy_mode = "global".into();
    save_settings_in_dir(base, s_global, state).await.unwrap();
    select_proxy_node(&state.mihomo.http_client, &load_settings(base), "GLOBAL", "NODE-B")
        .await
        .unwrap();
    let before_b = node_b.hits.load(Ordering::SeqCst);
    let resp_b = client.get(&echo_proxy_url).send().await.unwrap();
    assert_eq!(resp_b.status().as_u16(), 200);
    assert!(
        node_b.hits.load(Ordering::SeqCst) > before_b,
        "expected global-mode request to traverse NODE-B"
    );

    // 3. Switch mode -> direct (neither SOCKS5 stub increases)
    let mut s_direct = load_settings(base);
    s_direct.proxy_mode = "direct".into();
    save_settings_in_dir(base, s_direct, state).await.unwrap();
    let a_snap = node_a.hits.load(Ordering::SeqCst);
    let b_snap = node_b.hits.load(Ordering::SeqCst);
    let resp_d = client.get(&echo_direct_url).send().await.unwrap();
    assert_eq!(resp_d.status().as_u16(), 200);
    assert_eq!(node_a.hits.load(Ordering::SeqCst), a_snap);
    assert_eq!(node_b.hits.load(Ordering::SeqCst), b_snap);

    // 4. DNS enhanced mode switch (redir-host <-> fake-ip)
    let mut s_dns = load_settings(base);
    s_dns.proxy_mode = "rule".into();
    s_dns.dns_enhanced_mode = "fake-ip".into();
    save_settings_in_dir(base, s_dns, state).await.unwrap();
    assert!(fs::read_to_string(runtime_config_path(base))
        .unwrap()
        .contains("enhanced-mode: fake-ip"));

    // 5. UI-only settings fast path must NOT rewrite runtime YAML or restart core
    let mtime_before = fs::metadata(runtime_config_path(base))
        .unwrap()
        .modified()
        .unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    let mut s_ui = load_settings(base);
    s_ui.brand_name = "SparkleX-FastPath".into();
    s_ui.advanced.ui_scale_pct = 110;
    s_ui.advanced.dashboard_quick_group = "PROXY".into();
    save_settings_in_dir(base, s_ui, state).await.unwrap();
    let mtime_after = fs::metadata(runtime_config_path(base))
        .unwrap()
        .modified()
        .unwrap();
    let pid_after = state.mihomo.status(base, &load_settings(base)).pid;
    assert_eq!(mtime_before, mtime_after, "UI-only settings save must skip runtime YAML rewrite");
    assert_eq!(initial_pid, pid_after, "UI-only settings save must keep core PID untouched");
}

#[tokio::test]
async fn it_03_proxy_pool_live_ports_conflict_rollback_and_node_monitor_autoswitch() {
    let guard = IsolatedHostGuard::new("it03");
    let base = guard.base();
    let state = &guard.state;

    let node_a = spawn_socks5_stub().await;
    let node_b = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;

    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);
    used.insert(ctrl_port);
    let pool_p1 = alloc_high_port(&used);
    used.insert(pool_p1);
    let pool_p2 = alloc_high_port(&used);

    let settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    save_settings(base, &settings).unwrap();

    let yaml = format!(
        r#"
proxies:
  - name: "剩余流量：853G"
    type: direct
  - name: "NODE-A"
    type: socks5
    server: 127.0.0.1
    port: {pa}
  - name: "NODE-B"
    type: socks5
    server: 127.0.0.1
    port: {pb}
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-A"
      - "NODE-B"
rules:
  - MATCH,PROXY
"#,
        pa = node_a.port,
        pb = node_b.port
    );
    seed_profile(base, "p-it03", "Pool-Test", &yaml);

    let pool_cfg = ProxyPoolConfig {
        enabled: true,
        start_port: pool_p1,
        listen_host: "127.0.0.1".into(),
        protocol: "http".into(),
        auth_user: String::new(),
        auth_pass: String::new(),
        max_risk_score: 65,
        auto_disable_high_risk: false,
        entries: vec![
            ProxyPoolEntry {
                id: "pool-a".into(),
                port: pool_p1,
                proxy_name: "NODE-A".into(),
                enabled: true,
                remark: "A".into(),
                last_delay_ms: None,
                last_exit_ip: None,
                checked_at: None,
            },
            ProxyPoolEntry {
                id: "pool-b".into(),
                port: pool_p2,
                proxy_name: "NODE-B".into(),
                enabled: true,
                remark: "B".into(),
                last_delay_ms: None,
                last_exit_ip: None,
                checked_at: None,
            },
        ],
    };
    save_proxy_pool_in_dir(base, pool_cfg.clone(), state)
        .await
        .unwrap();
    let started = start_proxy_pool_engine_in_dir(base, state).await.unwrap();
    assert!(started.running);

    // Verify pool_p1 routes through NODE-A and pool_p2 routes through NODE-B
    let echo_url = format!("http://127.0.0.1:{}/echo", echo.port);
    let c1 = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", pool_p1)).unwrap())
        .timeout(Duration::from_secs(6))
        .build()
        .unwrap();
    let c2 = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", pool_p2)).unwrap())
        .timeout(Duration::from_secs(6))
        .build()
        .unwrap();
    let before_a = node_a.hits.load(Ordering::SeqCst);
    let before_b = node_b.hits.load(Ordering::SeqCst);
    assert_eq!(c1.get(&echo_url).send().await.unwrap().status().as_u16(), 200);
    assert_eq!(c2.get(&echo_url).send().await.unwrap().status().as_u16(), 200);
    assert!(node_a.hits.load(Ordering::SeqCst) > before_a);
    assert!(node_b.hits.load(Ordering::SeqCst) > before_b);

    // Port conflict rollback: saving a pool colliding with mixed_port must fail without killing live pool
    let mut bad_pool = pool_cfg.clone();
    bad_pool.entries[0].port = mixed_port;
    assert!(save_proxy_pool_in_dir(base, bad_pool, state).await.is_err());
    assert_eq!(c1.get(&echo_url).send().await.unwrap().status().as_u16(), 200);

    // Delay probe against loopback echo server succeeds for NODE-A (using local probe_settings override)
    let mut probe_settings = load_settings(base);
    probe_settings.delay_test_url = format!("http://127.0.0.1:{}/generate_204", echo.port);
    let delay_ms = test_proxy_delay(&state.mihomo.http_client, &probe_settings, "NODE-A")
        .await
        .unwrap();
    assert!(delay_ms > 0, "expected positive loopback delay, got {}", delay_ms);

    // Verify NodeMonitor config save + safe auto-switch evaluation hook under isolated state
    let nm_cfg = NodeMonitorConfig {
        targets: vec![
            MonitorTargetConfig {
                id: "m-a".into(),
                name: "NODE-A".into(),
                kind: "node".into(),
                proxy_name: Some("NODE-A".into()),
                first_hop_node: None,
                vps_host: None,
                vps_port: None,
                enabled: true,
                note: None,
            },
            MonitorTargetConfig {
                id: "m-b".into(),
                name: "NODE-B".into(),
                kind: "node".into(),
                proxy_name: Some("NODE-B".into()),
                first_hop_node: None,
                vps_host: None,
                vps_port: None,
                enabled: true,
                note: None,
            },
        ],
        policy: MonitorPolicy {
            enabled: true,
            auto_switch_enabled: true,
            target_group: Some("PROXY".into()),
            fail_streak_threshold: 2,
            score_margin: 10,
            cooldown_secs: 30,
            ..Default::default()
        },
    };
    let saved_nm = save_node_monitor_config_in_dir(base, nm_cfg, state).unwrap();
    assert_eq!(saved_nm.config.targets.len(), 2);
    // Without probes, anti-jitter auto-switch must stay idle (no spurious switch)
    assert!(evaluate_node_monitor_switch_in_dir(base, state, None)
        .await
        .is_none());
}

#[tokio::test]
async fn it_04_multipath_mux_overlay_mesh_and_untrusted_yaml_sanitization() {
    let guard = IsolatedHostGuard::new("it04");
    let base = guard.base();
    let state = &guard.state;

    let node_a = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;

    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);
    used.insert(ctrl_port);
    let mux_port = alloc_high_port(&used);
    used.insert(mux_port);
    let ov_port = alloc_high_port(&used);

    let settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    save_settings(base, &settings).unwrap();

    // Untrusted subscription tries to hijack port 7890, tunnels, CORS, provider path traversal, and _sx_multipath_mux
    let untrusted_yaml = format!(
        r#"
port: 7890
socks-port: 7891
tunnels:
  - tcp,127.0.0.1:7890,127.0.0.1:22
external-controller-cors:
  allow-origins:
    - "*"
proxy-providers:
  evil:
    type: file
    path: ../escape.yaml
proxies:
  - name: "NODE-A"
    type: socks5
    server: 127.0.0.1
    port: {pa}
  - name: "_sx_multipath_mux"
    type: direct
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-A"
rules:
  - MATCH,PROXY
"#,
        pa = node_a.port
    );
    seed_profile(base, "p-untrusted", "Untrusted", &untrusted_yaml);

    let mux_cfg = LinkAggregationConfig {
        enabled: true,
        listen_port: mux_port,
        scheduler: "anti_starvation".into(),
        failover_retries: 2,
        quarantine_secs: 10,
        legs: vec![LinkAggregationLeg {
            id: "leg-a".into(),
            label: "Leg A".into(),
            nic_alias: String::new(),
            if_index: 0,
            mode: "proxy".into(),
            proxy_name: "NODE-A".into(),
            weight: 10,
            enabled: true,
        }],
    };
    let ov_cfg = OverlayMeshConfig {
        enabled: true,
        mode: "single_tun_userspace".into(),
        easytier_socks5_port: ov_port,
        ..Default::default()
    };

    let synth = build_runtime_yaml_with_extensions(
        Some(&untrusted_yaml),
        &settings,
        &[],
        &[],
        &[],
        &HashMap::new(),
        None,
        Some(&mux_cfg),
        Some(&ov_cfg),
    )
    .unwrap();
    assert!(!synth.yaml_text.contains("tunnels:"));
    assert!(!synth.yaml_text.contains("external-controller-cors:"));
    assert!(!synth.yaml_text.contains("../escape.yaml"));
    assert!(synth.yaml_text.contains(OVERLAY_OUTBOUND_NAME));

    let cand = base.join("work").join("it04-sanitized.yaml");
    atomic_write_str(&cand, &synth.yaml_text).unwrap();
    validate_with_mihomo_binary_async(PathBuf::from(real_mihomo_bin()), base.join("work"), cand)
        .await
        .expect("sanitized runtime YAML with Mux + Overlay must pass real mihomo -t");

    // Save configs & start live core -> verify _sx_overlay_easytier is hidden from fetch_proxies
    save_link_aggregation_config_in_dir(base, mux_cfg, state)
        .await
        .unwrap();
    save_overlay_mesh_config_in_dir(base, ov_cfg.clone(), state)
        .await
        .unwrap();
    start_core_in_dir(base, state).await.unwrap();
    let snap = get_proxies_snapshot_in_dir(base, state).await.unwrap();
    assert!(
        !snap.nodes.contains_key(OVERLAY_OUTBOUND_NAME),
        "_sx_overlay_easytier must be filtered out of user proxies snapshot"
    );

    // Switch back to Mode B cleanly
    let mut mode_b = ov_cfg;
    mode_b.mode = "external_coexist".into();
    save_overlay_mesh_config_in_dir(base, mode_b, state)
        .await
        .unwrap();

    // 8-stream MultipathMux selftest
    let st = MultipathMuxManager::default()
        .run_selftest(&LinkAggregationConfig::default())
        .await
        .unwrap();
    assert_eq!(st.total_streams, 8);
    assert_eq!(st.succeeded_streams, 8);
}

#[tokio::test]
async fn it_05_backup_redaction_restore_rollback_and_isolation_guards() {
    let guard = IsolatedHostGuard::new("it05");
    let base = guard.base();
    let state = &guard.state;

    assert!(
        !is_live_app_dir(base),
        "isolated temp directory must NEVER report is_live_app_dir() == true"
    );

    // Toolbox OS mutations must be hard-refused under isolated temp dir
    assert!(execute_safe_repair(base, "disable_wpad").is_err());
    assert!(rollback_repair_snapshot(base, "nonexistent").is_err());

    let node_a = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;
    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);

    let mut settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    settings.launch_at_login = true; // Must NOT touch HKCU\Run\SparkleX in isolated dir!
    settings.brand_name = "OriginalBrand".into();
    settings.webdav = WebDavConfig {
        url: "https://dav.example.com/dav".into(),
        username: "tester".into(),
        password: "super-secret-password".into(),
        backup_path: "SparkleX".into(),
    };
    save_settings_in_dir(base, settings, state).await.unwrap();

    let yaml = format!(
        r#"
proxies:
  - name: "NODE-A"
    type: socks5
    server: 127.0.0.1
    port: {pa}
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-A"
rules:
  - MATCH,PROXY
"#,
        pa = node_a.port
    );
    seed_profile(base, "p-it05", "Backup-Base", &yaml);

    // Export redacted backup (WebDAV password must be stripped)
    let raw_good = build_backup_bundle(base, false).unwrap();
    let redacted: FullBackupBundle = serde_json::from_str(&raw_good).unwrap();
    assert_eq!(redacted.settings.webdav.password, "");

    // Mutate brand, then restore from good backup
    let mut mutated = load_settings(base);
    mutated.brand_name = "ChangedBrand".into();
    save_settings_in_dir(base, mutated, state).await.unwrap();
    assert_eq!(load_settings(base).brand_name, "ChangedBrand");

    let restored = restore_backup_with_rollback_in_dir(base, &raw_good, state)
        .await
        .unwrap();
    assert_eq!(restored.brand_name, "OriginalBrand");
    // Preserve local WebDAV password when restoring redacted bundle
    assert_eq!(
        load_settings(base).webdav.password,
        "super-secret-password"
    );

    // Loopback delay_test_url must be hard-rejected by save_settings_in_dir SSRF guard
    let mut bad_delay = load_settings(base);
    bad_delay.delay_test_url = format!("http://127.0.0.1:{}/generate_204", echo.port);
    assert!(save_settings_in_dir(base, bad_delay, state).await.is_err());

    // Corrupted backup must fail & keep current state intact
    let bad_json = "{ not valid json";
    assert!(restore_backup_with_rollback_in_dir(base, bad_json, state)
        .await
        .is_err());
    assert_eq!(load_settings(base).brand_name, "OriginalBrand");
}

#[tokio::test]
async fn it_06_pac_server_serves_script_without_host_drift() {
    let guard = IsolatedHostGuard::new("it06");
    let base = guard.base();
    let state = &guard.state;

    let node_a = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;
    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);
    used.insert(ctrl_port);
    let pac_port = alloc_high_port(&used);

    let mut settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    settings.system_proxy_enabled = true;
    settings.system_proxy_mode = "pac".into();
    settings.pac_port = pac_port;
    settings.pac_custom_bypass = vec!["*.corp.example".into(), "198.51.100.0/24".into()];
    save_settings_in_dir(base, settings, state).await.unwrap();

    let yaml = format!(
        r#"
proxies:
  - name: "NODE-A"
    type: socks5
    server: 127.0.0.1
    port: {pa}
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-A"
rules:
  - MATCH,PROXY
"#,
        pa = node_a.port
    );
    seed_profile(base, "p-it06", "PAC-Base", &yaml);

    let started = start_core_in_dir(base, state).await.unwrap();
    assert!(started.running);
    assert!(state.pac_server.is_running());

    let send_pac_req = |req: &str| {
        let req = req.to_string();
        async move {
            let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, pac_port))
                .await
                .expect("connect pac server");
            s.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            s.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).to_string()
        }
    };

    let ok = send_pac_req("GET /proxy.pac HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
    assert!(ok.starts_with("HTTP/1.1 200 OK"), "got: {}", ok);
    assert!(ok.contains("FindProxyForURL"));
    assert!(ok.contains(&format!("PROXY 127.0.0.1:{}; DIRECT", mixed_port)));
    assert!(ok.contains("*.corp.example"));
    assert!(ok.contains(r#"["198.51.100.0","255.255.255.0"]"#));

    let not_found = send_pac_req("GET /bad HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
    assert!(not_found.starts_with("HTTP/1.1 404 Not Found"));

    let bad_method = send_pac_req("POST /proxy.pac HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
    assert!(bad_method.starts_with("HTTP/1.1 405 Method Not Allowed"));

    // Hot-reload bypass list while running without changing port
    let mut updated = load_settings(base);
    updated.pac_custom_bypass.push("*.intranet.test".into());
    save_settings_in_dir(base, updated, state).await.unwrap();
    let ok2 = send_pac_req("GET /proxy.pac HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
    assert!(ok2.contains("*.intranet.test"));

    stop_core_in_dir(base, state).await.unwrap();
    assert!(!state.pac_server.is_running());
    // IsolatedHostGuard::drop asserts zero drift on Internet Settings (incl. AutoConfigURL), Run key, :7890, and live dir.
}

struct ChildKillGuard(std::process::Child);

impl Drop for ChildKillGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn it_07_service_ipc_standalone_pipe_roundtrip() {
    let guard = IsolatedHostGuard::new("it07");
    let base = guard.base();
    let pipe_name = format!(r"\\.\pipe\sparklex-it-{}", Uuid::new_v4().simple());
    let token_path = base.join("service-token.key");
    let svc_bin = env!("CARGO_BIN_EXE_prismline-service");

    let child = Command::new(svc_bin)
        .args([
            "--standalone-pipe",
            &pipe_name,
            "--token-file",
            &token_path.to_string_lossy(),
            "--data-dir",
            &base.to_string_lossy(),
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn standalone prismline-service");
    let expected_pid = child.id();
    let _child_guard = ChildKillGuard(child);

    // Wait until standalone service creates token file and starts listening on the pipe (up to 5s)
    let mut token = String::new();
    for _ in 0..100 {
        if let Ok(t) = prismline_lib::service_ipc::load_token_file(&token_path) {
            if prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
                &pipe_name,
                &t,
                prismline_lib::service_ipc::ServiceRequest::Ping,
                Some(expected_pid),
            )
            .await
            .is_ok()
            {
                token = t;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!token.is_empty(), "standalone prismline-service pipe did not become ready");

    // 1. Mismatched expected PID must fail closed BEFORE sending token
    let wrong_pid_err = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::Ping,
        Some(expected_pid.wrapping_add(1)),
    )
    .await
    .expect_err("wrong expected PID must abort before sending token");
    assert!(wrong_pid_err.contains("不匹配"));

    // 2. Wrong token must be rejected as unauthorized AND omit service PID
    let wrong_tok = "0".repeat(64);
    let unauth = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &wrong_tok,
        prismline_lib::service_ipc::ServiceRequest::Ping,
        Some(expected_pid),
    )
    .await
    .unwrap();
    assert!(!unauth.ok);
    assert_eq!(unauth.error.as_deref(), Some("unauthorized"));
    assert_eq!(unauth.pid, None, "unauthorized response must not disclose service PID");

    // 3. Valid Ping & GetStatus return ok with matching service PID
    let ping = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::Ping,
        Some(expected_pid),
    )
    .await
    .unwrap();
    assert!(ping.ok);
    assert_eq!(ping.pid, Some(expected_pid));

    let status = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::GetStatus,
        Some(expected_pid),
    )
    .await
    .unwrap();
    assert!(status.ok);
    assert_eq!(status.pid, Some(expected_pid));
    assert_eq!(status.mihomo_running, Some(false));

    // 4. Arbitrary executable & outside-work config must be blocked by allowlist
    let dummy_cfg = base.join("work").join("runtime-config.yaml");
    atomic_write_str(&dummy_cfg, "mixed-port: 29999\n").unwrap();
    let blocked = prismline_lib::service_ipc::send_pipe_request(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::StartMihomo {
            bin_path: r"C:\Windows\System32\cmd.exe".to_string(),
            config_path: dummy_cfg.to_string_lossy().to_string(),
            work_dir: base.join("work").to_string_lossy().to_string(),
        },
    )
    .await
    .unwrap();
    assert!(!blocked.ok, "arbitrary binary launch must be rejected");
    assert!(
        blocked.error.as_deref().unwrap_or("").contains("白名单"),
        "unexpected error: {:?}",
        blocked.error
    );

    let outside_cfg = base.join("outside.yaml");
    atomic_write_str(&outside_cfg, "mixed-port: 29998\n").unwrap();
    let mihomo_bin = base.join("bin").join("mihomo.exe");
    atomic_write_str(&mihomo_bin, "stub").unwrap();
    let outside_res = prismline_lib::service_ipc::send_pipe_request(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::StartMihomo {
            bin_path: mihomo_bin.to_string_lossy().to_string(),
            config_path: outside_cfg.to_string_lossy().to_string(),
            work_dir: base.join("work").to_string_lossy().to_string(),
        },
    )
    .await
    .unwrap();
    assert!(!outside_res.ok, "config outside work_dir must be rejected");

    // 5. Invalid firewall ports (low and 65535) must be rejected without touching host firewall
    for bad_port in [80u16, 65535u16] {
        let bad_fw = prismline_lib::service_ipc::send_pipe_request(
            &pipe_name,
            &token,
            prismline_lib::service_ipc::ServiceRequest::ApplyFirewallRule { port: bad_port },
        )
        .await
        .unwrap();
        assert!(!bad_fw.ok, "bad firewall port {} must be rejected", bad_port);
    }

    // 6. Oversized raw frame & malformed JSON must NOT leak service PID and must NOT crash service
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        let mut raw_client = ClientOptions::new().open(&pipe_name).unwrap();
        let bad_len = ((prismline_lib::service_ipc::MAX_IPC_FRAME_BYTES as u32) + 1).to_be_bytes();
        let _ = raw_client.write_all(&bad_len).await;
        let _ = raw_client.flush().await;
        if let Ok(resp_raw) = prismline_lib::service_ipc::read_frame(&mut raw_client).await {
            let parsed: prismline_lib::service_ipc::ServiceResponse =
                serde_json::from_slice(&resp_raw).unwrap();
            assert!(!parsed.ok);
            assert_eq!(parsed.pid, None, "oversized frame error must not leak PID");
        }
    }
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        let mut raw_client = ClientOptions::new().open(&pipe_name).unwrap();
        let garbage = b"{not-json";
        prismline_lib::service_ipc::write_frame(&mut raw_client, garbage)
            .await
            .unwrap();
        let resp_raw = prismline_lib::service_ipc::read_frame(&mut raw_client)
            .await
            .unwrap();
        let parsed: prismline_lib::service_ipc::ServiceResponse =
            serde_json::from_slice(&resp_raw).unwrap();
        assert!(!parsed.ok);
        assert_eq!(parsed.pid, None, "malformed JSON error must not leak PID");
    }
    let still_alive = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::Ping,
        Some(expected_pid),
    )
    .await
    .unwrap();
    assert!(still_alive.ok, "service must remain alive after bad frames");

    // 7. Valid StartMihomo / StopMihomo roundtrip using real mihomo copied into isolated bin dir
    let mut used = HashSet::new();
    let svc_mixed = alloc_high_port(&used);
    used.insert(svc_mixed);
    let svc_ctrl = alloc_high_port(&used);
    fs::copy(real_mihomo_bin(), &mihomo_bin).unwrap();
    atomic_write_str(
        &dummy_cfg,
        &format!(
            "mixed-port: {}\nexternal-controller: 127.0.0.1:{}\nsecret: it07\nmode: direct\n",
            svc_mixed, svc_ctrl
        ),
    )
    .unwrap();
    let started = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::StartMihomo {
            bin_path: mihomo_bin.to_string_lossy().to_string(),
            config_path: dummy_cfg.to_string_lossy().to_string(),
            work_dir: base.join("work").to_string_lossy().to_string(),
        },
        Some(expected_pid),
    )
    .await
    .unwrap();
    assert!(started.ok, "StartMihomo failed: {:?}", started.error);
    assert_eq!(started.mihomo_running, Some(true));
    let stopped = prismline_lib::service_ipc::send_pipe_request_with_expected_pid(
        &pipe_name,
        &token,
        prismline_lib::service_ipc::ServiceRequest::StopMihomo,
        Some(expected_pid),
    )
    .await
    .unwrap();
    assert!(stopped.ok);
    assert_eq!(stopped.mihomo_running, Some(false));
}

#[tokio::test]
async fn it_08_wave8_wave9_overrides_simulator_dns_urlscheme_and_updater_guards() {
    let guard = IsolatedHostGuard::new("it08-wave8-9");
    let base = guard.base();
    ensure_dirs(base).unwrap();

    // 1. YAML override CRUD + diff preview + merge + backup_webdav roundtrip
    let ov_item = prismline_lib::overrides::OverrideItem {
        id: "ov-it08".to_string(),
        name: "IT08 LAN Bypass".to_string(),
        kind: prismline_lib::overrides::OverrideKind::Yaml,
        scope: prismline_lib::overrides::OverrideScope::Global,
        profile_id: None,
        enabled: true,
        order: 0,
        updated_at: Utc::now().to_rfc3339(),
        last_error: None,
    };
    let ov_yaml = "+rules:\n  - DOMAIN-SUFFIX,internal.example,DIRECT\n";
    let store = prismline_lib::overrides::save_override(base, ov_item, ov_yaml).unwrap();
    assert_eq!(store.items.len(), 1);

    let base_yaml = "mixed-port: 17890\nrules:\n  - RULE-SET,ads,REJECT\n  - MATCH,PROXY\n";
    let diff = prismline_lib::overrides::preview_effective_overrides(base, None, base_yaml).unwrap();
    assert!(!diff.applied_ids.is_empty(), "override diff should apply ov-it08");
    assert!(diff.diff.contains("internal.example"), "override diff should show rule injection");
    let (merged, applied, skipped) = prismline_lib::overrides::apply_active_overrides_to_yaml(base, None, base_yaml).unwrap();
    assert_eq!(applied, vec!["ov-it08".to_string()]);
    assert!(skipped.is_empty());
    assert!(merged.contains("internal.example"));

    let backup_json = build_backup_bundle(base, false).unwrap();
    let parsed_backup: FullBackupBundle = serde_json::from_str(&backup_json).unwrap();
    assert_eq!(parsed_backup.overrides.as_ref().unwrap().items.len(), 1);
    assert!(parsed_backup.override_files.contains_key("ov-it08"));

    // Restore into a second isolated dir and confirm override survives
    let restore_dir = base.join("restore-target");
    ensure_dirs(&restore_dir).unwrap();
    let _ = prismline_lib::backup_webdav::restore_backup_bundle_with_policy(&restore_dir, &backup_json, true).unwrap();
    let restored_store = prismline_lib::overrides::load_overrides_store(&restore_dir);
    assert_eq!(restored_store.items.len(), 1);

    // 2. simulate_rule_match against merged YAML (checks match + dynamic skip counter)
    let sim = prismline_lib::yaml_engine::simulate_rule_match(
        &merged,
        &prismline_lib::yaml_engine::RuleMatchQuery {
            host: Some("git.internal.example".to_string()),
            ip: None,
            process: None,
            dst_port: Some(443),
        },
    )
    .unwrap();
    assert!(sim.matched);
    assert_eq!(sim.target.as_deref(), Some("DIRECT"));

    let sim_skip = prismline_lib::yaml_engine::simulate_rule_match(
        &merged,
        &prismline_lib::yaml_engine::RuleMatchQuery {
            host: Some("unmatched.example".to_string()),
            ip: None,
            process: None,
            dst_port: None,
        },
    )
    .unwrap();
    assert!(sim_skip.matched);
    assert_eq!(sim_skip.target.as_deref(), Some("PROXY"));
    assert_eq!(sim_skip.skipped_dynamic_rules, 1);

    // 3. query_mihomo_dns validation rejects bad inputs & unreachable stopped controller
    let mut settings = load_settings(base);
    settings.controller_port = alloc_high_port(&HashSet::new());
    assert!(prismline_lib::mihomo::validate_dns_qtype("ANY").is_err());
    assert!(prismline_lib::mihomo::validate_dns_query_name("bad domain!").is_err());
    let dns_err = prismline_lib::mihomo::query_mihomo_dns(
        &guard.state.mihomo.http_client,
        &settings,
        "example.com",
        "A",
    )
    .await;
    assert!(dns_err.is_err());

    // 4. url_scheme hard-refuses writes under isolated dir
    let st = prismline_lib::url_scheme::get_url_scheme_status(base);
    assert!(!st.can_manage, "isolated dir must never allow URL scheme writes");
    assert!(prismline_lib::url_scheme::set_url_scheme_enabled(base, true).is_err());
    assert!(prismline_lib::url_scheme::set_url_scheme_enabled(base, false).is_err());

    // 5. updater URL & ZIP CD hardening guards
    assert!(prismline_lib::mihomo::parse_github_release_download_url(
        "https://github.com/evil/mihomo/releases/download/v1.0.0/mihomo.zip",
        "MetaCubeX/mihomo"
    )
    .is_err());
    assert!(prismline_lib::mihomo::parse_github_release_download_url(
        "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.10/mihomo-windows-amd64.zip",
        "MetaCubeX/mihomo"
    )
    .is_ok());

    // 6. Portable mode precedence: SPARKLEX_DATA_DIR overrides <exe_dir>/portable.flag + data/
    let fake_exe_dir = base.join("portable-app");
    fs::create_dir_all(fake_exe_dir.join("data")).unwrap();
    atomic_write_str(&fake_exe_dir.join("portable.flag"), "1").unwrap();
    let env_dir = base.join("env-override");
    let (resolved_env, is_port_env) = prismline_lib::storage::resolve_data_dir_with(
        Some(env_dir.clone()),
        Some(&fake_exe_dir),
        Some(base.join("local-app-data")),
        Some(base.join("home")),
    );
    assert_eq!(resolved_env, env_dir);
    assert!(!is_port_env);
    let (resolved_port, is_port) = prismline_lib::storage::resolve_data_dir_with(
        None,
        Some(&fake_exe_dir),
        Some(base.join("local-app-data")),
        Some(base.join("home")),
    );
    assert_eq!(resolved_port, fake_exe_dir.join("data"));
    assert!(is_port);
}

#[tokio::test]
async fn it_09_prismline_migration_env_compat_and_legacy_backup_roundtrip() {
    let guard = IsolatedHostGuard::new("it09-prismline-brand");
    let base = guard.base();

    // 1. Non-destructive legacy SparkleX -> Prismline migration
    let legacy = base.join("legacy-sparklex");
    let target = base.join("new-prismline");
    fs::create_dir_all(legacy.join("profiles")).unwrap();
    fs::create_dir_all(legacy.join("logs")).unwrap();
    fs::create_dir_all(legacy.join("cache")).unwrap();
    fs::create_dir_all(legacy.join("work")).unwrap();
    fs::write(legacy.join("instance.lock"), b"lock").unwrap();
    fs::write(legacy.join("system-proxy-lease.json"), b"{}").unwrap();
    fs::write(legacy.join("profiles").join("legacy.yaml"), b"mixed-port: 17890\n").unwrap();
    let mut legacy_settings = load_settings(&legacy);
    legacy_settings.brand_name = "SparkleX".into();
    legacy_settings.webdav.backup_path = "SparkleX".into();
    save_settings(&legacy, &legacy_settings).unwrap();

    let did_migrate =
        prismline_lib::storage::maybe_migrate_from_legacy_sparklex_dir(&target, &legacy).unwrap();
    assert!(did_migrate);
    assert!(target.join(".migrated-from-sparklex").is_file());
    assert!(target.join("profiles").join("legacy.yaml").is_file());
    assert!(!target.join("instance.lock").exists());
    assert!(!target.join("logs").exists());
    assert!(!target.join("work").exists());
    assert!(!target.join("cache").exists());
    assert!(!target.join("system-proxy-lease.json").exists());
    // Legacy source directory remains 100% untouched
    assert_eq!(load_settings(&legacy).brand_name, "SparkleX");
    assert!(legacy.join("instance.lock").is_file());
    // Default brand upgraded, WebDAV remote path preserved
    let migrated_settings = load_settings(&target);
    assert_eq!(migrated_settings.brand_name, "Prismline");
    assert_eq!(migrated_settings.webdav.backup_path, "SparkleX");
    // Second run is a no-op
    assert!(!prismline_lib::storage::maybe_migrate_from_legacy_sparklex_dir(&target, &legacy).unwrap());

    // 2. Legacy SparkleX FullBackupBundle restore compatibility
    assert!(prismline_lib::backup_webdav::validate_backup_filename("sparklex-backup-20261219.json").is_ok());
    assert!(prismline_lib::backup_webdav::validate_backup_filename("prismline-backup-20261222.json").is_ok());
    let backup_json = build_backup_bundle(&legacy, false).unwrap();
    let restore_target = base.join("restore-legacy");
    ensure_dirs(&restore_target).unwrap();
    let _ = prismline_lib::backup_webdav::restore_backup_bundle_with_policy(
        &restore_target,
        &backup_json,
        true,
    )
    .unwrap();
    assert_eq!(load_settings(&restore_target).webdav.backup_path, "SparkleX");

    // 3. Deep-link unwrapping accepts prismline://, clash://, mihomo://, and transitional sparklex://
    for scheme in ["prismline", "clash", "mihomo", "sparklex"] {
        let link = format!("{scheme}://install-config?url=https%3A%2F%2Fexample.com%2Fsub.yaml");
        assert_eq!(
            prismline_lib::commands::unwrap_subscription_deep_link(&link).as_deref(),
            Some("https://example.com/sub.yaml"),
            "deep link scheme {scheme}:// should be accepted"
        );
    }

    // 4. Default resolution uses Prismline while env override takes precedence
    let fake_exe = base.join("app-dir");
    fs::create_dir_all(&fake_exe).unwrap();
    let env_dir = base.join("env-dir");
    let (def_dir, def_port) = prismline_lib::storage::resolve_data_dir_with(
        None,
        Some(&fake_exe),
        Some(base.join("local")),
        Some(base.join("home")),
    );
    assert_eq!(def_dir, base.join("local").join("Prismline"));
    assert!(!def_port);
    let (env_resolved, env_port) = prismline_lib::storage::resolve_data_dir_with(
        Some(env_dir.clone()),
        Some(&fake_exe),
        Some(base.join("local")),
        Some(base.join("home")),
    );
    assert_eq!(env_resolved, env_dir);
    assert!(!env_port);
}

#[tokio::test]
async fn it_10_explicit_proxy_probe_from_self_process_routes_through_proxy_in_rule_mode() {
    struct KillOnDrop(std::process::Child);
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let guard = IsolatedHostGuard::new("it10-self-probe-routing");
    let base = guard.base();
    let work_dir = base.join("work");
    fs::create_dir_all(&work_dir).unwrap();

    let node = spawn_socks5_stub().await;
    let echo = spawn_http_echo_server().await;

    let mut used = HashSet::new();
    let mixed_port = alloc_high_port(&used);
    used.insert(mixed_port);
    let ctrl_port = alloc_high_port(&used);

    let mut settings = make_base_settings(mixed_port, ctrl_port, echo.port);
    settings.engine_mode = prismline_lib::models::EngineMode::RuleInject;
    settings.app_split_enabled = true;
    settings.app_split_mode = "auto".to_string();

    let dummy_rules = vec![AppProxyRule {
        id: "r-dummy".into(),
        name: "DummyDirect".into(),
        enabled: true,
        match_kind: MatchKind::ProcessName,
        match_value: "dummy-direct-app.exe".into(),
        target: RouteTarget::Direct,
        ..Default::default()
    }];

    let profile_yaml = format!(
        r#"
proxies:
  - name: "NODE-PROBE"
    type: socks5
    server: 127.0.0.1
    port: {np}
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "NODE-PROBE"
rules:
  - MATCH,PROXY
"#,
        np = node.port
    );

    let empty_rate_ports = HashMap::new();
    let out = build_runtime_yaml_with_extensions(
        Some(&profile_yaml),
        &settings,
        &[],
        &dummy_rules,
        &[],
        &empty_rate_ports,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(
        !out.yaml_text.contains("PROCESS-NAME,prismline.exe,DIRECT"),
        "runtime config must not emit unconditional PROCESS-NAME,prismline.exe,DIRECT"
    );

    // Substitute the current test executable name into the TUN-scoped guard rule to verify
    // real Mihomo accepts `AND,((IN-TYPE,TUN),(PROCESS-NAME,...)),DIRECT` AND still routes
    // explicit mixed-port HTTP proxy requests from THIS process through `MATCH,PROXY`.
    let current_exe_name = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .expect("current test executable name");
    let tun_self_rule = format!(
        "- AND,((IN-TYPE,TUN),(PROCESS-NAME,{})),DIRECT",
        current_exe_name
    );
    let patched_yaml = out.yaml_text.replacen(
        "- DOMAIN,localhost,DIRECT",
        &format!("- DOMAIN,localhost,DIRECT\n{}", tun_self_rule),
        1,
    );
    assert!(
        patched_yaml.contains(&tun_self_rule),
        "failed to inject TUN-scoped self-process rule for test verification"
    );

    let cfg_path = runtime_config_path(base);
    atomic_write_str(&cfg_path, &patched_yaml).unwrap();

    let mihomo_bin = real_mihomo_bin();
    validate_with_mihomo_binary_async(
        PathBuf::from(&mihomo_bin),
        work_dir.clone(),
        cfg_path.clone(),
    )
        .await
        .expect("real mihomo -t should accept TUN-scoped self-process guard rule");

    let child = Command::new(&mihomo_bin)
        .args(["-d"])
        .arg(&work_dir)
        .args(["-f"])
        .arg(&cfg_path)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("failed to spawn isolated mihomo");
    let _child_guard = KillOnDrop(child);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if TcpStream::connect(("127.0.0.1", mixed_port)).await.is_ok() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "isolated mihomo did not start listening on mixed_port {}",
            mixed_port
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{}", mixed_port)).unwrap())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    let probe_url = format!("http://echo.sparklex.test:{}/", echo.port);
    let resp = client
        .get(&probe_url)
        .send()
        .await
        .expect("explicit proxy request via isolated mihomo should succeed");
    assert_eq!(resp.status().as_u16(), 200);
    let body = resp.text().await.unwrap();
    assert_eq!(body, "sparklex-loopback-ok");
    assert!(
        node.hits.load(Ordering::SeqCst) >= 1,
        "expected SOCKS5 proxy stub to be hit in rule mode (got 0 hits — bypassed DIRECT!)"
    );
    assert!(
        echo.hits.load(Ordering::SeqCst) >= 1,
        "expected loopback HTTP echo server to be hit via proxy"
    );
}
