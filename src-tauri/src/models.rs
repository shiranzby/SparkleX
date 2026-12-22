use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UiMode {
    Simple,
    Advanced,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EngineMode {
    RuleInject,
    WinDivert,
    OnDemandTun,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FontPreference {
    Auto,
    BuiltinHarmony,
    SystemPingFang,
    CustomImported,
    SystemYaHei,
    SystemCustom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FontSettings {
    pub preference: FontPreference,
    pub custom_font_id: Option<String>,
    #[serde(default)]
    pub system_font_family: Option<String>,
    pub font_size: u16,
    pub font_weight: u16,
    pub clear_type_sharp: bool,
}

impl Default for FontSettings {
    fn default() -> Self {
        Self {
            preference: FontPreference::Auto,
            custom_font_id: None,
            system_font_family: None,
            font_size: 14,
            font_weight: 400,
            clear_type_sharp: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfig {
    pub url: String,
    pub username: String,
    pub password: String,
    pub backup_path: String,
}

impl Default for WebDavConfig {
    fn default() -> Self {
        Self {
            url: "https://dav.jianguoyun.com/dav/".to_string(),
            username: String::new(),
            password: String::new(),
            backup_path: "Prismline".to_string(),
        }
    }
}

fn default_accent_color() -> String {
    "#006FEE".to_string()
}

fn default_sidebar_style() -> String {
    "solid".to_string()
}

fn default_sidebar_width() -> u16 {
    228
}

fn default_geodata_loader() -> String {
    "standard".to_string()
}

fn default_geo_update_interval_hours() -> u16 {
    24
}

fn default_nav_order() -> Vec<String> {
    vec![
        "dashboard",
        "proxies",
        "node_monitor",
        "chains",
        "proxy_pool",
        "link_aggregation",
        "overlay_mesh",
        "apps",
        "profiles",
        "connections",
        "traffic",
        "rules",
        "resources",
        "toolbox",
        "logs",
        "settings",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn default_dashboard_widgets() -> Vec<String> {
    vec![
        "route_entry",
        "core_guard",
        "live_status",
        "egress_ai",
        "proxy_quick_switch",
        "quick_metrics",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

pub fn default_dashboard_subfields() -> Vec<String> {
    vec![
        "route_mode",
        "route_group_node",
        "route_profile",
        "route_mixed_port",
        "guard_engine",
        "guard_ipv6",
        "guard_dns",
        "egress_ip_geo",
        "egress_risk_tags",
        "egress_purity_map",
        "egress_ai_badges",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

pub fn default_profile_card_fields() -> Vec<String> {
    // By user request (#5), `url` and `counts` are hidden by default.
    vec![
        "name",
        "updateBtn",
        "deleteBtn",
        "moreMenu",
        "trafficText",
        "updatedAt",
        "progressBar",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

pub fn default_traffic_widgets() -> Vec<String> {
    vec!["summary_cards", "trend_chart", "breakdown_table"]
        .into_iter()
        .map(String::from)
        .collect()
}

pub fn default_toolbox_widgets() -> Vec<String> {
    vec![
        "env_audit",
        "exit_matrix",
        "dns_latency",
        "deep_probes",
        "terminal_proxy",
        "kernel_maintenance",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn default_layout_schema_version() -> u8 {
    4
}

fn default_wallpaper_mode() -> String {
    "none".to_string()
}

fn default_wallpaper_preset() -> String {
    "aurora".to_string()
}

fn default_wallpaper_opacity() -> u8 {
    18
}

fn default_wallpaper_blur() -> u8 {
    12
}

fn default_card_opacity() -> u8 {
    100
}

fn default_card_blur() -> u8 {
    0
}

fn default_shell_opacity() -> u8 {
    92
}

fn default_scale_pct() -> u16 {
    100
}

fn default_telemetry_interval_ms() -> u64 {
    1000
}

fn default_proxy_sort_mode() -> String {
    "default".to_string()
}

fn default_proxy_card_density() -> String {
    "standard".to_string()
}

pub const PROXY_NODE_ABOVE_PURITY_IDS: [&str; 8] = [
    "title",
    "delay",
    "protocol",
    "risk",
    "location",
    "ip",
    "asn",
    "tags",
];

fn default_proxy_card_left() -> Vec<String> {
    vec!["title", "protocol", "location", "ip", "asn"]
        .into_iter()
        .map(String::from)
        .collect()
}

fn default_proxy_card_right() -> Vec<String> {
    vec!["delay", "risk", "tags"]
        .into_iter()
        .map(String::from)
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyNodeCardLayout {
    #[serde(default)]
    pub left: Vec<String>,
    #[serde(default)]
    pub right: Vec<String>,
    #[serde(default)]
    pub hidden: Vec<String>,
    #[serde(default = "default_true")]
    pub show_purity: bool,
}

impl Default for ProxyNodeCardLayout {
    fn default() -> Self {
        Self {
            left: default_proxy_card_left(),
            right: default_proxy_card_right(),
            hidden: Vec::new(),
            show_purity: true,
        }
    }
}

impl ProxyNodeCardLayout {
    pub fn from_legacy_fields(fields: &[String]) -> Self {
        let legacy_set: std::collections::HashSet<&str> =
            fields.iter().map(|s| s.as_str()).collect();
        let legacy_above = ["protocol", "delay", "ip", "asn", "risk", "tags"];
        let hidden: Vec<String> = legacy_above
            .iter()
            .filter(|id| !legacy_set.contains(**id))
            .map(|id| (*id).to_string())
            .collect();
        let left: Vec<String> = default_proxy_card_left()
            .into_iter()
            .filter(|id| !hidden.contains(id))
            .collect();
        let right: Vec<String> = default_proxy_card_right()
            .into_iter()
            .filter(|id| !hidden.contains(id))
            .collect();
        let mut out = Self {
            left,
            right,
            hidden,
            show_purity: legacy_set.contains("purity"),
        };
        out.normalize();
        out
    }

    pub fn normalize(&mut self) {
        let mut seen = std::collections::HashSet::with_capacity(PROXY_NODE_ABOVE_PURITY_IDS.len());
        let filter_col = |col: &mut Vec<String>, seen: &mut std::collections::HashSet<String>| {
            col.retain(|id| {
                PROXY_NODE_ABOVE_PURITY_IDS.contains(&id.as_str()) && seen.insert(id.clone())
            });
        };
        filter_col(&mut self.left, &mut seen);
        filter_col(&mut self.right, &mut seen);
        filter_col(&mut self.hidden, &mut seen);
        for id in default_proxy_card_left() {
            if seen.insert(id.clone()) {
                self.left.push(id);
            }
        }
        for id in default_proxy_card_right() {
            if seen.insert(id.clone()) {
                self.right.push(id);
            }
        }
    }
}

pub fn default_proxy_node_fields() -> Vec<String> {
    vec![
        "protocol",
        "delay",
        "ip",
        "asn",
        "risk",
        "tags",
        "purity",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn default_delay_test_timeout_ms() -> u32 {
    5000
}

fn default_delay_test_concurrency() -> u8 {
    8
}

fn default_connection_header_metrics() -> Vec<String> {
    vec![
        "relay", "nat", "jobs", "proxied", "blocked", "active", "speed", "total",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn default_connection_visible_fields() -> Vec<String> {
    vec![
        "icon",
        "source",
        "destination",
        "interface",
        "protocol",
        "chain",
        "speed",
        "traffic",
        "duration",
        "dns",
        "sni",
        "process",
        "rule",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn default_connection_layout() -> String {
    "card".to_string()
}

fn default_log_level() -> String {
    "info".to_string()
}

fn default_find_process_mode() -> String {
    "always".to_string()
}

fn default_tun_stack() -> String {
    "mixed".to_string()
}

fn default_tun_mtu() -> u16 {
    1500
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomServiceProbe {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub icon_url: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
}

pub fn default_dashboard_probe_ids() -> Vec<String> {
    vec!["chatgpt", "claude", "gemini"]
        .into_iter()
        .map(String::from)
        .collect()
}

pub fn default_toolbox_probe_ids() -> Vec<String> {
    vec![
        "baidu",
        "google",
        "gemini",
        "claude",
        "cursor",
        "github",
        "chatgpt",
        "cloudflare",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn default_app_split_mode() -> String {
    "auto".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedCustomization {
    #[serde(default = "default_accent_color")]
    pub accent_color: String,
    #[serde(default = "default_sidebar_style")]
    pub sidebar_style: String,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u16,
    #[serde(default = "default_nav_order")]
    pub nav_order: Vec<String>,
    #[serde(default)]
    pub hidden_nav_items: Vec<String>,
    #[serde(default = "default_true")]
    pub show_sidebar_status_card: bool,
    #[serde(default = "default_dashboard_widgets")]
    pub dashboard_widgets: Vec<String>,
    #[serde(default = "default_dashboard_subfields")]
    pub dashboard_subfields: Vec<String>,
    #[serde(default)]
    pub dashboard_quick_group: String,
    #[serde(default = "default_profile_card_fields")]
    pub profile_card_fields: Vec<String>,
    #[serde(default = "default_traffic_widgets")]
    pub traffic_widgets: Vec<String>,
    #[serde(default = "default_toolbox_widgets")]
    pub toolbox_widgets: Vec<String>,
    #[serde(default)]
    pub layout_schema_version: u8,
    #[serde(default = "default_telemetry_interval_ms")]
    pub telemetry_interval_ms: u64,
    #[serde(default)]
    pub proxy_columns: u8,
    #[serde(default = "default_proxy_sort_mode")]
    pub proxy_sort_mode: String,
    #[serde(default = "default_proxy_card_density")]
    pub proxy_card_density: String,
    #[serde(default = "default_proxy_node_fields")]
    pub proxy_node_fields: Vec<String>,
    #[serde(default)]
    pub proxy_node_layout: Option<ProxyNodeCardLayout>,
    #[serde(default = "default_true")]
    pub auto_probe_on_hover: bool,
    #[serde(default)]
    pub auto_close_connections_on_switch: bool,
    #[serde(default = "default_delay_test_timeout_ms")]
    pub delay_test_timeout_ms: u32,
    #[serde(default = "default_delay_test_concurrency")]
    pub delay_test_concurrency: u8,
    #[serde(default = "default_connection_header_metrics")]
    pub connection_header_metrics: Vec<String>,
    #[serde(default = "default_connection_visible_fields")]
    pub connection_visible_fields: Vec<String>,
    #[serde(default = "default_connection_layout")]
    pub connection_layout: String,
    #[serde(default)]
    pub allow_lan: bool,
    #[serde(default)]
    pub ipv6: bool,
    #[serde(default = "default_log_level")]
    pub log_level: String,
    #[serde(default = "default_find_process_mode")]
    pub find_process_mode: String,
    #[serde(default = "default_true")]
    pub unified_delay: bool,
    #[serde(default = "default_true")]
    pub tcp_concurrent: bool,
    #[serde(default = "default_true")]
    pub sniffer_enabled: bool,
    #[serde(default = "default_tun_stack")]
    pub tun_stack: String,
    #[serde(default = "default_tun_mtu")]
    pub tun_mtu: u16,
    #[serde(default = "default_true")]
    pub tun_strict_route: bool,
    #[serde(default)]
    pub custom_css: String,
    #[serde(default = "default_scale_pct")]
    pub ui_scale_pct: u16,
    #[serde(default = "default_scale_pct")]
    pub font_scale_pct: u16,
    #[serde(default)]
    pub proxy_group_order: Vec<String>,
    #[serde(default)]
    pub hidden_proxy_groups: Vec<String>,
    #[serde(default)]
    pub hidden_proxy_nodes: HashMap<String, Vec<String>>,
    #[serde(default = "default_wallpaper_mode")]
    pub wallpaper_mode: String,
    #[serde(default = "default_wallpaper_preset")]
    pub wallpaper_preset: String,
    #[serde(default)]
    pub wallpaper_data_path: Option<String>,
    #[serde(default = "default_wallpaper_opacity")]
    pub wallpaper_opacity_pct: u8,
    #[serde(default = "default_wallpaper_blur")]
    pub wallpaper_blur_px: u8,
    #[serde(default = "default_card_opacity")]
    pub card_opacity_pct: u8,
    #[serde(default = "default_card_blur")]
    pub card_blur_px: u8,
    #[serde(default = "default_shell_opacity")]
    pub shell_opacity_pct: u8,
    #[serde(default = "default_dashboard_probe_ids")]
    pub dashboard_probe_ids: Vec<String>,
    #[serde(default = "default_toolbox_probe_ids")]
    pub toolbox_probe_ids: Vec<String>,
    #[serde(default)]
    pub custom_service_probes: Vec<CustomServiceProbe>,
    #[serde(default)]
    pub onboarding_dismissed: bool,
    #[serde(default)]
    pub geodata_mode: bool,
    #[serde(default = "default_geodata_loader")]
    pub geodata_loader: String,
    #[serde(default)]
    pub geo_auto_update: bool,
    #[serde(default = "default_geo_update_interval_hours")]
    pub geo_update_interval_hours: u16,
    #[serde(default)]
    pub geox_geoip_url: String,
    #[serde(default)]
    pub geox_geosite_url: String,
    #[serde(default)]
    pub geox_mmdb_url: String,
    #[serde(default)]
    pub geox_asn_url: String,
}

impl Default for AdvancedCustomization {
    fn default() -> Self {
        Self {
            accent_color: default_accent_color(),
            sidebar_style: default_sidebar_style(),
            sidebar_width: default_sidebar_width(),
            nav_order: default_nav_order(),
            hidden_nav_items: Vec::new(),
            show_sidebar_status_card: true,
            dashboard_widgets: default_dashboard_widgets(),
            dashboard_subfields: default_dashboard_subfields(),
            dashboard_quick_group: String::new(),
            profile_card_fields: default_profile_card_fields(),
            traffic_widgets: default_traffic_widgets(),
            toolbox_widgets: default_toolbox_widgets(),
            layout_schema_version: default_layout_schema_version(),
            telemetry_interval_ms: default_telemetry_interval_ms(),
            proxy_columns: 0,
            proxy_sort_mode: default_proxy_sort_mode(),
            proxy_card_density: default_proxy_card_density(),
            proxy_node_fields: default_proxy_node_fields(),
            proxy_node_layout: Some(ProxyNodeCardLayout::default()),
            auto_probe_on_hover: true,
            auto_close_connections_on_switch: false,
            delay_test_timeout_ms: default_delay_test_timeout_ms(),
            delay_test_concurrency: default_delay_test_concurrency(),
            connection_header_metrics: default_connection_header_metrics(),
            connection_visible_fields: default_connection_visible_fields(),
            connection_layout: default_connection_layout(),
            allow_lan: false,
            ipv6: false,
            log_level: default_log_level(),
            find_process_mode: default_find_process_mode(),
            unified_delay: true,
            tcp_concurrent: true,
            sniffer_enabled: true,
            tun_stack: default_tun_stack(),
            tun_mtu: default_tun_mtu(),
            tun_strict_route: true,
            custom_css: String::new(),
            ui_scale_pct: default_scale_pct(),
            font_scale_pct: default_scale_pct(),
            proxy_group_order: Vec::new(),
            hidden_proxy_groups: Vec::new(),
            hidden_proxy_nodes: HashMap::new(),
            wallpaper_mode: default_wallpaper_mode(),
            wallpaper_preset: default_wallpaper_preset(),
            wallpaper_data_path: None,
            wallpaper_opacity_pct: default_wallpaper_opacity(),
            wallpaper_blur_px: default_wallpaper_blur(),
            card_opacity_pct: default_card_opacity(),
            card_blur_px: default_card_blur(),
            shell_opacity_pct: default_shell_opacity(),
            dashboard_probe_ids: default_dashboard_probe_ids(),
            toolbox_probe_ids: default_toolbox_probe_ids(),
            custom_service_probes: Vec::new(),
            onboarding_dismissed: false,
            geodata_mode: false,
            geodata_loader: default_geodata_loader(),
            geo_auto_update: false,
            geo_update_interval_hours: default_geo_update_interval_hours(),
            geox_geoip_url: String::new(),
            geox_geosite_url: String::new(),
            geox_mmdb_url: String::new(),
            geox_asn_url: String::new(),
        }
    }
}

impl AdvancedCustomization {
    fn dedup_preserve_order(list: &mut Vec<String>) {
        let mut seen = std::collections::HashSet::with_capacity(list.len());
        list.retain(|item| seen.insert(item.clone()));
    }

    pub fn normalize(&mut self) {
        let defaults = default_nav_order();
        let known: std::collections::HashSet<&str> = defaults.iter().map(|s| s.as_str()).collect();
        let mut next_nav: Vec<String> = Vec::with_capacity(defaults.len());
        for item in &self.nav_order {
            if known.contains(item.as_str()) && !next_nav.contains(item) {
                next_nav.push(item.clone());
            }
        }
        if !next_nav.iter().any(|x| x == "chains") {
            if let Some(pos) = next_nav.iter().position(|x| x == "proxies") {
                next_nav.insert(pos + 1, "chains".to_string());
            }
        }
        for item in &defaults {
            if !next_nav.contains(item) {
                next_nav.push(item.clone());
            }
        }
        self.nav_order = next_nav;
        self.hidden_nav_items
            .retain(|x| known.contains(x.as_str()) && x != "settings");
        Self::dedup_preserve_order(&mut self.hidden_nav_items);
        Self::dedup_preserve_order(&mut self.dashboard_widgets);
        Self::dedup_preserve_order(&mut self.dashboard_subfields);
        self.dashboard_quick_group = self.dashboard_quick_group.trim().to_string();
        Self::dedup_preserve_order(&mut self.profile_card_fields);
        Self::dedup_preserve_order(&mut self.traffic_widgets);
        Self::dedup_preserve_order(&mut self.toolbox_widgets);
        self.proxy_node_fields.retain(|f| {
            matches!(
                f.as_str(),
                "title" | "protocol" | "delay" | "location" | "ip" | "asn" | "risk" | "tags" | "purity"
            )
        });
        Self::dedup_preserve_order(&mut self.proxy_node_fields);
        match self.proxy_node_layout.as_mut() {
            Some(layout) => layout.normalize(),
            None => {
                self.proxy_node_layout = Some(ProxyNodeCardLayout::from_legacy_fields(
                    &self.proxy_node_fields,
                ));
            }
        }

        if self.layout_schema_version < 1 {
            if !self.dashboard_widgets.iter().any(|x| x == "proxy_quick_switch") {
                if let Some(pos) = self
                    .dashboard_widgets
                    .iter()
                    .position(|x| x == "quick_metrics")
                {
                    self.dashboard_widgets
                        .insert(pos, "proxy_quick_switch".to_string());
                } else {
                    self.dashboard_widgets.push("proxy_quick_switch".to_string());
                }
            }
            self.layout_schema_version = 1;
        }
        if self.layout_schema_version < 2 {
            if !self.dashboard_subfields.iter().any(|x| x == "egress_purity_map") {
                if let Some(pos) = self
                    .dashboard_subfields
                    .iter()
                    .position(|x| x == "egress_ai_badges")
                {
                    self.dashboard_subfields
                        .insert(pos, "egress_purity_map".to_string());
                } else {
                    self.dashboard_subfields
                        .push("egress_purity_map".to_string());
                }
            }
            self.layout_schema_version = 2;
        }
        let clamp_scale = |v: u16| if v == 0 { 100 } else { v.clamp(85, 135) };
        self.ui_scale_pct = clamp_scale(self.ui_scale_pct);
        self.font_scale_pct = clamp_scale(self.font_scale_pct);

        if self.toolbox_widgets.iter().any(|x| x == "terminal_kernel") {
            let mut migrated = Vec::with_capacity(self.toolbox_widgets.len() + 1);
            for w in &self.toolbox_widgets {
                if w == "terminal_kernel" {
                    if !migrated.iter().any(|x| x == "terminal_proxy") {
                        migrated.push("terminal_proxy".to_string());
                    }
                    if !migrated.iter().any(|x| x == "kernel_maintenance") {
                        migrated.push("kernel_maintenance".to_string());
                    }
                } else {
                    migrated.push(w.clone());
                }
            }
            self.toolbox_widgets = migrated;
        }
        Self::dedup_preserve_order(&mut self.toolbox_widgets);
        if self.layout_schema_version < 4 {
            if !self.nav_order.iter().any(|x| x == "proxy_pool") {
                if let Some(pos) = self.nav_order.iter().position(|x| x == "chains") {
                    self.nav_order.insert(pos + 1, "proxy_pool".to_string());
                } else {
                    self.nav_order.push("proxy_pool".to_string());
                }
            }
            self.layout_schema_version = 4;
        }
        if !self.nav_order.iter().any(|x| x == "node_monitor") {
            if let Some(pos) = self.nav_order.iter().position(|x| x == "proxies") {
                self.nav_order.insert(pos + 1, "node_monitor".to_string());
            } else {
                self.nav_order.push("node_monitor".to_string());
            }
        }
        if !self.nav_order.iter().any(|x| x == "link_aggregation") {
            if let Some(pos) = self.nav_order.iter().position(|x| x == "proxy_pool") {
                self.nav_order.insert(pos + 1, "link_aggregation".to_string());
            } else {
                self.nav_order.push("link_aggregation".to_string());
            }
        }
        if !self.nav_order.iter().any(|x| x == "overlay_mesh") {
            if let Some(pos) = self.nav_order.iter().position(|x| x == "link_aggregation") {
                self.nav_order.insert(pos + 1, "overlay_mesh".to_string());
            } else {
                self.nav_order.push("overlay_mesh".to_string());
            }
        }
        if !self.nav_order.iter().any(|x| x == "resources") {
            if let Some(pos) = self.nav_order.iter().position(|x| x == "rules") {
                self.nav_order.insert(pos + 1, "resources".to_string());
            } else {
                self.nav_order.push("resources".to_string());
            }
        }
        Self::dedup_preserve_order(&mut self.nav_order);
        Self::dedup_preserve_order(&mut self.proxy_group_order);
        Self::dedup_preserve_order(&mut self.hidden_proxy_groups);
        for nodes in self.hidden_proxy_nodes.values_mut() {
            Self::dedup_preserve_order(nodes);
        }
        self.hidden_proxy_nodes.retain(|k, v| !k.trim().is_empty() && !v.is_empty());
        if !matches!(self.wallpaper_mode.as_str(), "none" | "preset" | "custom") {
            self.wallpaper_mode = default_wallpaper_mode();
        }
        if !matches!(self.wallpaper_preset.as_str(), "aurora" | "mist" | "sunset" | "grid") {
            self.wallpaper_preset = default_wallpaper_preset();
        }
        self.wallpaper_opacity_pct = self.wallpaper_opacity_pct.min(100);
        self.wallpaper_blur_px = self.wallpaper_blur_px.min(100);
        self.card_opacity_pct = self.card_opacity_pct.min(100);
        self.card_blur_px = self.card_blur_px.min(100);
        self.shell_opacity_pct = self.shell_opacity_pct.min(100);
        Self::dedup_preserve_order(&mut self.dashboard_probe_ids);
        Self::dedup_preserve_order(&mut self.toolbox_probe_ids);
        self.dashboard_probe_ids
            .retain(|id| !id.trim().is_empty() && id.len() <= 80);
        self.toolbox_probe_ids
            .retain(|id| !id.trim().is_empty() && id.len() <= 80);
        let mut seen_custom = std::collections::HashSet::new();
        self.custom_service_probes.retain_mut(|p| {
            p.id = p.id.trim().to_string();
            p.name = p.name.trim().to_string();
            p.url = p.url.trim().to_string();
            if p.id.is_empty() || p.name.is_empty() || p.url.is_empty() {
                return false;
            }
            let valid_url = match crate::egress_probe::validate_custom_probe_url(&p.url) {
                Ok(u) => u,
                Err(_) => return false,
            };
            if !seen_custom.insert(p.id.clone()) {
                return false;
            }
            p.url = valid_url;
            if let Some(ref ic) = p.icon_url {
                let ic_trim = ic.trim();
                p.icon_url = crate::egress_probe::validate_custom_probe_url(ic_trim).ok();
            }
            true
        });
        if self.custom_service_probes.len() > 40 {
            self.custom_service_probes.truncate(40);
        }
        self.geodata_loader = if self.geodata_loader.trim().eq_ignore_ascii_case("memconservative") {
            "memconservative".to_string()
        } else {
            "standard".to_string()
        };
        self.geo_update_interval_hours = if self.geo_update_interval_hours == 0 {
            24
        } else {
            self.geo_update_interval_hours.clamp(1, 720)
        };
        self.geox_geoip_url = self.geox_geoip_url.trim().to_string();
        self.geox_geosite_url = self.geox_geosite_url.trim().to_string();
        self.geox_mmdb_url = self.geox_mmdb_url.trim().to_string();
        self.geox_asn_url = self.geox_asn_url.trim().to_string();
    }
}

fn default_pac_port() -> u16 {
    crate::pac_server::DEFAULT_PAC_PORT
}

fn default_pac_custom_bypass() -> Vec<String> {
    crate::pac_server::default_pac_bypass_list()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct HotkeyConfig {
    pub toggle_window: String,
    pub cycle_sysproxy: String,
    pub toggle_tun: String,
    pub cycle_proxy_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub ui_mode: UiMode,
    pub skin: String,
    pub brand_name: String,
    pub brand_subtitle: String,
    pub mixed_port: u16,
    pub controller_port: u16,
    pub controller_secret: String,
    pub proxy_mode: String,
    pub dns_enhanced_mode: String,
    pub dns_override_protection: bool,
    pub custom_nameservers: Vec<String>,
    pub engine_mode: EngineMode,
    pub system_proxy_enabled: bool,
    #[serde(default)]
    pub system_proxy_mode: String,
    #[serde(default = "default_pac_port")]
    pub pac_port: u16,
    #[serde(default = "default_pac_custom_bypass")]
    pub pac_custom_bypass: Vec<String>,
    pub tun_enabled: bool,
    pub mihomo_path: Option<String>,
    pub font: FontSettings,
    pub webdav: WebDavConfig,
    pub delay_test_url: String,
    #[serde(default)]
    pub advanced: AdvancedCustomization,
    #[serde(default = "default_true")]
    pub app_split_enabled: bool,
    #[serde(default = "default_app_split_mode")]
    pub app_split_mode: String,
    #[serde(default)]
    pub app_default_proxy_group: String,
    #[serde(default)]
    pub app_tun_integration: bool,
    #[serde(default)]
    pub direct_bypass_lan_targets: Vec<String>,
    #[serde(default = "default_true")]
    pub direct_bypass_exclude_gateway: bool,
    #[serde(default)]
    pub launch_at_login: bool,
    #[serde(default)]
    pub start_minimized: bool,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default = "default_true")]
    pub auto_start_core: bool,
    #[serde(default)]
    pub hotkeys: HotkeyConfig,
    #[serde(default)]
    pub floating_widget_enabled: bool,
    #[serde(default)]
    pub floating_widget_x: Option<i32>,
    #[serde(default)]
    pub floating_widget_y: Option<i32>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            ui_mode: UiMode::Simple,
            skin: "sparkle".to_string(),
            brand_name: "Prismline".to_string(),
            brand_subtitle: "按应用分流 · 链式代理 · 自愈工作台".to_string(),
            mixed_port: 17890,
            controller_port: 17897,
            controller_secret: String::new(),
            proxy_mode: "rule".to_string(),
            dns_enhanced_mode: "redir-host".to_string(),
            dns_override_protection: true,
            custom_nameservers: vec!["223.5.5.5".to_string(), "119.29.29.29".to_string()],
            engine_mode: EngineMode::RuleInject,
            system_proxy_enabled: false,
            system_proxy_mode: "off".to_string(),
            pac_port: default_pac_port(),
            pac_custom_bypass: default_pac_custom_bypass(),
            tun_enabled: false,
            mihomo_path: None,
            font: FontSettings::default(),
            webdav: WebDavConfig::default(),
            delay_test_url: "https://www.gstatic.com/generate_204".to_string(),
            advanced: AdvancedCustomization::default(),
            app_split_enabled: true,
            app_split_mode: default_app_split_mode(),
            app_default_proxy_group: String::new(),
            app_tun_integration: false,
            direct_bypass_lan_targets: Vec::new(),
            direct_bypass_exclude_gateway: true,
            launch_at_login: false,
            start_minimized: false,
            close_to_tray: true,
            auto_start_core: true,
            hotkeys: HotkeyConfig::default(),
            floating_widget_enabled: false,
            floating_widget_x: None,
            floating_widget_y: None,
        }
    }
}

impl AppSettings {
    /// Returns the effective proxy mode (`"off"`, `"manual"`, or `"pac"`) while preserving
    /// backward compatibility with legacy callers that only toggle `system_proxy_enabled`.
    pub fn effective_system_proxy_mode(&self) -> &'static str {
        if !self.system_proxy_enabled {
            return "off";
        }
        if self.system_proxy_mode.trim().eq_ignore_ascii_case("pac") {
            "pac"
        } else {
            "manual"
        }
    }

    pub fn normalize_engine_mode(&mut self) {
        if matches!(self.engine_mode, EngineMode::WinDivert) {
            self.engine_mode = EngineMode::RuleInject;
        }
    }

    pub fn normalize_pac_fields(&mut self) {
        self.system_proxy_mode = self.effective_system_proxy_mode().to_string();
        if self.pac_port < 1024 || self.pac_port == 65535 {
            self.pac_port = default_pac_port();
        }
        let mut seen = std::collections::HashSet::new();
        let mut cleaned = Vec::new();
        for raw in self.pac_custom_bypass.drain(..) {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.len() > 256
                || trimmed
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\0' | '\u{2028}' | '\u{2029}'))
            {
                continue;
            }
            if seen.insert(trimmed.to_ascii_lowercase()) {
                cleaned.push(trimmed.to_string());
                if cleaned.len() >= 64 {
                    break;
                }
            }
        }
        self.pac_custom_bypass = cleaned;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRuleRow {
    pub index: usize,
    pub raw: String,
    pub kind: String,
    pub payload: String,
    pub target: String,
    pub is_process: bool,
    pub no_resolve: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMeta {
    pub id: String,
    pub name: String,
    pub url: Option<String>,
    pub updated_at: String,
    pub proxy_count: usize,
    pub group_count: usize,
    pub chained_count: usize,
    pub rule_count: usize,
    pub provider_count: usize,
    pub upload_bytes: Option<u64>,
    pub download_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub expire_ts: Option<i64>,
    #[serde(default)]
    pub update_interval_hours: Option<u64>,
    #[serde(default = "default_true")]
    pub auto_update: bool,
    #[serde(default)]
    pub use_proxy: bool,
    #[serde(default)]
    pub web_page_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileStore {
    pub active_id: Option<String>,
    pub profiles: Vec<ProfileMeta>,
}

impl Default for ProfileStore {
    fn default() -> Self {
        Self {
            active_id: None,
            profiles: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChainedProxyRule {
    pub id: String,
    pub name: String,
    pub landing_node: String,
    pub dialer_proxy: String,
    #[serde(default)]
    pub landing_group: Option<String>,
    #[serde(default)]
    pub dialer_group: Option<String>,
    pub enabled: bool,
    pub note: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MatchKind {
    #[default]
    InstalledApp,
    RunningProcess,
    ExePath,
    Shortcut,
    ProcessName,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RouteTarget {
    Direct,
    Reject,
    #[default]
    FollowRules,
    ProxyGroup { group: String },
    ProxyNode { group: String, node: String },
    ChainedProxy { chain_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppProxyRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub match_kind: MatchKind,
    pub match_value: String,
    pub exe_path: Option<String>,
    pub icon_data_url: Option<String>,
    pub include_children: bool,
    pub cmdline_pattern: Option<String>,
    pub target: RouteTarget,
    pub verified_hits: u64,
    pub last_exit_ip: Option<String>,
    #[serde(default)]
    pub kill_switch: bool,
    #[serde(default = "default_true")]
    pub allow_quic: bool,
    #[serde(default)]
    pub bypass_tailscale: bool,
    #[serde(default)]
    pub bypass_lan_direct: bool,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub upload_limit_kbps: Option<u64>,
    #[serde(default)]
    pub download_limit_kbps: Option<u64>,
}

impl Default for AppProxyRule {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            enabled: true,
            match_kind: MatchKind::InstalledApp,
            match_value: String::new(),
            exe_path: None,
            icon_data_url: None,
            include_children: true,
            cmdline_pattern: None,
            target: RouteTarget::FollowRules,
            verified_hits: 0,
            last_exit_ip: None,
            kill_switch: false,
            allow_quic: true,
            bypass_tailscale: false,
            bypass_lan_direct: false,
            category: None,
            upload_limit_kbps: None,
            download_limit_kbps: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserRuleOverride {
    pub id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub rule_type: String,
    #[serde(default)]
    pub payload: String,
    pub target: String,
    #[serde(default)]
    pub no_resolve: bool,
    #[serde(default)]
    pub comment: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuleProviderView {
    pub name: String,
    pub behavior: String,
    pub vehicle_type: String,
    pub rule_count: usize,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyProviderView {
    pub name: String,
    pub vehicle_type: String,
    pub provider_type: String,
    pub proxy_count: usize,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub upload_bytes: Option<u64>,
    #[serde(default)]
    pub download_bytes: Option<u64>,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub expire_ts: Option<i64>,
    #[serde(default)]
    pub proxy_names: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeoAssetInfo {
    pub key: String,
    pub file_name: String,
    pub exists: bool,
    pub size_bytes: u64,
    #[serde(default)]
    pub modified_at: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreReleaseCheck {
    #[serde(default)]
    pub current_version: Option<String>,
    pub latest_version: String,
    #[serde(default)]
    pub published_at: Option<String>,
    pub release_url: String,
    #[serde(default)]
    pub download_url: Option<String>,
    #[serde(default)]
    pub asset_name: Option<String>,
    #[serde(default)]
    pub asset_sha256: Option<String>,
    #[serde(default)]
    pub checksum_url: Option<String>,
    pub has_update: bool,
    pub channel: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemFontInfo {
    pub name: String,
    pub family: String,
    pub file: String,
    pub is_pingfang: bool,
}

fn default_font_weight() -> u16 {
    400
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontMeta {
    pub id: String,
    pub display_name: String,
    pub family_name: String,
    pub file_name: String,
    pub format: String,
    #[serde(default = "default_font_weight")]
    pub weight: u16,
    pub size_bytes: u64,
    pub imported_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FontInventory {
    pub pingfang_installed: bool,
    pub system_fonts: Vec<SystemFontInfo>,
    pub custom_fonts: Vec<CustomFontMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledAppInfo {
    pub id: String,
    pub name: String,
    pub exe_path: String,
    pub source: String,
    pub publisher: Option<String>,
    pub icon_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunningProcessInfo {
    pub pid: u32,
    pub name: String,
    pub exe_path: Option<String>,
    pub cmdline: Option<String>,
    #[serde(default)]
    pub parent_pid: Option<u32>,
    #[serde(default)]
    pub parent_name: Option<String>,
    #[serde(default)]
    pub icon_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyNodeDetail {
    pub name: String,
    pub proxy_type: String,
    pub now: Option<String>,
    pub all: Vec<String>,
    pub delay: Option<i64>,
    pub dialer_proxy: Option<String>,
    pub udp: bool,
    #[serde(default)]
    pub server: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyGroupView {
    pub name: String,
    pub group_type: String,
    pub now: String,
    pub all: Vec<String>,
    pub icon: Option<String>,
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxiesSnapshot {
    pub groups: Vec<ProxyGroupView>,
    pub nodes: HashMap<String, ProxyNodeDetail>,
    pub core_running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub mihomo_path: Option<String>,
    pub version: Option<String>,
    pub mixed_port: u16,
    pub controller_port: u16,
    pub config_path: String,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditCheckItem {
    pub layer: u8,
    pub title: String,
    pub status: String, // "ok" | "warn" | "error"
    pub detail: String,
    pub fixable_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortOwnerInfo {
    pub port: u16,
    pub pid: u32,
    pub process_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SixLayerAuditReport {
    pub checked_at: String,
    pub overall: String,
    pub system_proxy_enabled: bool,
    pub system_proxy_server: Option<String>,
    #[serde(default)]
    pub wpad_enabled: bool,
    pub dns_servers: Vec<String>,
    pub fake_ip_residual: bool,
    pub active_ports: Vec<u16>,
    #[serde(default)]
    pub port_bindings: Vec<PortOwnerInfo>,
    pub items: Vec<AuditCheckItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepairSnapshotMeta {
    pub id: String,
    pub created_at: String,
    pub action: String,
    pub description: String,
    pub proxy_enable: Option<u32>,
    pub proxy_server: Option<String>,
    pub auto_config_url: Option<String>,
    #[serde(default)]
    pub proxy_override: Option<String>,
    #[serde(default)]
    pub env_backups: HashMap<String, Option<String>>,
    #[serde(default)]
    pub git_proxy_backups: HashMap<String, Option<String>>,
    #[serde(default)]
    pub winhttp_backup: Option<String>,
    #[serde(default)]
    pub auto_detect_backup: Option<u32>,
    #[serde(default)]
    pub wpad_blob_backup: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectivityTargetResult {
    #[serde(default)]
    pub service_id: Option<String>,
    pub name: String,
    pub url: String,
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: Option<u64>,
    pub via_proxy: bool,
    pub error: Option<String>,
    #[serde(default)]
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExitIpInfo {
    pub ip: String,
    pub country: Option<String>,
    pub city: Option<String>,
    pub isp: Option<String>,
    pub via_proxy: bool,
    pub error: Option<String>,
    #[serde(default)]
    pub country_code: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub asn: Option<String>,
    #[serde(default)]
    pub org: Option<String>,
    #[serde(default)]
    pub risk_score: Option<u32>,
    #[serde(default)]
    pub purity_score: Option<u32>,
    #[serde(default)]
    pub risk_level: Option<String>,
    #[serde(default)]
    pub network_type: Option<String>,
    #[serde(default)]
    pub is_native: Option<bool>,
    #[serde(default)]
    pub is_residential: Option<bool>,
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WinDivertListenerPlan {
    pub route_id: String,
    pub route_name: String,
    pub local_port: u16,
    pub target_outbound: String,
    pub include_children: bool,
    pub cmdline_pattern: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WinDivertStatus {
    pub available: bool,
    pub running: bool,
    pub is_admin: bool,
    pub driver_present: bool,
    pub driver_path: Option<String>,
    pub message: String,
    pub active_plans: Vec<WinDivertListenerPlan>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionItem {
    pub id: String,
    pub host: String,
    pub destination_ip: String,
    pub destination_port: String,
    pub network: String,
    pub process: String,
    pub process_path: String,
    pub rule: String,
    pub rule_payload: String,
    pub chains: Vec<String>,
    pub upload: u64,
    pub download: u64,
    pub start: String,
    #[serde(default)]
    pub source_ip: String,
    #[serde(default)]
    pub source_port: String,
    #[serde(default)]
    pub inbound_name: String,
    #[serde(default)]
    pub inbound_ip: String,
    #[serde(default)]
    pub inbound_port: String,
    #[serde(default)]
    pub conn_type: String,
    #[serde(default)]
    pub dns_mode: String,
    #[serde(default)]
    pub sniff_host: String,
    #[serde(default)]
    pub special_proxy: String,
    #[serde(default)]
    pub interface_name: String,
    #[serde(default)]
    pub uid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloseConnectionsResult {
    pub matched: usize,
    pub closed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SystemConnectionsSnapshot {
    pub captured_at: String,
    pub external_proxy_port: Option<u16>,
    pub external_proxy_process: Option<String>,
    pub adapters: Vec<String>,
    pub connections: Vec<ConnectionItem>,
    #[serde(default)]
    pub estats_available: bool,
    #[serde(default)]
    pub nic_up_bps: u64,
    #[serde(default)]
    pub nic_down_bps: u64,
    #[serde(default)]
    pub nic_session_upload: u64,
    #[serde(default)]
    pub nic_session_download: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySpeedPoint {
    pub ts_ms: i64,
    pub up_bps: u64,
    pub down_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveNicTelemetry {
    pub if_index: u32,
    pub alias: String,
    pub is_physical: bool,
    pub connected: bool,
    pub up_bps: u64,
    pub down_bps: u64,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    #[serde(default)]
    pub history: Vec<TelemetrySpeedPoint>,
    #[serde(default)]
    pub minute_history: Vec<TelemetrySpeedPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveTelemetrySnapshot {
    pub running: bool,
    pub uptime_secs: u64,
    pub up_bps: u64,
    pub down_bps: u64,
    pub upload_total: u64,
    pub download_total: u64,
    pub memory_bytes: u64,
    pub active_connections: usize,
    pub proxied_connections: usize,
    pub direct_connections: usize,
    pub blocked_connections: usize,
    pub tracked_apps_count: usize,
    pub sampled_at_ms: i64,
    #[serde(default)]
    pub history: Vec<TelemetrySpeedPoint>,
    #[serde(default)]
    pub sys_up_bps: u64,
    #[serde(default)]
    pub sys_down_bps: u64,
    #[serde(default)]
    pub sys_active_connections: usize,
    #[serde(default)]
    pub sys_history: Vec<TelemetrySpeedPoint>,
    #[serde(default)]
    pub minute_history: Vec<TelemetrySpeedPoint>,
    #[serde(default)]
    pub sys_minute_history: Vec<TelemetrySpeedPoint>,
    #[serde(default)]
    pub nics: Vec<LiveNicTelemetry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiServiceCheck {
    pub service: String,
    pub label: String,
    pub status: String,
    #[serde(default)]
    pub country_code: Option<String>,
    #[serde(default)]
    pub region_inferred: bool,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EgressAiProbeReport {
    pub via_proxy: bool,
    pub provider: String,
    pub ip: String,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub country_code: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub city: Option<String>,
    #[serde(default)]
    pub asn: Option<String>,
    #[serde(default)]
    pub org: Option<String>,
    #[serde(default)]
    pub isp: Option<String>,
    #[serde(default)]
    pub risk_score: Option<u32>,
    #[serde(default)]
    pub purity_score: Option<u32>,
    #[serde(default)]
    pub risk_level: Option<String>,
    #[serde(default)]
    pub network_type: Option<String>,
    #[serde(default)]
    pub is_native: Option<bool>,
    #[serde(default)]
    pub is_residential: Option<bool>,
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
    pub checked_at_ms: i64,
    #[serde(default)]
    pub ai_checks: Vec<AiServiceCheck>,
    #[serde(default)]
    pub errors: Vec<String>,
    #[serde(default)]
    pub route_mode: String,
    #[serde(default)]
    pub route_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficBucketWindow {
    pub start_hour_epoch: i64,
    pub end_hour_epoch: i64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficBucketPoint {
    pub label: String,
    pub start_hour_epoch: i64,
    pub end_hour_epoch: i64,
    pub upload_bytes: u64,
    pub download_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficRuleStat {
    pub rule: String,
    pub action: String,
    pub upload_bytes: u64,
    pub download_bytes: u64,
    pub hit_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficProxyStat {
    pub proxy_name: String,
    pub upload_bytes: u64,
    pub download_bytes: u64,
    pub connection_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficAppStat {
    pub process_name: String,
    #[serde(default)]
    pub process_path: Option<String>,
    pub upload_bytes: u64,
    pub download_bytes: u64,
    pub connection_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficNicStat {
    pub nic_name: String,
    pub upload_bytes: u64,
    pub download_bytes: u64,
    #[serde(default = "default_true")]
    pub is_physical: bool,
    #[serde(default)]
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficStatsReport {
    pub total_upload_bytes: u64,
    pub total_download_bytes: u64,
    pub total_connections: u64,
    #[serde(default)]
    pub buckets: Vec<TrafficBucketPoint>,
    #[serde(default)]
    pub rules: Vec<TrafficRuleStat>,
    #[serde(default)]
    pub proxies: Vec<TrafficProxyStat>,
    #[serde(default)]
    pub apps: Vec<TrafficAppStat>,
    #[serde(default)]
    pub nics: Vec<TrafficNicStat>,
    #[serde(default)]
    pub nic_total_upload_bytes: u64,
    #[serde(default)]
    pub nic_total_download_bytes: u64,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub selected_nic: String,
    #[serde(default)]
    pub first_recorded_hour_epoch: Option<i64>,
    pub last_updated_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyPoolEntry {
    pub id: String,
    pub port: u16,
    pub proxy_name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub remark: String,
    #[serde(default)]
    pub last_delay_ms: Option<i64>,
    #[serde(default)]
    pub last_exit_ip: Option<ExitIpInfo>,
    #[serde(default)]
    pub checked_at: Option<String>,
}

fn default_pool_start_port() -> u16 {
    20101
}

fn default_pool_listen_host() -> String {
    "127.0.0.1".to_string()
}

fn default_pool_protocol() -> String {
    "mixed".to_string()
}

fn default_max_risk_score() -> u8 {
    65
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyPoolConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_pool_start_port")]
    pub start_port: u16,
    #[serde(default = "default_pool_listen_host")]
    pub listen_host: String,
    #[serde(default = "default_pool_protocol")]
    pub protocol: String,
    #[serde(default)]
    pub auth_user: String,
    #[serde(default)]
    pub auth_pass: String,
    #[serde(default = "default_max_risk_score")]
    pub max_risk_score: u8,
    #[serde(default)]
    pub auto_disable_high_risk: bool,
    #[serde(default)]
    pub entries: Vec<ProxyPoolEntry>,
}

impl Default for ProxyPoolConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            start_port: default_pool_start_port(),
            listen_host: default_pool_listen_host(),
            protocol: default_pool_protocol(),
            auth_user: String::new(),
            auth_pass: String::new(),
            max_risk_score: default_max_risk_score(),
            auto_disable_high_risk: false,
            entries: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DnsHijackReport {
    pub host: String,
    #[serde(default)]
    pub local_ips: Vec<String>,
    #[serde(default)]
    pub doh_ips: Vec<String>,
    pub fake_ip_detected: bool,
    pub loopback_detected: bool,
    pub ipv6_present: bool,
    pub hijack_suspected: bool,
    pub provider: String,
    pub latency_ms: u64,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TargetLatencyProbe {
    pub url: String,
    #[serde(default)]
    pub resolved_ips: Vec<String>,
    #[serde(default)]
    pub rounds_ms: Vec<Option<u64>>,
    #[serde(default)]
    pub avg_ms: Option<u64>,
    #[serde(default)]
    pub p95_ms: Option<u64>,
    #[serde(default)]
    pub jitter_ms: Option<u64>,
    pub loss_pct: u8,
    #[serde(default)]
    pub http_status: Option<u16>,
    pub stability: String,
    pub via_proxy: bool,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepNetProbeItem {
    pub id: String,
    pub label: String,
    pub status: String,
    pub latency_ms: u64,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepNetProbesReport {
    pub tested_at: String,
    pub wpad_enabled: bool,
    pub wpad_auto_detect: bool,
    #[serde(default)]
    pub items: Vec<DeepNetProbeItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UwpLoopbackApp {
    pub name: String,
    pub sid: String,
}

fn default_mux_listen_port() -> u16 {
    17901
}

fn default_mux_scheduler() -> String {
    "anti_starvation".to_string()
}

fn default_mux_failover_retries() -> u8 {
    2
}

fn default_mux_quarantine_secs() -> u64 {
    12
}

fn default_leg_mode() -> String {
    "direct".to_string()
}

fn default_leg_weight() -> u32 {
    10
}

fn default_true_bool() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkAggregationLeg {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub nic_alias: String,
    #[serde(default)]
    pub if_index: u32,
    #[serde(default = "default_leg_mode")]
    pub mode: String,
    #[serde(default)]
    pub proxy_name: String,
    #[serde(default = "default_leg_weight")]
    pub weight: u32,
    #[serde(default = "default_true_bool")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkAggregationConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_mux_listen_port")]
    pub listen_port: u16,
    #[serde(default = "default_mux_scheduler")]
    pub scheduler: String,
    #[serde(default = "default_mux_failover_retries")]
    pub failover_retries: u8,
    #[serde(default = "default_mux_quarantine_secs")]
    pub quarantine_secs: u64,
    #[serde(default)]
    pub legs: Vec<LinkAggregationLeg>,
}

impl Default for LinkAggregationConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            listen_port: default_mux_listen_port(),
            scheduler: default_mux_scheduler(),
            failover_retries: default_mux_failover_retries(),
            quarantine_secs: default_mux_quarantine_secs(),
            legs: Vec::new(),
        }
    }
}

impl LinkAggregationConfig {
    pub fn normalize(&mut self) {
        if self.listen_port == 0 {
            self.listen_port = default_mux_listen_port();
        }
        self.scheduler = match self.scheduler.trim().to_ascii_lowercase().as_str() {
            "weighted_rr" => "weighted_rr".to_string(),
            _ => "anti_starvation".to_string(),
        };
        self.failover_retries = self.failover_retries.clamp(1, 3);
        self.quarantine_secs = self.quarantine_secs.clamp(3, 120);
        if self.legs.len() > 16 {
            self.legs.truncate(16);
        }
        let mut seen = std::collections::HashSet::new();
        for (idx, leg) in self.legs.iter_mut().enumerate() {
            let clean_id: String = leg
                .id
                .trim()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .take(32)
                .collect();
            let base_id = if clean_id.is_empty() {
                format!("leg_{}", idx + 1)
            } else {
                clean_id
            };
            let mut final_id = base_id.clone();
            let mut suffix = 2usize;
            while !seen.insert(final_id.clone()) {
                final_id = format!("{}_{}", base_id, suffix);
                suffix += 1;
            }
            leg.id = final_id;
            leg.label = leg.label.trim().chars().take(64).collect();
            leg.nic_alias = leg.nic_alias.trim().to_string();
            leg.proxy_name = leg.proxy_name.trim().to_string();
            leg.mode = match leg.mode.trim().to_ascii_lowercase().as_str() {
                "proxy" => "proxy".to_string(),
                _ => "direct".to_string(),
            };
            leg.weight = leg.weight.clamp(1, 20);
            if leg.label.is_empty() {
                leg.label = if leg.mode == "proxy" && !leg.proxy_name.is_empty() {
                    leg.proxy_name.clone()
                } else if !leg.nic_alias.is_empty() {
                    leg.nic_alias.clone()
                } else {
                    format!("线路 {}", idx + 1)
                };
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkAggregationLegRuntime {
    pub id: String,
    pub label: String,
    pub nic_alias: String,
    pub if_index: u32,
    pub mode: String,
    pub proxy_name: String,
    pub weight: u32,
    pub enabled: bool,
    pub connected: bool,
    pub ipv4: Option<String>,
    pub ipv6: Option<String>,
    pub up_bps: u64,
    pub down_bps: u64,
    pub total_tx_bytes: u64,
    pub total_rx_bytes: u64,
    pub active_flows: u32,
    pub heavy_flows: u32,
    pub ewma_rtt_ms: Option<u64>,
    pub consecutive_failures: u32,
    pub quarantined_until_ms: u64,
    pub assigned_streams: u64,
    pub effective_upstream_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkAggregationSelftestResult {
    pub total_streams: u32,
    pub succeeded_streams: u32,
    pub elapsed_ms: u64,
    pub per_leg_streams: HashMap<String, u32>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkAggregationSnapshot {
    pub config: LinkAggregationConfig,
    pub running: bool,
    pub active_listen_port: Option<u16>,
    pub outbound_proxy_name: String,
    pub total_active_flows: u32,
    pub total_heavy_flows: u32,
    pub legs: Vec<LinkAggregationLegRuntime>,
    pub available_nics: Vec<LiveNicTelemetry>,
    pub last_error: Option<String>,
}

fn default_overlay_mode() -> String {
    "external_coexist".to_string()
}

fn default_overlay_virtual_cidrs() -> Vec<String> {
    vec![
        "100.64.0.0/10".to_string(),
        "fd7a:115c:a1e0::/48".to_string(),
        "10.144.144.0/24".to_string(),
        "10.126.126.0/24".to_string(),
    ]
}

fn default_overlay_mesh_domains() -> Vec<String> {
    vec!["+.ts.net".to_string(), "+.et.net".to_string()]
}

fn default_tailscale_dns_server() -> String {
    "100.100.100.100".to_string()
}

fn default_easytier_socks5_port() -> u16 {
    17902
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayMeshConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_overlay_mode")]
    pub mode: String,
    #[serde(default = "default_overlay_virtual_cidrs")]
    pub virtual_cidrs: Vec<String>,
    #[serde(default = "default_overlay_mesh_domains")]
    pub mesh_domains: Vec<String>,
    #[serde(default = "default_tailscale_dns_server")]
    pub tailscale_dns_server: String,
    #[serde(default)]
    pub managed_easytier_enabled: bool,
    #[serde(default)]
    pub easytier_binary_path: String,
    #[serde(default = "default_easytier_socks5_port")]
    pub easytier_socks5_port: u16,
    #[serde(default)]
    pub easytier_ipv4: String,
    #[serde(default)]
    pub easytier_network_name: String,
    #[serde(default)]
    pub easytier_network_secret: String,
    #[serde(default)]
    pub easytier_peers: Vec<String>,
}

impl Default for OverlayMeshConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: default_overlay_mode(),
            virtual_cidrs: default_overlay_virtual_cidrs(),
            mesh_domains: default_overlay_mesh_domains(),
            tailscale_dns_server: default_tailscale_dns_server(),
            managed_easytier_enabled: false,
            easytier_binary_path: String::new(),
            easytier_socks5_port: default_easytier_socks5_port(),
            easytier_ipv4: String::new(),
            easytier_network_name: String::new(),
            easytier_network_secret: String::new(),
            easytier_peers: Vec::new(),
        }
    }
}

impl OverlayMeshConfig {
    pub fn normalize(&mut self) {
        self.mode = match self.mode.trim().to_ascii_lowercase().as_str() {
            "single_tun_userspace" => "single_tun_userspace".to_string(),
            _ => "external_coexist".to_string(),
        };
        if self.easytier_socks5_port == 0 {
            self.easytier_socks5_port = default_easytier_socks5_port();
        }
        self.tailscale_dns_server = self.tailscale_dns_server.trim().to_string();
        self.easytier_binary_path = self.easytier_binary_path.trim().to_string();
        self.easytier_ipv4 = self.easytier_ipv4.trim().to_string();
        self.easytier_network_name = self.easytier_network_name.trim().to_string();
        self.easytier_network_secret = self.easytier_network_secret.trim().to_string();
        let mut seen_c = std::collections::HashSet::new();
        self.virtual_cidrs = self
            .virtual_cidrs
            .iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty() && seen_c.insert(c.to_ascii_lowercase()))
            .take(32)
            .collect();
        let mut seen_d = std::collections::HashSet::new();
        self.mesh_domains = self
            .mesh_domains
            .iter()
            .map(|d| d.trim().to_ascii_lowercase())
            .filter(|d| !d.is_empty() && seen_d.insert(d.clone()))
            .take(32)
            .collect();
        let mut seen_p = std::collections::HashSet::new();
        self.easytier_peers = self
            .easytier_peers
            .iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty() && seen_p.insert(p.clone()))
            .take(32)
            .collect();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPeerItem {
    pub id: String,
    pub hostname: String,
    pub virtual_ip: String,
    pub provider: String,
    pub online: bool,
    pub relay_or_direct: String,
    pub last_ping_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayMeshSnapshot {
    pub config: OverlayMeshConfig,
    pub detected_easytier_nics: Vec<String>,
    pub detected_tailscale_nics: Vec<String>,
    pub external_easytier_running: bool,
    pub external_tailscale_running: bool,
    pub detected_easytier_bin: Option<String>,
    pub detected_tailscale_bin: Option<String>,
    pub managed_easytier_running: bool,
    pub managed_easytier_pid: Option<u32>,
    pub cli_preview: String,
    pub socks5_bind_warning: String,
    #[serde(default)]
    pub windows_network_profile: String,
    #[serde(default)]
    pub firewall_loopback_command: String,
    pub peers: Vec<OverlayPeerItem>,
    pub injected_rules_preview: Vec<String>,
    pub last_error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_node_fields_normalize_filters_unknown_dedups_and_keeps_explicit_empty() {
        let def = AdvancedCustomization::default();
        assert_eq!(
            def.proxy_node_fields,
            vec!["protocol", "delay", "ip", "asn", "risk", "tags", "purity"]
        );

        let mut custom = AdvancedCustomization {
            proxy_node_fields: vec![
                "purity".into(),
                "bogus".into(),
                "ip".into(),
                "purity".into(),
                "delay".into(),
            ],
            ..Default::default()
        };
        custom.normalize();
        assert_eq!(custom.proxy_node_fields, vec!["purity", "ip", "delay"]);

        let mut empty = AdvancedCustomization {
            proxy_node_fields: Vec::new(),
            ..Default::default()
        };
        empty.normalize();
        assert!(empty.proxy_node_fields.is_empty());
    }

    #[test]
    fn proxy_node_card_layout_normalizes_dedups_and_fills_missing_parts() {
        let mut layout = ProxyNodeCardLayout {
            left: vec!["title".into(), "bogus".into(), "ip".into(), "ip".into()],
            right: vec!["ip".into(), "delay".into(), "risk".into()],
            hidden: vec!["asn".into(), "delay".into()],
            show_purity: false,
        };
        layout.normalize();
        assert_eq!(layout.left, vec!["title", "ip", "protocol", "location"]);
        assert_eq!(layout.right, vec!["delay", "risk", "tags"]);
        assert_eq!(layout.hidden, vec!["asn"]);
        assert!(!layout.show_purity);

        // Partial JSON keeps "title" in right instead of default_proxy_card_left stealing it back
        let mut partial: ProxyNodeCardLayout =
            serde_json::from_str(r#"{"right":["title","delay"]}"#).unwrap();
        partial.normalize();
        assert_eq!(partial.right, vec!["title", "delay", "risk", "tags"]);
        assert_eq!(partial.left, vec!["protocol", "location", "ip", "asn"]);
        assert!(partial.show_purity);

        // Legacy settings.json missing proxyNodeLayout migrates proxyNodeFields -> hidden/showPurity
        let mut legacy: AdvancedCustomization = serde_json::from_str(
            r#"{"proxyNodeFields":["protocol","delay","ip","purity"]}"#,
        )
        .unwrap();
        assert!(legacy.proxy_node_layout.is_none());
        legacy.normalize();
        let migrated = legacy.proxy_node_layout.expect("migrated layout");
        assert_eq!(migrated.hidden, vec!["asn", "risk", "tags"]);
        assert!(migrated.show_purity);
        assert!(migrated.left.contains(&"title".to_string()));
        assert!(migrated.left.contains(&"location".to_string()));
    }
}
