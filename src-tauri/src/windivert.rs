use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::models::{WinDivertListenerPlan, WinDivertStatus};

pub struct WinDivertEngine {
    pub running: Mutex<bool>,
    pub active_plans: Mutex<Vec<WinDivertListenerPlan>>,
}

impl Default for WinDivertEngine {
    fn default() -> Self {
        Self {
            running: Mutex::new(false),
            active_plans: Mutex::new(Vec::new()),
        }
    }
}

impl WinDivertEngine {
    pub fn find_driver(base: &Path) -> Option<PathBuf> {
        let candidates = [
            base.join("bin").join("WinDivert64.sys"),
            base.join("bin").join("WinDivert.dll"),
            PathBuf::from("WinDivert64.sys"),
        ];
        candidates.into_iter().find(|p| p.is_file())
    }

    pub fn is_admin() -> bool {
        crate::startup::is_process_elevated()
    }

    pub fn status(&self, base: &Path) -> WinDivertStatus {
        let driver = Self::find_driver(base);
        let driver_present = driver.is_some();
        let is_admin = Self::is_admin();
        let active_plans = self
            .active_plans
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();

        // Driver-level packet forwarding loop is not yet implemented; keep status strictly honest.
        let message = if !driver_present {
            "当前版本使用 Mihomo 原生规则置顶 / 按需 TUN 引擎（WinDivert 驱动层包转发尚未启用，零驱动冲突）".to_string()
        } else {
            "检测到 WinDivert 驱动文件，但当前构建尚未启用驱动级包转发，实际仍由规则置顶 / 按需 TUN 生效".to_string()
        };

        WinDivertStatus {
            available: false,
            running: false,
            is_admin,
            driver_present,
            driver_path: driver.map(|p| p.to_string_lossy().to_string()),
            message,
            active_plans,
        }
    }

    pub fn update_plans(&self, plans: Vec<WinDivertListenerPlan>) {
        if let Ok(mut guard) = self.active_plans.lock() {
            *guard = plans;
        }
    }

    pub fn set_running(&self, _base: &Path, enable: bool) -> Result<WinDivertStatus, String> {
        if enable {
            return Err(
                "WinDivert 驱动层透明包转发尚未启用，请使用「规则置顶注入」或「按需 TUN」模式".to_string(),
            );
        }
        if let Ok(mut guard) = self.running.lock() {
            *guard = false;
        }
        Ok(self.status(_base))
    }
}
