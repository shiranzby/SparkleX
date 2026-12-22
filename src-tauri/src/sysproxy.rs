use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::models::AppSettings;
use crate::storage::{atomic_write_str, read_json_or_default};
use crate::toolbox::{notify_wininet_settings_changed, parse_windows_proxy_server_loopback_http};

pub const SYSTEM_PROXY_LEASE_FILE: &str = "system-proxy-lease.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyLease {
    pub leased_port: u16,
    #[serde(default)]
    pub leased_pac_url: Option<String>,
    pub prev_enable: u32,
    #[serde(default)]
    pub prev_server: Option<String>,
    #[serde(default)]
    pub prev_override: Option<String>,
    #[serde(default)]
    pub prev_auto_config_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemProxyTarget {
    Off,
    Manual { mixed_port: u16 },
    Pac { pac_url: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RegistryProxyState {
    pub enable: u32,
    pub server: Option<String>,
    pub proxy_override: Option<String>,
    pub auto_config_url: Option<String>,
}

pub trait ProxyRegistryOps {
    fn read(&self) -> Result<RegistryProxyState, String>;
    fn write(&self, state: &RegistryProxyState) -> Result<(), String>;
    fn notify(&self);
}

#[cfg(target_os = "windows")]
struct WindowsProxyRegistryOps;

#[cfg(target_os = "windows")]
impl ProxyRegistryOps for WindowsProxyRegistryOps {
    fn read(&self) -> Result<RegistryProxyState, String> {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let key = hkcu
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            .map_err(|e| format!("读取系统代理注册表失败: {}", e))?;
        let enable: u32 = key.get_value("ProxyEnable").unwrap_or(0);
        let server: Option<String> = key
            .get_value::<String, _>("ProxyServer")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let proxy_override: Option<String> = key
            .get_value::<String, _>("ProxyOverride")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let auto_config_url: Option<String> = key
            .get_value::<String, _>("AutoConfigURL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Ok(RegistryProxyState {
            enable,
            server,
            proxy_override,
            auto_config_url,
        })
    }

    fn write(&self, state: &RegistryProxyState) -> Result<(), String> {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            .map_err(|e| format!("打开系统代理注册表失败: {}", e))?;
        key.set_value("ProxyEnable", &state.enable)
            .map_err(|e| format!("写入 ProxyEnable 失败: {}", e))?;
        match state.server.as_deref() {
            Some(srv) if !srv.trim().is_empty() => key
                .set_value("ProxyServer", &srv.trim().to_string())
                .map_err(|e| format!("写入 ProxyServer 失败: {}", e))?,
            _ => match key.delete_value("ProxyServer") {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("删除 ProxyServer 失败: {}", e)),
            },
        }
        match state.proxy_override.as_deref() {
            Some(ovr) if !ovr.trim().is_empty() => key
                .set_value("ProxyOverride", &ovr.trim().to_string())
                .map_err(|e| format!("写入 ProxyOverride 失败: {}", e))?,
            _ => match key.delete_value("ProxyOverride") {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("删除 ProxyOverride 失败: {}", e)),
            },
        }
        match state.auto_config_url.as_deref() {
            Some(pac) if !pac.trim().is_empty() => key
                .set_value("AutoConfigURL", &pac.trim().to_string())
                .map_err(|e| format!("写入 AutoConfigURL 失败: {}", e))?,
            _ => match key.delete_value("AutoConfigURL") {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("删除 AutoConfigURL 失败: {}", e)),
            },
        }
        Ok(())
    }

    fn notify(&self) {
        notify_wininet_settings_changed();
    }
}

fn lease_path(base: &Path) -> PathBuf {
    base.join(SYSTEM_PROXY_LEASE_FILE)
}

fn load_lease(base: &Path) -> Option<SystemProxyLease> {
    let p = lease_path(base);
    if !p.is_file() {
        return None;
    }
    let val: Option<SystemProxyLease> = read_json_or_default(&p);
    val.filter(|l| {
        l.leased_port >= 1024
            || l.leased_pac_url
                .as_deref()
                .is_some_and(|u| !u.trim().is_empty())
    })
}

fn save_lease(base: &Path, lease: &SystemProxyLease) -> Result<(), String> {
    let json = serde_json::to_string_pretty(lease)
        .map_err(|e| format!("序列化系统代理租约失败: {}", e))?;
    atomic_write_str(&lease_path(base), &json)
}

fn remove_lease(base: &Path) {
    let p = lease_path(base);
    if p.is_file() {
        if let Err(e) = fs::remove_file(&p) {
            eprintln!("[Prismline][sysproxy] 移除系统代理租约文件失败 {}: {}", p.display(), e);
        }
    }
}

pub fn clear_lease_locked(base: &Path) {
    if let Ok(_guard) = SYSPROXY_LOCK.lock() {
        remove_lease(base);
    }
}

pub fn with_sysproxy_lock<R>(f: impl FnOnce() -> R) -> Result<R, String> {
    let _guard = SYSPROXY_LOCK
        .lock()
        .map_err(|_| "系统代理锁不可用".to_string())?;
    Ok(f())
}

fn live_points_to_port(live: &RegistryProxyState, port: u16) -> bool {
    live.server
        .as_deref()
        .and_then(parse_windows_proxy_server_loopback_http)
        .map(|(_, p)| p == port)
        .unwrap_or(false)
}

static SYSPROXY_LOCK: Mutex<()> = Mutex::new(());

fn lease_owns_live_state(live: &RegistryProxyState, lease: &SystemProxyLease) -> bool {
    if let Some(ref pac_url) = lease.leased_pac_url {
        live.enable == 0
            && live
                .auto_config_url
                .as_deref()
                .is_some_and(|u| u.trim().eq_ignore_ascii_case(pac_url.trim()))
    } else {
        live.enable != 0
            && live_points_to_port(live, lease.leased_port)
            && live.auto_config_url.is_none()
    }
}

/// Reconciles Windows System Proxy (`Off`, `Manual`, or `Pac`) using a lease file so SparkleX
/// never clobbers an external proxy and cleanly restores all 4 WinINet values on disable or exit.
pub fn reconcile_system_proxy_target_with_ops(
    base: &Path,
    target: SystemProxyTarget,
    ops: &dyn ProxyRegistryOps,
) -> Result<(), String> {
    let existing = load_lease(base);
    let default_override = "localhost;127.*;10.*;172.16.*;192.168.*;<local>".to_string();

    if matches!(target, SystemProxyTarget::Off) {
        let Some(lease) = existing else {
            return Ok(());
        };
        let live = ops.read()?;
        if lease_owns_live_state(&live, &lease) {
            ops.write(&RegistryProxyState {
                enable: lease.prev_enable,
                server: lease.prev_server,
                proxy_override: lease.prev_override,
                auto_config_url: lease.prev_auto_config_url,
            })?;
            ops.notify();
        }
        remove_lease(base);
        return Ok(());
    }

    let live = ops.read()?;
    let (next_port, next_pac_url, desired_reg) = match target {
        SystemProxyTarget::Manual { mixed_port } => {
            let next_override = live
                .proxy_override
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| Some(default_override));
            (
                mixed_port,
                None,
                RegistryProxyState {
                    enable: 1,
                    server: Some(format!("127.0.0.1:{}", mixed_port)),
                    proxy_override: next_override,
                    auto_config_url: None,
                },
            )
        }
        SystemProxyTarget::Pac { pac_url } => {
            let clean = pac_url.trim().to_string();
            (
                0,
                Some(clean.clone()),
                RegistryProxyState {
                    enable: 0,
                    server: live.server.clone(),
                    proxy_override: live.proxy_override.clone(),
                    auto_config_url: Some(clean),
                },
            )
        }
        SystemProxyTarget::Off => unreachable!(),
    };

    let write_with_rollback =
        |prev_lease: Option<&SystemProxyLease>, new_lease: &SystemProxyLease| -> Result<(), String> {
            save_lease(base, new_lease)?;
            if let Err(err) = ops.write(&desired_reg) {
                match prev_lease {
                    Some(prev) => {
                        if let Err(re) = save_lease(base, prev) {
                            eprintln!("[Prismline][sysproxy] 回滚系统代理租约失败: {}", re);
                        }
                    }
                    None => remove_lease(base),
                }
                return Err(err);
            }
            ops.notify();
            Ok(())
        };

    match existing {
        None => {
            let lease = SystemProxyLease {
                leased_port: next_port,
                leased_pac_url: next_pac_url,
                prev_enable: live.enable,
                prev_server: live.server.clone(),
                prev_override: live.proxy_override.clone(),
                prev_auto_config_url: live.auto_config_url.clone(),
            };
            write_with_rollback(None, &lease)?;
        }
        Some(lease) => {
            let owns_live = lease_owns_live_state(&live, &lease);
            if owns_live {
                let mut updated = lease.clone();
                // Transitioning PAC -> Manual: clear AutoConfigURL and apply Manual proxy while keeping original lease snapshot.
                if next_pac_url.is_none() && lease.leased_pac_url.is_some() {
                    updated.leased_port = next_port;
                    updated.leased_pac_url = None;
                    write_with_rollback(Some(&lease), &updated)?;
                // Transitioning Manual -> PAC (or updating PAC URL): restore original server/override while leased.
                } else if next_pac_url.is_some() {
                    let pac_changed = updated.leased_pac_url != next_pac_url;
                    updated.leased_port = 0;
                    updated.leased_pac_url = next_pac_url;
                    if pac_changed {
                        let mut reg = desired_reg.clone();
                        reg.server = lease.prev_server.clone();
                        reg.proxy_override = lease.prev_override.clone();
                        save_lease(base, &updated)?;
                        if let Err(err) = ops.write(&reg) {
                            let _ = save_lease(base, &lease);
                            return Err(err);
                        }
                        ops.notify();
                    }
                } else if updated.leased_port != next_port {
                    updated.leased_port = next_port;
                    updated.leased_pac_url = None;
                    write_with_rollback(Some(&lease), &updated)?;
                }
            } else {
                // External tool superseded or cleared the proxy; snapshot live state anew.
                let fresh_lease = SystemProxyLease {
                    leased_port: next_port,
                    leased_pac_url: next_pac_url,
                    prev_enable: live.enable,
                    prev_server: live.server.clone(),
                    prev_override: live.proxy_override.clone(),
                    prev_auto_config_url: live.auto_config_url.clone(),
                };
                write_with_rollback(Some(&lease), &fresh_lease)?;
            }
        }
    }
    Ok(())
}

/// Legacy manual-proxy helper delegating to `reconcile_system_proxy_target_with_ops`.
pub fn reconcile_system_proxy_with_ops(
    base: &Path,
    want_enabled: bool,
    mixed_port: u16,
    ops: &dyn ProxyRegistryOps,
) -> Result<(), String> {
    let target = if want_enabled {
        SystemProxyTarget::Manual { mixed_port }
    } else {
        SystemProxyTarget::Off
    };
    reconcile_system_proxy_target_with_ops(base, target, ops)
}

/// Applies or restores Windows System Proxy ONLY for the live user `app_data_dir()` when
/// `PRISMLINE_DATA_DIR` / `SPARKLEX_DATA_DIR` is not set, preventing isolated dev/smoke runs from touching HKCU.
pub fn reconcile_system_proxy_if_live_app_dir(
    base: &Path,
    settings: &AppSettings,
    core_running: bool,
) -> Result<(), String> {
    if crate::storage::is_isolated_data_dir(base) || !crate::storage::is_live_app_dir(base) {
        return Ok(());
    }
    let _guard = SYSPROXY_LOCK
        .lock()
        .map_err(|_| "系统代理同步锁不可用".to_string())?;
    let target = if !core_running {
        SystemProxyTarget::Off
    } else {
        match settings.effective_system_proxy_mode() {
            "pac" => SystemProxyTarget::Pac {
                pac_url: crate::pac_server::build_pac_url(settings.pac_port),
            },
            "manual" => SystemProxyTarget::Manual {
                mixed_port: settings.mixed_port,
            },
            _ => SystemProxyTarget::Off,
        }
    };
    #[cfg(target_os = "windows")]
    {
        reconcile_system_proxy_target_with_ops(base, target, &WindowsProxyRegistryOps)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = target;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use uuid::Uuid;

    struct MockRegistry {
        state: RefCell<RegistryProxyState>,
        writes: RefCell<usize>,
        notifies: RefCell<usize>,
    }

    impl MockRegistry {
        fn new(enable: u32, server: Option<&str>, ovr: Option<&str>) -> Self {
            Self {
                state: RefCell::new(RegistryProxyState {
                    enable,
                    server: server.map(ToString::to_string),
                    proxy_override: ovr.map(ToString::to_string),
                    auto_config_url: None,
                }),
                writes: RefCell::new(0),
                notifies: RefCell::new(0),
            }
        }
    }

    impl ProxyRegistryOps for MockRegistry {
        fn read(&self) -> Result<RegistryProxyState, String> {
            Ok(self.state.borrow().clone())
        }
        fn write(&self, state: &RegistryProxyState) -> Result<(), String> {
            *self.state.borrow_mut() = state.clone();
            *self.writes.borrow_mut() += 1;
            Ok(())
        }
        fn notify(&self) {
            *self.notifies.borrow_mut() += 1;
        }
    }

    #[test]
    fn disabled_without_lease_never_touches_external_proxy() {
        let dir = std::env::temp_dir().join(format!("sparklex-sysproxy-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let reg = MockRegistry::new(1, Some("127.0.0.1:7890"), Some("<local>"));

        reconcile_system_proxy_with_ops(&dir, false, 17890, &reg).unwrap();
        assert_eq!(*reg.writes.borrow(), 0);
        assert_eq!(*reg.notifies.borrow(), 0);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:7890"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enable_snapshots_port_update_and_disable_restores_external_proxy() {
        let dir = std::env::temp_dir().join(format!("sparklex-sysproxy-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let reg = MockRegistry::new(1, Some("127.0.0.1:7890"), Some("*.corp.local"));

        reconcile_system_proxy_with_ops(&dir, true, 17890, &reg).unwrap();
        assert_eq!(reg.state.borrow().enable, 1);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:17890"));
        assert!(lease_path(&dir).is_file());

        // Changing mixed_port updates ProxyServer without overwriting the original snapshot.
        reconcile_system_proxy_with_ops(&dir, true, 17895, &reg).unwrap();
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:17895"));

        // Disabling restores the original Sparkle.exe :7890 settings and deletes lease.
        reconcile_system_proxy_with_ops(&dir, false, 17895, &reg).unwrap();
        assert_eq!(reg.state.borrow().enable, 1);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:7890"));
        assert_eq!(
            reg.state.borrow().proxy_override.as_deref(),
            Some("*.corp.local")
        );
        assert!(!lease_path(&dir).is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn external_takeover_during_lease_prevents_clobber_on_disable() {
        let dir = std::env::temp_dir().join(format!("sparklex-sysproxy-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let reg = MockRegistry::new(0, None, None);

        reconcile_system_proxy_with_ops(&dir, true, 17890, &reg).unwrap();
        // Another tool overrides the system proxy while SparkleX is running.
        *reg.state.borrow_mut() = RegistryProxyState {
            enable: 1,
            server: Some("127.0.0.1:7890".into()),
            proxy_override: None,
            auto_config_url: None,
        };
        let writes_before = *reg.writes.borrow();

        reconcile_system_proxy_with_ops(&dir, false, 17890, &reg).unwrap();
        assert_eq!(*reg.writes.borrow(), writes_before);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:7890"));
        assert!(!lease_path(&dir).is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pac_transitions_and_external_pac_takeover_restore_cleanly() {
        let dir = std::env::temp_dir().join(format!("sparklex-sysproxy-pac-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let reg = MockRegistry::new(1, Some("127.0.0.1:7890"), Some("*.corp.local"));
        reg.state.borrow_mut().auto_config_url = Some("http://ext.example/old.pac".into());

        // Off -> PAC snapshots all 4 fields
        reconcile_system_proxy_target_with_ops(
            &dir,
            SystemProxyTarget::Pac {
                pac_url: "http://127.0.0.1:17899/proxy.pac".into(),
            },
            &reg,
        )
        .unwrap();
        assert_eq!(reg.state.borrow().enable, 0);
        assert_eq!(
            reg.state.borrow().auto_config_url.as_deref(),
            Some("http://127.0.0.1:17899/proxy.pac")
        );

        // PAC -> Manual clears AutoConfigURL and sets ProxyServer
        reconcile_system_proxy_target_with_ops(
            &dir,
            SystemProxyTarget::Manual { mixed_port: 17890 },
            &reg,
        )
        .unwrap();
        assert_eq!(reg.state.borrow().enable, 1);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:17890"));
        assert!(reg.state.borrow().auto_config_url.is_none());

        // Manual -> PAC updates AutoConfigURL and restores original server/override while leased
        reconcile_system_proxy_target_with_ops(
            &dir,
            SystemProxyTarget::Pac {
                pac_url: "http://127.0.0.1:17999/proxy.pac".into(),
            },
            &reg,
        )
        .unwrap();
        assert_eq!(
            reg.state.borrow().auto_config_url.as_deref(),
            Some("http://127.0.0.1:17999/proxy.pac")
        );

        // PAC -> Off restores original external ProxyEnable/ProxyServer/ProxyOverride/AutoConfigURL
        reconcile_system_proxy_target_with_ops(&dir, SystemProxyTarget::Off, &reg).unwrap();
        assert_eq!(reg.state.borrow().enable, 1);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:7890"));
        assert_eq!(
            reg.state.borrow().proxy_override.as_deref(),
            Some("*.corp.local")
        );
        assert_eq!(
            reg.state.borrow().auto_config_url.as_deref(),
            Some("http://ext.example/old.pac")
        );
        assert!(!lease_path(&dir).is_file());

        // External PAC takeover blocks restore on Off
        reconcile_system_proxy_target_with_ops(
            &dir,
            SystemProxyTarget::Pac {
                pac_url: "http://127.0.0.1:17899/proxy.pac".into(),
            },
            &reg,
        )
        .unwrap();
        reg.state.borrow_mut().auto_config_url = Some("http://other.example/new.pac".into());
        let writes_before = *reg.writes.borrow();
        reconcile_system_proxy_target_with_ops(&dir, SystemProxyTarget::Off, &reg).unwrap();
        assert_eq!(*reg.writes.borrow(), writes_before);
        assert_eq!(
            reg.state.borrow().auto_config_url.as_deref(),
            Some("http://other.example/new.pac")
        );

        // Cross-mode takeover: PAC lease -> external tool enables manual proxy on :7890 without clearing AutoConfigURL
        reconcile_system_proxy_target_with_ops(
            &dir,
            SystemProxyTarget::Pac {
                pac_url: "http://127.0.0.1:17899/proxy.pac".into(),
            },
            &reg,
        )
        .unwrap();
        reg.state.borrow_mut().enable = 1;
        reg.state.borrow_mut().server = Some("127.0.0.1:7890".into());
        let writes_before2 = *reg.writes.borrow();
        reconcile_system_proxy_target_with_ops(&dir, SystemProxyTarget::Off, &reg).unwrap();
        assert_eq!(*reg.writes.borrow(), writes_before2);
        assert_eq!(reg.state.borrow().enable, 1);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:7890"));

        // Cross-mode takeover: Manual lease -> external GPO sets AutoConfigURL without clearing ProxyEnable/ProxyServer
        reconcile_system_proxy_target_with_ops(
            &dir,
            SystemProxyTarget::Manual { mixed_port: 17890 },
            &reg,
        )
        .unwrap();
        reg.state.borrow_mut().auto_config_url = Some("http://corp.example/gpo.pac".into());
        let writes_before3 = *reg.writes.borrow();
        reconcile_system_proxy_target_with_ops(&dir, SystemProxyTarget::Off, &reg).unwrap();
        assert_eq!(*reg.writes.borrow(), writes_before3);
        assert_eq!(
            reg.state.borrow().auto_config_url.as_deref(),
            Some("http://corp.example/gpo.pac")
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
