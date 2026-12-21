use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use uuid::Uuid;

use crate::mihomo::{reload_core_config, MihomoManager};
use crate::models::{
    AppProxyRule, AppSettings, ChainedProxyRule, LinkAggregationConfig, OverlayMeshConfig,
    ProxyPoolConfig, UserRuleOverride, WinDivertListenerPlan,
};
use crate::rate_limiter::RateLimitPorts;
use crate::storage::{
    atomic_write_str, ensure_dirs, runtime_backup_path, runtime_config_path,
};
use crate::yaml_engine::{build_runtime_yaml_with_extensions, YamlInspectSummary};

const VALIDATE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct ApplyResult {
    pub summary: YamlInspectSummary,
    pub listener_plans: Vec<WinDivertListenerPlan>,
    pub mux_leg_ports: HashMap<String, u16>,
    pub validated_by_core: bool,
    pub rolled_back: bool,
}

pub fn validate_with_mihomo_binary(
    mihomo_bin: &Path,
    work_dir: &Path,
    candidate_file: &Path,
) -> Result<(), String> {
    validate_with_mihomo_binary_with_timeout(
        mihomo_bin,
        work_dir,
        candidate_file,
        VALIDATE_TIMEOUT,
    )
}

pub fn validate_with_mihomo_binary_with_timeout(
    mihomo_bin: &Path,
    work_dir: &Path,
    candidate_file: &Path,
    timeout: Duration,
) -> Result<(), String> {
    let mut cmd = Command::new(mihomo_bin);
    cmd.arg("-t")
        .arg("-d")
        .arg(work_dir)
        .arg("-f")
        .arg(candidate_file)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("执行 mihomo -t 校验失败: {}", e))?;
    crate::startup::assign_child_to_kill_on_close_job(&child);

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || -> String {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let err_handle = std::thread::spawn(move || -> String {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("Mihomo -t 配置校验超时（已自动终止校验进程）".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("等待 mihomo -t 进程失败: {}", e));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();

    let exit_status = status?;
    if !exit_status.success() {
        return Err(format!(
            "Mihomo 内核配置校验未通过:\n{}\n{}",
            stdout.trim(),
            stderr.trim()
        ));
    }
    Ok(())
}

pub async fn validate_with_mihomo_binary_async(
    mihomo_bin: PathBuf,
    work_dir: PathBuf,
    candidate_file: PathBuf,
) -> Result<(), String> {
    let join_fut = tokio::task::spawn_blocking(move || {
        validate_with_mihomo_binary(&mihomo_bin, &work_dir, &candidate_file)
    });

    match tokio::time::timeout(VALIDATE_TIMEOUT + Duration::from_secs(3), join_fut).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => Err(format!("mihomo -t 校验任务异常: {}", e)),
        Err(_) => Err("mihomo -t 校验任务等待超时".to_string()),
    }
}

pub async fn safe_apply_runtime_config(
    base: &Path,
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    manager: &MihomoManager,
) -> Result<ApplyResult, String> {
    safe_apply_runtime_config_with_overrides(
        base,
        raw_yaml,
        settings,
        chains,
        app_rules,
        &[],
        manager,
    )
    .await
}

pub async fn safe_apply_runtime_config_with_overrides(
    base: &Path,
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    user_rules: &[UserRuleOverride],
    manager: &MihomoManager,
) -> Result<ApplyResult, String> {
    safe_apply_runtime_config_full(
        base,
        raw_yaml,
        settings,
        chains,
        app_rules,
        user_rules,
        &HashMap::new(),
        None,
        manager,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn safe_apply_runtime_config_full(
    base: &Path,
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    user_rules: &[UserRuleOverride],
    rate_bindings: &HashMap<String, RateLimitPorts>,
    pool_cfg: Option<&ProxyPoolConfig>,
    manager: &MihomoManager,
) -> Result<ApplyResult, String> {
    safe_apply_runtime_config_with_extensions(
        base,
        raw_yaml,
        settings,
        chains,
        app_rules,
        user_rules,
        rate_bindings,
        pool_cfg,
        None,
        None,
        manager,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn safe_apply_runtime_config_with_extensions(
    base: &Path,
    raw_yaml: Option<&str>,
    settings: &AppSettings,
    chains: &[ChainedProxyRule],
    app_rules: &[AppProxyRule],
    user_rules: &[UserRuleOverride],
    rate_bindings: &HashMap<String, RateLimitPorts>,
    pool_cfg: Option<&ProxyPoolConfig>,
    mux_cfg: Option<&LinkAggregationConfig>,
    overlay_cfg: Option<&OverlayMeshConfig>,
    manager: &MihomoManager,
) -> Result<ApplyResult, String> {
    let _apply_guard = manager.apply_lock.lock().await;
    ensure_dirs(base)?;
    let synthesized = build_runtime_yaml_with_extensions(
        raw_yaml,
        settings,
        chains,
        app_rules,
        user_rules,
        rate_bindings,
        pool_cfg,
        mux_cfg,
        overlay_cfg,
    )?;

    let runtime_path = runtime_config_path(base);
    let backup_path = runtime_backup_path(base);
    let candidate_path = base
        .join("work")
        .join(format!("candidate-{}.yaml", Uuid::new_v4().simple()));

    atomic_write_str(&candidate_path, &synthesized.yaml_text)?;

    let mut validated_by_core = false;
    if let Some(bin) = MihomoManager::resolve_binary(base, settings.mihomo_path.as_deref()) {
        let res = validate_with_mihomo_binary_async(
            bin,
            base.join("work"),
            candidate_path.clone(),
        )
        .await;
        if let Err(err) = res {
            let _ = fs::remove_file(&candidate_path);
            return Err(err);
        }
        validated_by_core = true;
    }

    let prev_content = fs::read_to_string(&runtime_path).ok();
    if let Some(ref prev) = prev_content {
        let _ = atomic_write_str(&backup_path, prev);
    }

    atomic_write_str(&runtime_path, &synthesized.yaml_text)?;
    let _ = fs::remove_file(&candidate_path);

    let status = manager.status(base, settings);
    if status.running {
        if let Err(reload_err) =
            reload_core_config(&manager.http_client, settings, &runtime_path).await
        {
            if let Some(prev) = prev_content {
                let _ = atomic_write_str(&runtime_path, &prev);
                let _ = reload_core_config(&manager.http_client, settings, &runtime_path).await;
                return Err(format!(
                    "热重载失败，已自动回滚到上一个可用配置（{}）",
                    reload_err
                ));
            }
            return Err(reload_err);
        }
    }

    Ok(ApplyResult {
        summary: synthesized.summary,
        listener_plans: synthesized.listener_plans,
        mux_leg_ports: synthesized.mux_leg_ports,
        validated_by_core,
        rolled_back: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mihomo::test_doubles::{build_mock_mihomo, TempDirGuard};
    use std::sync::Arc;

    #[tokio::test]
    async fn concurrent_safe_apply_is_serialized_and_leaves_clean_yaml() {
        let tmp = std::env::temp_dir().join(format!("sparklex-guard-{}", Uuid::new_v4().simple()));
        ensure_dirs(&tmp).unwrap();
        let _guard = TempDirGuard(tmp.clone());

        let mock_bin = build_mock_mihomo(&tmp, "mock-guard", "v1.19.33-mock", false);

        let manager = Arc::new(MihomoManager::default());
        let mut settings1 = AppSettings::default();
        settings1.mihomo_path = Some(mock_bin.to_string_lossy().to_string());
        settings1.mixed_port = 17891;

        let mut settings2 = settings1.clone();
        settings2.mixed_port = 17892;

        let raw = r#"
proxies:
  - name: "Node-1"
    type: socks5
    server: 127.0.0.1
    port: 1080
proxy-groups:
  - name: "PROXY"
    type: select
    proxies:
      - "Node-1"
rules:
  - MATCH,DIRECT
"#;

        let m1 = Arc::clone(&manager);
        let m2 = Arc::clone(&manager);
        let p1 = tmp.clone();
        let p2 = tmp.clone();
        let r1 = raw.to_string();
        let r2 = raw.to_string();

        let t1 = tokio::spawn(async move {
            safe_apply_runtime_config(&p1, Some(&r1), &settings1, &[], &[], &m1).await
        });
        let t2 = tokio::spawn(async move {
            safe_apply_runtime_config(&p2, Some(&r2), &settings2, &[], &[], &m2).await
        });

        let (res1, res2) = tokio::join!(t1, t2);
        let out1 = res1.unwrap().unwrap();
        let out2 = res2.unwrap().unwrap();
        assert!(out1.validated_by_core);
        assert!(out2.validated_by_core);

        // Resulting runtime-config.yaml must be valid YAML and no leftover candidate-* files
        let rt_text = fs::read_to_string(runtime_config_path(&tmp)).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&rt_text).unwrap();
        let port = parsed
            .as_mapping()
            .unwrap()
            .get(&serde_yaml::Value::String("mixed-port".into()))
            .unwrap()
            .as_u64()
            .unwrap();
        assert!(port == 17891 || port == 17892);

        let leftover_candidates = fs::read_dir(tmp.join("work"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("candidate-"))
            .count();
        assert_eq!(leftover_candidates, 0);
    }

    #[test]
    fn validate_with_mihomo_binary_kills_hung_process_on_timeout() {
        let tmp = std::env::temp_dir().join(format!("sparklex-val-timeout-{}", Uuid::new_v4().simple()));
        ensure_dirs(&tmp).unwrap();
        let _guard = TempDirGuard(tmp.clone());

        let mock_bin = build_mock_mihomo(&tmp, "mock-hang", "v1.19.33-mock", false);
        let candidate = tmp.join("work").join("hang.yaml");
        fs::write(&candidate, "# MOCK_HANG_VALIDATE\nmixed-port: 17890\n").unwrap();

        let err = validate_with_mihomo_binary_with_timeout(
            &mock_bin,
            &tmp.join("work"),
            &candidate,
            Duration::from_millis(250),
        )
        .unwrap_err();
        assert!(err.contains("超时"), "expected timeout error, got: {}", err);
    }
}
