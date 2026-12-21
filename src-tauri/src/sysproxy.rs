use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::models::AppSettings;
use crate::storage::{app_data_dir, atomic_write_str, read_json_or_default};
use crate::toolbox::{notify_wininet_settings_changed, parse_windows_proxy_server_loopback_http};

pub const SYSTEM_PROXY_LEASE_FILE: &str = "system-proxy-lease.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyLease {
    pub leased_port: u16,
    pub prev_enable: u32,
    #[serde(default)]
    pub prev_server: Option<String>,
    #[serde(default)]
    pub prev_override: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RegistryProxyState {
    pub enable: u32,
    pub server: Option<String>,
    pub proxy_override: Option<String>,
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
        Ok(RegistryProxyState {
            enable,
            server,
            proxy_override,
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
    val.filter(|l| l.leased_port >= 1024)
}

fn save_lease(base: &Path, lease: &SystemProxyLease) -> Result<(), String> {
    let json = serde_json::to_string_pretty(lease)
        .map_err(|e| format!("序列化系统代理租约失败: {}", e))?;
    atomic_write_str(&lease_path(base), &json)
}

fn remove_lease(base: &Path) {
    let p = lease_path(base);
    if p.is_file() {
        let _ = fs::remove_file(p);
    }
}

fn live_points_to_port(live: &RegistryProxyState, port: u16) -> bool {
    live.server
        .as_deref()
        .and_then(parse_windows_proxy_server_loopback_http)
        .map(|(_, p)| p == port)
        .unwrap_or(false)
}

static SYSPROXY_LOCK: Mutex<()> = Mutex::new(());

/// Reconciles Windows System Proxy using a lease file so SparkleX never clobbers an external
/// proxy (such as Sparkle.exe :7890) and cleanly restores prior settings when disabled or exited.
pub fn reconcile_system_proxy_with_ops(
    base: &Path,
    want_enabled: bool,
    mixed_port: u16,
    ops: &dyn ProxyRegistryOps,
) -> Result<(), String> {
    let existing = load_lease(base);
    let default_override = "localhost;127.*;10.*;172.16.*;192.168.*;<local>".to_string();
    if want_enabled {
        let live = ops.read()?;
        let target_server = format!("127.0.0.1:{}", mixed_port);
        let next_override = live
            .proxy_override
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some(default_override));
        let write_with_rollback = |prev_lease: Option<&SystemProxyLease>,
                                   new_lease: &SystemProxyLease|
         -> Result<(), String> {
            save_lease(base, new_lease)?;
            if let Err(err) = ops.write(&RegistryProxyState {
                enable: 1,
                server: Some(target_server.clone()),
                proxy_override: next_override.clone(),
            }) {
                match prev_lease {
                    Some(prev) => {
                        let _ = save_lease(base, prev);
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
                    leased_port: mixed_port,
                    prev_enable: live.enable,
                    prev_server: live.server.clone(),
                    prev_override: live.proxy_override.clone(),
                };
                write_with_rollback(None, &lease)?;
            }
            Some(lease) => {
                let owns_live = live.enable != 0 && live_points_to_port(&live, lease.leased_port);
                if owns_live {
                    if lease.leased_port != mixed_port {
                        let mut updated = lease.clone();
                        updated.leased_port = mixed_port;
                        write_with_rollback(Some(&lease), &updated)?;
                    }
                } else {
                    // Another tool superseded the proxy or disabled it while a stale lease existed;
                    // take a fresh snapshot so disabling later restores the current external state.
                    let fresh_lease = SystemProxyLease {
                        leased_port: mixed_port,
                        prev_enable: live.enable,
                        prev_server: live.server.clone(),
                        prev_override: live.proxy_override.clone(),
                    };
                    write_with_rollback(Some(&lease), &fresh_lease)?;
                }
            }
        }
        return Ok(());
    }

    // Desired state is disabled: NEVER touch OS registry without an active SparkleX lease.
    let Some(lease) = existing else {
        return Ok(());
    };
    let live = ops.read()?;
    if live.enable != 0 && live_points_to_port(&live, lease.leased_port) {
        ops.write(&RegistryProxyState {
            enable: lease.prev_enable,
            server: lease.prev_server,
            proxy_override: lease.prev_override,
        })?;
        ops.notify();
    }
    remove_lease(base);
    Ok(())
}

/// Applies or restores Windows System Proxy ONLY for the live user `app_data_dir()` when
/// `SPARKLEX_DATA_DIR` is not set, preventing isolated dev/smoke runs from touching HKCU.
pub fn reconcile_system_proxy_if_live_app_dir(
    base: &Path,
    settings: &AppSettings,
    core_running: bool,
) -> Result<(), String> {
    if crate::storage::is_isolated_data_dir(base) || base != app_data_dir() {
        return Ok(());
    }
    let _guard = SYSPROXY_LOCK
        .lock()
        .map_err(|_| "系统代理同步锁不可用".to_string())?;
    let want = settings.system_proxy_enabled && core_running;
    #[cfg(target_os = "windows")]
    {
        reconcile_system_proxy_with_ops(base, want, settings.mixed_port, &WindowsProxyRegistryOps)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = want;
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
        };
        let writes_before = *reg.writes.borrow();

        reconcile_system_proxy_with_ops(&dir, false, 17890, &reg).unwrap();
        assert_eq!(*reg.writes.borrow(), writes_before);
        assert_eq!(reg.state.borrow().server.as_deref(), Some("127.0.0.1:7890"));
        assert!(!lease_path(&dir).is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
