use chrono::Utc;
use prismline_lib::commands::{
    get_proxies_snapshot_in_dir, save_app_rule_in_dir, save_chain_in_dir, save_settings_in_dir,
    AppState,
};
use prismline_lib::config_guard::safe_apply_runtime_config;
use prismline_lib::mihomo::{select_proxy_node, test_proxy_delay};
use prismline_lib::models::{
    AppProxyRule, AppSettings, ChainedProxyRule, EngineMode, MatchKind, ProfileMeta, ProfileStore,
    RouteTarget,
};
use prismline_lib::storage::{
    atomic_write_str, ensure_dirs, load_app_rules, load_chains, load_settings,
    runtime_config_path, safe_profile_yaml_path, save_profile_store, save_settings,
};
use std::collections::HashSet;
use std::fs;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::Duration;
use uuid::Uuid;

fn alloc_high_port(avoid: &HashSet<u16>) -> u16 {
    const RESERVED: &[u16] = &[7890, 7891, 7897, 17890, 17897];
    let seed = (Uuid::new_v4().as_u128() % 15000) as u16;
    for offset in 0..15000u16 {
        let port = 25000 + ((seed + offset) % 15000);
        if RESERVED.contains(&port) || avoid.contains(&port) {
            continue;
        }
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    panic!("无法在 25000..=39999 分配空闲回环端口");
}

fn resolve_test_mihomo_bin() -> String {
    if let Ok(raw) = std::env::var("SPARKLEX_MIHOMO_BIN") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return p.to_string_lossy().to_string();
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let p = PathBuf::from(local).join("SparkleX").join("bin").join("mihomo.exe");
        if p.is_file() {
            return p.to_string_lossy().to_string();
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
    panic!("未找到用于真机冒烟的 mihomo.exe，请设置环境变量 SPARKLEX_MIHOMO_BIN 指向有效内核文件");
}

const SMOKE_PROFILE_YAML: &str = r#"
proxies:
  - name: "HK Edge"
    type: socks5
    server: 127.0.0.1
    port: 19991
  - name: "SG Landing"
    type: socks5
    server: 127.0.0.1
    port: 19992
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "HK Edge"
      - "SG Landing"
  - name: "Z-Group"
    type: select
    proxies:
      - "SG Landing"
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  fake-ip-filter:
    - "*.lan"
  default-nameserver:
    - 8.8.8.8
  fallback:
    - https://dns.google/dns-query
  nameserver-policy:
    "geosite:cn": 114.114.114.114
  nameserver:
    - 8.8.8.8
rules:
  - DOMAIN-SUFFIX,example.com,PROXY
  - MATCH,DIRECT
"#;

struct RealSmokeGuard {
    tmp_dir: PathBuf,
    state: AppState,
}

impl Drop for RealSmokeGuard {
    fn drop(&mut self) {
        self.state.overlay_mesh.stop();
        self.state.multipath_mux.stop();
        self.state.rate_limiter.stop_all();
        self.state.probe_worker.stop();
        let _ = self.state.mihomo.stop();
        let _ = fs::remove_dir_all(&self.tmp_dir);
    }
}

#[tokio::test]
async fn real_mihomo_binary_end_to_end_smoke_with_temp_data_dir() {
    let mihomo_bin = resolve_test_mihomo_bin();

    let tmp_dir =
        std::env::temp_dir().join(format!("sparklex-real-smoke-{}", Uuid::new_v4().simple()));
    let base = tmp_dir.clone();

    let mut used_ports = HashSet::new();
    let mixed_port = alloc_high_port(&used_ports);
    used_ports.insert(mixed_port);
    let ctrl_port_1 = alloc_high_port(&used_ports);
    used_ports.insert(ctrl_port_1);
    let ctrl_port_2 = alloc_high_port(&used_ports);
    used_ports.insert(ctrl_port_2);

    let guard = RealSmokeGuard {
        tmp_dir: tmp_dir.clone(),
        state: AppState::for_dir(&tmp_dir),
    };
    let state = &guard.state;

    ensure_dirs(&base).unwrap();
    let mut settings = AppSettings::default();
    settings.mixed_port = mixed_port;
    settings.controller_port = ctrl_port_1;
    settings.mihomo_path = Some(mihomo_bin);
    save_settings(&base, &settings).unwrap();

    // Seed active subscription profile containing fake-ip & dns overrides
    let pid = "smoke-p1".to_string();
    atomic_write_str(&safe_profile_yaml_path(&base, &pid).unwrap(), SMOKE_PROFILE_YAML).unwrap();
    save_profile_store(
        &base,
        &ProfileStore {
            active_id: Some(pid.clone()),
            profiles: vec![ProfileMeta {
                id: pid,
                name: "Real Smoke Profile".into(),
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
            }],
        },
    )
    .unwrap();

    // 1. Add chain + DIRECT/REJECT app rules -> real mihomo -t validation must pass
    let chain = ChainedProxyRule {
        id: "chain-smoke".into(),
        name: "HK -> SG 链式".into(),
        landing_node: "SG Landing".into(),
        dialer_proxy: "HK Edge".into(),
        enabled: true,
        note: "real smoke".into(),
        ..Default::default()
    };
    save_chain_in_dir(&base, chain, state).await.unwrap();

    let direct_rule = AppProxyRule {
        id: "rule-direct".into(),
        name: "DirectSmokeApp".into(),
        enabled: true,
        match_kind: MatchKind::ProcessName,
        match_value: "smoke-direct.exe".into(),
        exe_path: None,
        icon_data_url: None,
        include_children: false,
        cmdline_pattern: None,
        target: RouteTarget::Direct,
        verified_hits: 0,
        last_exit_ip: None,
        ..Default::default()
    };
    save_app_rule_in_dir(&base, direct_rule, state).await.unwrap();

    let reject_rule = AppProxyRule {
        id: "rule-reject".into(),
        name: "RejectSmokeApp".into(),
        enabled: true,
        match_kind: MatchKind::ProcessName,
        match_value: "smoke-reject.exe".into(),
        exe_path: None,
        icon_data_url: None,
        include_children: false,
        cmdline_pattern: None,
        target: RouteTarget::Reject,
        verified_hits: 0,
        last_exit_ip: None,
        ..Default::default()
    };
    save_app_rule_in_dir(&base, reject_rule, state).await.unwrap();

    // 1b. Verify Round 4 AppSplit (whitelist + allow_quic=false + bypass_tailscale=true + tun.include-process) & UserRuleOverride pass REAL `mihomo -t`
    use prismline_lib::commands::save_user_rules_in_dir;
    use prismline_lib::models::UserRuleOverride;
    let mut r4_settings = settings.clone();
    r4_settings.app_split_enabled = true;
    r4_settings.app_split_mode = "whitelist".into();
    r4_settings.engine_mode = EngineMode::OnDemandTun;
    r4_settings.app_tun_integration = true;
    r4_settings.direct_bypass_lan_targets = vec!["192.168.50.0/24".into()];
    save_settings_in_dir(&base, r4_settings.clone(), state).await.unwrap();
    save_app_rule_in_dir(
        &base,
        AppProxyRule {
            id: "rule-r4-proxied".into(),
            name: "ChromeSmoke".into(),
            enabled: true,
            match_kind: MatchKind::ProcessName,
            match_value: "chrome.exe".into(),
            target: RouteTarget::ProxyGroup { group: "PROXY".into() },
            allow_quic: false,
            bypass_tailscale: true,
            bypass_lan_direct: true,
            ..Default::default()
        },
        state,
    )
    .await
    .unwrap();
    save_app_rule_in_dir(
        &base,
        AppProxyRule {
            id: "rule-r4-exepath".into(),
            name: "CursorSmoke".into(),
            enabled: true,
            match_kind: MatchKind::ExePath,
            match_value: "Cursor.exe".into(),
            exe_path: Some(r"C:\Apps\Cursor\Cursor.exe".into()),
            target: RouteTarget::ProxyGroup { group: "PROXY".into() },
            allow_quic: false,
            bypass_tailscale: true,
            ..Default::default()
        },
        state,
    )
    .await
    .unwrap();
    save_user_rules_in_dir(
        &base,
        vec![UserRuleOverride {
            id: "ur-smoke".into(),
            enabled: true,
            rule_type: "DOMAIN-SUFFIX".into(),
            payload: "claude.ai".into(),
            target: "PROXY".into(),
            no_resolve: false,
            comment: "AI override".into(),
        }],
        state,
    )
    .await
    .unwrap();
    // Restore baseline RuleInject settings for subsequent checks
    save_settings_in_dir(&base, settings.clone(), state).await.unwrap();

    let chains = load_chains(&base);
    let rules = load_app_rules(&base);

    // 2. Verify WinDivert listeners[].proxy = DIRECT / REJECT & cleaned DNS pass REAL `mihomo -t`
    let mut wd_settings = settings.clone();
    wd_settings.engine_mode = EngineMode::WinDivert;
    let wd_apply = safe_apply_runtime_config(
        &base,
        Some(SMOKE_PROFILE_YAML),
        &wd_settings,
        &chains,
        &rules,
        &state.mihomo,
    )
    .await
    .unwrap();
    assert!(wd_apply.validated_by_core, "WinDivert YAML must be validated by real mihomo -t");
    let wd_rt = fs::read_to_string(runtime_config_path(&base)).unwrap();
    assert!(wd_rt.contains("proxy: DIRECT"));
    assert!(wd_rt.contains("proxy: REJECT"));
    assert!(!wd_rt.contains("fake-ip-range"));
    assert!(!wd_rt.contains("nameserver-policy"));

    // 3. Verify OnDemandTun (auto-route, auto-detect-interface, LAN CIDR exclude without hardcoded campus IP) passes REAL `mihomo -t`
    let mut tun_settings = settings.clone();
    tun_settings.engine_mode = EngineMode::OnDemandTun;
    tun_settings.direct_bypass_lan_targets = vec!["192.168.50.0/24".to_string()];
    let tun_apply = safe_apply_runtime_config(
        &base,
        Some(SMOKE_PROFILE_YAML),
        &tun_settings,
        &chains,
        &rules,
        &state.mihomo,
    )
    .await
    .unwrap();
    assert!(tun_apply.validated_by_core, "OnDemandTun YAML must be validated by real mihomo -t");
    let tun_rt = fs::read_to_string(runtime_config_path(&base)).unwrap();
    assert!(tun_rt.contains("auto-route: true"));
    assert!(tun_rt.contains("auto-detect-interface: true"));
    assert!(tun_rt.contains("192.168.50.0/24"));
    assert!(!tun_rt.contains("10.1.1.1/32"));

    // 4. Switch to RuleInject baseline on 17890 / 17897 and verify offline snapshot
    let base_apply = safe_apply_runtime_config(
        &base,
        Some(SMOKE_PROFILE_YAML),
        &settings,
        &chains,
        &rules,
        &state.mihomo,
    )
    .await
    .unwrap();
    assert!(base_apply.validated_by_core);

    let offline_snap = get_proxies_snapshot_in_dir(&base, state).await.unwrap();
    assert!(!offline_snap.core_running);
    let offline_names: Vec<&str> = offline_snap.groups.iter().map(|g| g.name.as_str()).collect();
    assert_eq!(offline_names, vec!["PROXY", "Z-Group", "⛓ 链式代理"]);

    // 5. Start real mihomo.exe on 17890 / 17897 -> probe /version, collect version & logs
    let started = state.mihomo.start_async(&base, &settings).await.unwrap();
    assert!(started.running);
    assert!(started.pid.is_some());
    assert!(
        started.version.as_deref().map(|v| !v.is_empty()).unwrap_or(false),
        "CoreStatus.version must be populated from real /version"
    );
    assert!(base.join("bin").join("mihomo.exe").is_file());

    let logs = state.mihomo.log_buffer.lock().unwrap().clone();
    assert!(
        logs.iter().any(|l| l.contains("Initial configuration") || l.contains("RESTful API")),
        "expected real Mihomo logs in log_buffer, got: {:?}",
        logs
    );

    // 6. Online fetch_proxies preserves group order + %20 select on "⛓ 链式代理" + non-2xx delay error
    let online_snap = get_proxies_snapshot_in_dir(&base, state).await.unwrap();
    assert!(online_snap.core_running);
    let online_names: Vec<&str> = online_snap.groups.iter().map(|g| g.name.as_str()).collect();
    assert_eq!(online_names, vec!["PROXY", "Z-Group", "⛓ 链式代理"]);

    select_proxy_node(
        &state.mihomo.http_client,
        &settings,
        "⛓ 链式代理",
        "HK -> SG 链式",
    )
    .await
    .unwrap();
    select_proxy_node(&state.mihomo.http_client, &settings, "PROXY", "SG Landing")
        .await
        .unwrap();

    let delay_err = test_proxy_delay(&state.mihomo.http_client, &settings, "HK Edge")
        .await
        .unwrap_err();
    assert!(
        delay_err.contains("HTTP"),
        "expected explicit HTTP error for unreachable proxy delay, got: {}",
        delay_err
    );

    // 7. Rejects invalid non-ASCII secret without disturbing live core, then transitions 17897 -> 17898 + secret
    let mut bad_sec = load_settings(&base);
    bad_sec.controller_secret = "中文密钥🔒".to_string();
    assert!(save_settings_in_dir(&base, bad_sec, state).await.is_err());

    let mut updated = load_settings(&base);
    updated.controller_port = ctrl_port_2;
    updated.controller_secret = "sparklex-real-smoke-secret".to_string();
    save_settings_in_dir(&base, updated.clone(), state).await.unwrap();

    let switched = state.mihomo.status(&base, &updated);
    assert!(switched.running);
    assert_eq!(switched.controller_port, ctrl_port_2);
    assert!(switched.version.is_some());
    assert!(
        TcpStream::connect_timeout(
            &format!("127.0.0.1:{}", ctrl_port_1).parse().unwrap(),
            Duration::from_millis(200)
        )
        .is_err(),
        "old controller port must be closed after switch"
    );
    select_proxy_node(
        &state.mihomo.http_client,
        &updated,
        "⛓ 链式代理",
        "HK -> SG 链式",
    )
    .await
    .unwrap();

    // 8. Stop & cleanup verification
    state.mihomo.stop().unwrap();
    let stopped = state.mihomo.status(&base, &updated);
    assert!(!stopped.running);
    assert!(stopped.pid.is_none());
    assert!(stopped.version.is_none());
    assert!(
        TcpStream::connect_timeout(
            &format!("127.0.0.1:{}", ctrl_port_2).parse().unwrap(),
            Duration::from_millis(200)
        )
        .is_err(),
        "controller port must be closed after stop"
    );
    assert!(
        TcpStream::connect_timeout(
            &format!("127.0.0.1:{}", mixed_port).parse().unwrap(),
            Duration::from_millis(200)
        )
        .is_err(),
        "mixed port must be closed after stop"
    );
}

#[tokio::test]
#[ignore]
async fn live_isolated_probe_worker_and_telemetry_verification() {
    use prismline_lib::egress_probe::probe_exit_ip_rich_for_url;
    use prismline_lib::mihomo::fetch_connections_with_totals;
    use prismline_lib::net_monitor::{collect_physical_nic_counters, collect_system_connections_snapshot};
    use prismline_lib::probe_worker::ProbeMihomoWorker;
    use prismline_lib::yaml_engine::build_runtime_yaml;

    let mihomo_bin = resolve_test_mihomo_bin();

    let live_base = PathBuf::from(std::env::var("LOCALAPPDATA").unwrap()).join("SparkleX");
    let live_yaml_path = std::env::var("SPARKLEX_REAL_PROFILE_YAML")
        .map(PathBuf::from)
        .ok()
        .filter(|p| p.is_file())
        .or_else(|| {
            fs::read_dir(live_base.join("profiles"))
                .ok()?
                .flatten()
                .map(|e| e.path())
                .find(|p| p.extension().and_then(|s| s.to_str()) == Some("yaml"))
        })
        .expect("real subscription profile yaml missing");
    let raw_yaml = fs::read_to_string(&live_yaml_path).unwrap();

    // Isolated temp data dir (live %LOCALAPPDATA%\SparkleX is strictly READ-ONLY).
    // Guard is created first so reverse drop order stops worker/core BEFORE deleting temp YAML copies.
    let tmp_dir =
        std::env::temp_dir().join(format!("sparklex-r25-live-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(tmp_dir.join("work")).unwrap();
    let guard = RealSmokeGuard {
        tmp_dir: tmp_dir.clone(),
        state: AppState::default(),
    };
    for geo in ["geoip.metadb", "GeoSite.dat"] {
        let src = live_base.join("work").join(geo);
        if src.is_file() {
            let _ = fs::copy(&src, tmp_dir.join("work").join(geo));
        }
    }

    let mut settings = AppSettings::default();
    settings.mixed_port = 27890;
    settings.controller_port = 27897;
    settings.controller_secret = "r25-isolated-secret".into();
    settings.system_proxy_enabled = false;
    settings.tun_enabled = false;
    settings.mihomo_path = Some(mihomo_bin.clone());

    // 1. Real offline ProbeMihomoWorker against real 76-node / 62-chained-node YAML
    let worker = ProbeMihomoWorker::default();
    let empty_selections = std::collections::HashMap::new();
    let group_delays = worker
        .test_group_delay(&tmp_dir, &settings, &[], &raw_yaml, "Auto", &empty_selections)
        .await
        .expect("ProbeMihomoWorker group delay on real subscription must succeed");
    let ok_nodes: Vec<(&String, &i64)> = group_delays.iter().filter(|(_, &d)| d > 0).collect();
    println!(
        "R25 ProbeMihomoWorker Auto group: total_tested={} ok_count={} sample_ms={:?}",
        group_delays.len(),
        ok_nodes.len(),
        ok_nodes.iter().map(|(_, d)| **d).collect::<Vec<_>>()
    );
    assert!(!group_delays.is_empty(), "group delay map should be non-empty");
    let mut best_healthy_node: Option<String> = None;
    if let Some((best_name, _)) = ok_nodes.iter().min_by_key(|(_, d)| **d) {
        best_healthy_node = Some((*best_name).clone());
        let single_ms = worker
            .test_proxy_delay(&tmp_dir, &settings, &[], &raw_yaml, best_name, &empty_selections)
            .await
            .expect("single node delay on healthy node must succeed");
        println!("R25 Single node delay: {} ms", single_ms);
        assert!(single_ms > 0);

        let ippure = worker
            .probe_node_ippure(
                &tmp_dir,
                &settings,
                &[],
                &raw_yaml,
                "r25-test",
                best_name,
                &empty_selections,
                true,
            )
            .await
            .expect("IPPure probe on healthy node must succeed");
        println!(
            "R25 IPPure probe: has_ip={} country={:?} has_coords={} risk={:?}",
            !ippure.ip.is_empty(),
            ippure.country_code,
            ippure.latitude.is_some() && ippure.longitude.is_some(),
            ippure.risk_score
        );
    }

    // 1b. R36: Chained-proxy (dialer-proxy) verification with active first-hop selection sync / auto-heal
    let topo = prismline_lib::probe_worker::extract_probe_topology_from_yaml(&raw_yaml);
    if !topo.dialer_map.is_empty() {
        let mut pairs: Vec<(String, String)> = topo
            .dialer_map
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        pairs.sort_by(|a, b| a.0.cmp(&b.0));
        let candidates: Vec<(String, String)> = pairs.into_iter().take(4).collect();
        let mut tested_candidates = 0usize;
        let mut first_ok: Option<(String, i64, std::collections::HashMap<String, String>)> = None;
        for (chained_node, dialer_target) in &candidates {
            let mut sel = std::collections::HashMap::new();
            if let Some(ref best_first_hop) = best_healthy_node {
                if let Some(meta) = topo.groups.get(dialer_target) {
                    if meta.group_type.eq_ignore_ascii_case("select")
                        && meta.members.iter().any(|m| m == best_first_hop)
                    {
                        sel.insert(dialer_target.clone(), best_first_hop.clone());
                    }
                }
            }
            tested_candidates += 1;
            if let Ok(ms) = worker
                .test_proxy_delay(&tmp_dir, &settings, &[], &raw_yaml, chained_node, &sel)
                .await
            {
                if ms > 0 {
                    first_ok = Some((chained_node.clone(), ms, sel));
                    break;
                }
            }
        }
        assert!(tested_candidates > 0, "expected at least one chained candidate tested");
        if let Some((chained_node, ms, sel)) = first_ok {
            let chain_ippure = worker
                .probe_node_ippure(
                    &tmp_dir,
                    &settings,
                    &[],
                    &raw_yaml,
                    "r36-chain-test",
                    &chained_node,
                    &sel,
                    true,
                )
                .await;
            let (has_ip, country_code) = match chain_ippure {
                Ok(info) => (!info.ip.is_empty(), info.country_code),
                Err(_) => (false, None),
            };
            println!(
                "R36 Chained-proxy probe: chained_total={} tested_candidates={} first_ok_delay_ms={} ippure_has_ip={} ippure_country_code={:?}",
                topo.dialer_map.len(),
                tested_candidates,
                ms,
                has_ip,
                country_code
            );
        } else {
            println!(
                "R36 Chained-proxy probe: chained_total={} tested_candidates={} first_ok_delay_ms=none (remote endpoints unreachable)",
                topo.dialer_map.len(),
                tested_candidates
            );
        }
    }
    worker.stop();

    // 2. Managed MihomoManager on isolated 27890/27897 proxying real HTTPS + connection telemetry
    let mut managed_settings = settings.clone();
    managed_settings.proxy_mode = "global".into();
    let synth = build_runtime_yaml(Some(&raw_yaml), &managed_settings, &[], &[]).unwrap();
    atomic_write_str(&runtime_config_path(&tmp_dir), &synth.yaml_text).unwrap();
    let status = guard
        .state
        .mihomo
        .start_async(&tmp_dir, &managed_settings)
        .await
        .unwrap();
    assert!(status.running);
    if let Some(ref node) = best_healthy_node {
        select_proxy_node(
            &guard.state.mihomo.http_client,
            &managed_settings,
            "GLOBAL",
            node,
        )
        .await
        .unwrap();
    }
    let proxy_url = "http://127.0.0.1:27890";
    let proxy_exit = probe_exit_ip_rich_for_url(Some(proxy_url), true).await;
    println!(
        "R25 Managed core proxy exit check: has_ip={} country={:?} has_coords={}",
        !proxy_exit.ip.is_empty(),
        proxy_exit.country_code,
        proxy_exit.latitude.is_some() && proxy_exit.longitude.is_some()
    );

    let proxy_client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(proxy_url).unwrap())
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let resp1 = proxy_client
        .get("https://www.gstatic.com/generate_204")
        .send()
        .await
        .unwrap();
    let status1 = resp1.status().as_u16();
    let _body1 = resp1.bytes().await.unwrap_or_default();
    let resp2 = proxy_client
        .get("https://api.github.com")
        .header("User-Agent", "SparkleX-Smoke/0.1")
        .send()
        .await
        .unwrap();
    let status2 = resp2.status().as_u16();
    let _body2 = resp2.bytes().await.unwrap_or_default();
    let snap1 = fetch_connections_with_totals(&guard.state.mihomo.http_client, &managed_settings)
        .await
        .unwrap();
    println!(
        "R25 Managed proxy HTTP {}/{} totals: up={} down={} active_conns={}",
        status1,
        status2,
        snap1.upload_total,
        snap1.download_total,
        snap1.items.len()
    );
    assert!(status1 < 500 && status2 < 500);
    assert!(
        snap1.upload_total > 0 || snap1.download_total > 0,
        "expected non-zero core traffic totals"
    );

    // 3. Real Win32 GetIfTable2 NIC enumeration & SystemConnectionsSnapshot duration/EStats persistence
    let nics = collect_physical_nic_counters();
    println!(
        "R25 GetIfTable2 NICs ({}): {:?}",
        nics.len(),
        nics.iter()
            .map(|n| (n.alias.as_str(), n.is_physical, n.connected, n.rx_bytes > 0 || n.tx_bytes > 0))
            .collect::<Vec<_>>()
    );
    assert!(!nics.is_empty(), "expected at least one network adapter from GetIfTable2");

    let sys1 = collect_system_connections_snapshot(&settings, true);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let sys2 = collect_system_connections_snapshot(&settings, true);
    let shared_id_kept_start = sys1.connections.iter().any(|c1| {
        sys2.connections
            .iter()
            .any(|c2| c2.id == c1.id && c2.start == c1.start)
    });
    let estats_nonzero = sys2.connections.iter().any(|c| c.upload > 0 || c.download > 0);
    println!(
        "R25 SystemConnections: conns1={} conns2={} estats_available={} estats_nonzero={} kept_start={} nic_up_bps={} nic_down_bps={}",
        sys1.connections.len(),
        sys2.connections.len(),
        sys2.estats_available,
        estats_nonzero,
        shared_id_kept_start,
        sys2.nic_up_bps,
        sys2.nic_down_bps
    );
    assert!(shared_id_kept_start, "expected active sys-* socket start timestamp to persist across polls");
    guard.state.mihomo.stop().unwrap();
}

#[tokio::test]
#[ignore]
async fn wave4_live_mux_overlay_and_gemini_smoke() {
    use prismline_lib::config_guard::validate_with_mihomo_binary_async;
    use prismline_lib::egress_probe::resolve_gemini_status_with_egress;
    use prismline_lib::models::{AiServiceCheck, LinkAggregationConfig, LinkAggregationLeg, OverlayMeshConfig};
    use prismline_lib::multipath_mux::MultipathMuxManager;
    use prismline_lib::overlay_mesh::OverlayMeshManager;
    use prismline_lib::yaml_engine::build_runtime_yaml_with_extensions;
    use std::collections::HashMap;

    let mihomo_bin = resolve_test_mihomo_bin();

    let tmp_dir =
        std::env::temp_dir().join(format!("sparklex-r51-w4-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(tmp_dir.join("work")).unwrap();
    let _guard = RealSmokeGuard {
        tmp_dir: tmp_dir.clone(),
        state: AppState::default(),
    };

    // 1. Deterministic Gemini SG fallback
    let mut chk = AiServiceCheck {
        service: "gemini".into(),
        label: "Gemini".into(),
        status: "unknown".into(),
        country_code: None,
        region_inferred: false,
        detail: Some("HTTP 200".into()),
        latency_ms: Some(120),
        icon_url: None,
    };
    resolve_gemini_status_with_egress(&mut chk, Some("SG"));
    assert_eq!(chk.status, "available");
    assert_eq!(chk.country_code.as_deref(), Some("SG"));
    assert!(chk.region_inferred);

    // 2. Real mihomo.exe -t validation for _sx_multipath_mux + _sx_overlay_easytier (Mode B & Mode A)
    let mut settings = AppSettings::default();
    settings.mixed_port = 27890;
    settings.controller_port = 27897;
    settings.tun_enabled = true;
    settings.dns_override_protection = true;
    settings.dns_enhanced_mode = "fake-ip".into();
    settings.custom_nameservers = vec!["223.5.5.5".into()];

    let mux_cfg = LinkAggregationConfig {
        enabled: true,
        listen_port: 27901,
        scheduler: "anti_starvation".into(),
        failover_retries: 2,
        quarantine_secs: 12,
        legs: vec![
            LinkAggregationLeg {
                id: "direct_wlan".into(),
                label: "Direct NIC".into(),
                nic_alias: "WLAN".into(),
                if_index: 1,
                mode: "direct".into(),
                proxy_name: String::new(),
                weight: 10,
                enabled: true,
            },
            LinkAggregationLeg {
                id: "proxy_sg".into(),
                label: "Proxy SG".into(),
                nic_alias: String::new(),
                if_index: 0,
                mode: "proxy".into(),
                proxy_name: "SG Landing".into(),
                weight: 10,
                enabled: true,
            },
        ],
    };

    for (label, mode) in [("mode-b", "external_coexist"), ("mode-a", "single_tun_userspace")] {
        let ov_cfg = OverlayMeshConfig {
            enabled: true,
            mode: mode.into(),
            easytier_socks5_port: 27902,
            ..Default::default()
        };
        let synth = build_runtime_yaml_with_extensions(
            Some(SMOKE_PROFILE_YAML),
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
        let cand = tmp_dir.join("work").join(format!("w4-{}.yaml", label));
        atomic_write_str(&cand, &synth.yaml_text).unwrap();
        validate_with_mihomo_binary_async(
            PathBuf::from(&mihomo_bin),
            tmp_dir.join("work"),
            cand,
        )
        .await
        .unwrap_or_else(|e| panic!("real mihomo -t failed for {}: {}", label, e));
        println!("R51 mihomo -t {} passed: mux_leg_ports={:?}", label, synth.mux_leg_ports);
    }

    // 3. 8-stream MultipathMux loopback selftest
    let st = MultipathMuxManager::default()
        .run_selftest(&LinkAggregationConfig::default())
        .await
        .unwrap();
    assert_eq!(st.total_streams, 8);
    assert_eq!(st.succeeded_streams, 8);
    println!(
        "R51 MultipathMux selftest: {}/{} elapsed={}ms per_leg={:?}",
        st.succeeded_streams, st.total_streams, st.elapsed_ms, st.per_leg_streams
    );

    // 4. Non-destructive OverlayMesh live discovery (must not spawn or touch external daemons)
    let ov_snap = OverlayMeshManager::default().snapshot(&tmp_dir);
    assert!(!ov_snap.managed_easytier_running);
    assert!(ov_snap.cli_preview.contains("--no-tun --socks5"));
    println!(
        "R51 OverlayMesh discovery: et_nics={} ts_nics={} ext_et={} ext_ts={} peers={}",
        ov_snap.detected_easytier_nics.len(),
        ov_snap.detected_tailscale_nics.len(),
        ov_snap.external_easytier_running,
        ov_snap.external_tailscale_running,
        ov_snap.peers.len()
    );
}
