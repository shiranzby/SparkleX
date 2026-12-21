use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::models::{
    ConnectionItem, TrafficAppStat, TrafficBucketPoint, TrafficBucketWindow, TrafficNicStat,
    TrafficProxyStat, TrafficRuleStat, TrafficStatsReport,
};
use crate::net_monitor::PhysicalNicSample;
use crate::storage::{atomic_write_str, read_json_or_default};

const TRAFFIC_STATS_FILE: &str = "traffic-stats.json";
const RETENTION_HOURS: i64 = 65 * 24;
const MAX_MAP_ENTRIES_PER_HOUR: usize = 512;
const MAX_PERSIST_BYTES: usize = 32 * 1024 * 1024;
const FLUSH_INTERVAL_MS: i64 = 30_000;
const OTHER_BUCKET_KEY: &str = "其他（合并项）";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CounterPair {
    upload_bytes: u64,
    download_bytes: u64,
    count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuleEntry {
    rule: String,
    action: String,
    upload_bytes: u64,
    download_bytes: u64,
    hit_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppEntry {
    process_name: String,
    #[serde(default)]
    process_path: Option<String>,
    upload_bytes: u64,
    download_bytes: u64,
    connection_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HourBucket {
    #[serde(default)]
    upload_bytes: u64,
    #[serde(default)]
    download_bytes: u64,
    #[serde(default)]
    connection_count: u64,
    #[serde(default)]
    rules: HashMap<String, RuleEntry>,
    #[serde(default)]
    proxies: HashMap<String, CounterPair>,
    #[serde(default)]
    apps: HashMap<String, AppEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NicHourBucket {
    #[serde(default)]
    upload_bytes: u64,
    #[serde(default)]
    download_bytes: u64,
    #[serde(default)]
    nics: HashMap<String, CounterPair>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTrafficFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    buckets: BTreeMap<i64, HourBucket>,
    #[serde(default)]
    nic_buckets: BTreeMap<i64, NicHourBucket>,
    #[serde(default)]
    last_updated_ms: i64,
}

fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, Default)]
struct ConnectionCursor {
    upload: u64,
    download: u64,
}

#[derive(Debug, Default)]
struct TrafficStatsInner {
    file: PersistedTrafficFile,
    cursors: HashMap<String, ConnectionCursor>,
    nic_cursors: HashMap<u32, (u64, u64)>,
    nic_meta: HashMap<String, (bool, bool)>,
    nic_meta_at: Option<Instant>,
    clear_epoch: u64,
    dirty: bool,
    dirty_since_ms: Option<i64>,
}

pub struct TrafficStatsStore {
    path: PathBuf,
    io_lock: Mutex<()>,
    inner: Mutex<TrafficStatsInner>,
    flush_in_flight: AtomicBool,
}

pub fn to_hour_epoch(ts_ms: i64) -> i64 {
    ts_ms.div_euclid(3_600_000)
}

pub fn is_proxied_chain(chains: &[String]) -> bool {
    if chains.is_empty() {
        return false;
    }
    chains.iter().any(|hop| {
        let up = hop.trim().to_ascii_uppercase();
        !up.is_empty()
            && !matches!(
                up.as_str(),
                "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
            )
    })
}

fn format_rule_key(item: &ConnectionItem) -> (String, String) {
    let r = item.rule.trim();
    let payload = item.rule_payload.trim();
    let rule_text = if r.is_empty() && payload.is_empty() {
        "MATCH".to_string()
    } else if payload.is_empty() {
        r.to_string()
    } else {
        format!("{},{}", r, payload)
    };
    let action = item
        .chains
        .last()
        .or_else(|| item.chains.first())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "PROXY".to_string());
    (rule_text, action)
}

fn extract_leaf_proxy(chains: &[String]) -> String {
    chains
        .iter()
        .find(|hop| {
            let up = hop.trim().to_ascii_uppercase();
            !up.is_empty()
                && !matches!(
                    up.as_str(),
                    "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
                )
        })
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "PROXY".to_string())
}

fn insert_bounded_rule(map: &mut HashMap<String, RuleEntry>, key: String, entry: RuleEntry) {
    if let Some(existing) = map.get_mut(&key) {
        existing.upload_bytes = existing.upload_bytes.saturating_add(entry.upload_bytes);
        existing.download_bytes = existing.download_bytes.saturating_add(entry.download_bytes);
        existing.hit_count = existing.hit_count.saturating_add(entry.hit_count);
        return;
    }
    if map.len() >= MAX_MAP_ENTRIES_PER_HOUR {
        let other = map.entry(OTHER_BUCKET_KEY.to_string()).or_insert(RuleEntry {
            rule: OTHER_BUCKET_KEY.to_string(),
            action: entry.action.clone(),
            ..Default::default()
        });
        other.upload_bytes = other.upload_bytes.saturating_add(entry.upload_bytes);
        other.download_bytes = other.download_bytes.saturating_add(entry.download_bytes);
        other.hit_count = other.hit_count.saturating_add(entry.hit_count);
        return;
    }
    map.insert(key, entry);
}

fn insert_bounded_proxy(map: &mut HashMap<String, CounterPair>, key: String, pair: CounterPair) {
    if let Some(existing) = map.get_mut(&key) {
        existing.upload_bytes = existing.upload_bytes.saturating_add(pair.upload_bytes);
        existing.download_bytes = existing.download_bytes.saturating_add(pair.download_bytes);
        existing.count = existing.count.saturating_add(pair.count);
        return;
    }
    if map.len() >= MAX_MAP_ENTRIES_PER_HOUR {
        let other = map.entry(OTHER_BUCKET_KEY.to_string()).or_default();
        other.upload_bytes = other.upload_bytes.saturating_add(pair.upload_bytes);
        other.download_bytes = other.download_bytes.saturating_add(pair.download_bytes);
        other.count = other.count.saturating_add(pair.count);
        return;
    }
    map.insert(key, pair);
}

fn insert_bounded_app(map: &mut HashMap<String, AppEntry>, key: String, entry: AppEntry) {
    if let Some(existing) = map.get_mut(&key) {
        existing.upload_bytes = existing.upload_bytes.saturating_add(entry.upload_bytes);
        existing.download_bytes = existing.download_bytes.saturating_add(entry.download_bytes);
        existing.connection_count = existing
            .connection_count
            .saturating_add(entry.connection_count);
        if existing.process_path.is_none() {
            existing.process_path = entry.process_path;
        }
        return;
    }
    if map.len() >= MAX_MAP_ENTRIES_PER_HOUR {
        let other = map.entry(OTHER_BUCKET_KEY.to_string()).or_insert(AppEntry {
            process_name: OTHER_BUCKET_KEY.to_string(),
            ..Default::default()
        });
        other.upload_bytes = other.upload_bytes.saturating_add(entry.upload_bytes);
        other.download_bytes = other.download_bytes.saturating_add(entry.download_bytes);
        other.connection_count = other
            .connection_count
            .saturating_add(entry.connection_count);
        return;
    }
    map.insert(key, entry);
}

impl TrafficStatsStore {
    pub fn load_from_dir(base: &Path) -> Self {
        let path = base.join(TRAFFIC_STATS_FILE);
        let mut file: PersistedTrafficFile = read_json_or_default(&path);
        let now_hour = to_hour_epoch(Utc::now().timestamp_millis());
        let min_keep = now_hour - RETENTION_HOURS;
        file.buckets.retain(|h, _| *h >= min_keep);
        file.nic_buckets.retain(|h, _| *h >= min_keep);
        Self {
            path,
            io_lock: Mutex::new(()),
            inner: Mutex::new(TrafficStatsInner {
                file,
                cursors: HashMap::new(),
                nic_cursors: HashMap::new(),
                nic_meta: HashMap::new(),
                nic_meta_at: None,
                clear_epoch: 0,
                dirty: false,
                dirty_since_ms: None,
            }),
            flush_in_flight: AtomicBool::new(false),
        }
    }

    pub fn current_epoch(&self) -> u64 {
        self.inner.lock().map(|g| g.clear_epoch).unwrap_or(0)
    }

    pub fn reset_cursors(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.clear_epoch = guard.clear_epoch.wrapping_add(1);
            guard.cursors.clear();
        }
    }

    pub fn reconcile_connections(
        &self,
        expected_epoch: u64,
        items: &[ConnectionItem],
        now_ms: i64,
    ) {
        if self.reconcile_connections_no_flush(expected_epoch, items, now_ms) {
            let _ = self.flush_if_dirty();
        }
    }

    pub fn reconcile_connections_no_flush(
        &self,
        expected_epoch: u64,
        items: &[ConnectionItem],
        now_ms: i64,
    ) -> bool {
        let mut should_flush = false;
        if let Ok(mut guard) = self.inner.lock() {
            if guard.clear_epoch != expected_epoch {
                return false;
            }

            let hour_epoch = to_hour_epoch(now_ms);
            let min_keep = hour_epoch - RETENTION_HOURS;
            guard.file.buckets.retain(|h, _| *h >= min_keep);

            let mut seen_ids = HashSet::with_capacity(items.len());
            let mut recorded_any = false;
            let mut pending_updates: Vec<(&ConnectionItem, u64, u64, bool)> = Vec::new();

            for item in items {
                let id = item.id.trim();
                if id.is_empty() {
                    continue;
                }
                seen_ids.insert(id.to_string());
                if !is_proxied_chain(&item.chains) {
                    continue;
                }
                let (prev_opt, is_new) = match guard.cursors.get(id).copied() {
                    Some(prev) => (prev, false),
                    None => (ConnectionCursor::default(), true),
                };
                // Existing connection UUIDs are monotonic; never rewind cursor or double-count stale polls
                let d_up = if is_new {
                    item.upload
                } else {
                    item.upload.saturating_sub(prev_opt.upload)
                };
                let d_down = if is_new {
                    item.download
                } else {
                    item.download.saturating_sub(prev_opt.download)
                };
                guard.cursors.insert(
                    id.to_string(),
                    ConnectionCursor {
                        upload: if is_new { item.upload } else { prev_opt.upload.max(item.upload) },
                        download: if is_new {
                            item.download
                        } else {
                            prev_opt.download.max(item.download)
                        },
                    },
                );
                if d_up > 0 || d_down > 0 || is_new {
                    pending_updates.push((item, d_up, d_down, is_new));
                }
            }

            guard.cursors.retain(|id, _| seen_ids.contains(id));

            if !pending_updates.is_empty() {
                let bucket = guard.file.buckets.entry(hour_epoch).or_default();
                for (item, d_up, d_down, is_new) in pending_updates {
                    let conn_inc = if is_new { 1 } else { 0 };
                    bucket.upload_bytes = bucket.upload_bytes.saturating_add(d_up);
                    bucket.download_bytes = bucket.download_bytes.saturating_add(d_down);
                    bucket.connection_count = bucket.connection_count.saturating_add(conn_inc);

                    let (rule_text, action) = format_rule_key(item);
                    let rule_map_key = format!("{}|{}", rule_text, action);
                    insert_bounded_rule(
                        &mut bucket.rules,
                        rule_map_key,
                        RuleEntry {
                            rule: rule_text,
                            action,
                            upload_bytes: d_up,
                            download_bytes: d_down,
                            hit_count: conn_inc,
                        },
                    );

                    let leaf_proxy = extract_leaf_proxy(&item.chains);
                    insert_bounded_proxy(
                        &mut bucket.proxies,
                        leaf_proxy,
                        CounterPair {
                            upload_bytes: d_up,
                            download_bytes: d_down,
                            count: conn_inc,
                        },
                    );

                    let proc_name = item.process.trim();
                    let app_name = if proc_name.is_empty() {
                        "(未知进程)".to_string()
                    } else {
                        proc_name.to_string()
                    };
                    let app_path = Some(item.process_path.trim().to_string())
                        .filter(|p| !p.is_empty());
                    insert_bounded_app(
                        &mut bucket.apps,
                        app_name.to_ascii_lowercase(),
                        AppEntry {
                            process_name: app_name,
                            process_path: app_path,
                            upload_bytes: d_up,
                            download_bytes: d_down,
                            connection_count: conn_inc,
                        },
                    );
                    recorded_any = true;
                }
            }

            if recorded_any {
                guard.file.last_updated_ms = now_ms;
                guard.dirty = true;
                if guard.dirty_since_ms.is_none() {
                    guard.dirty_since_ms = Some(now_ms);
                }
            }

            if guard.dirty {
                if let Some(since) = guard.dirty_since_ms {
                    if now_ms.saturating_sub(since) >= FLUSH_INTERVAL_MS {
                        should_flush = true;
                    }
                }
            }
        }

        should_flush
    }

    pub fn seed_known_nics(&self, samples: &[PhysicalNicSample]) {
        self.seed_known_nics_at(samples, Instant::now());
    }

    pub fn seed_known_nics_at(&self, samples: &[PhysicalNicSample], sampled_at: Instant) {
        if samples.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.inner.lock() {
            if guard.nic_meta_at.is_some_and(|prev| sampled_at < prev) {
                return;
            }
            guard.nic_meta_at = Some(sampled_at);
            let live_aliases: HashSet<&str> = samples.iter().map(|s| s.alias.as_str()).collect();
            for (alias, (_, connected)) in guard.nic_meta.iter_mut() {
                if !live_aliases.contains(alias.as_str()) {
                    *connected = false;
                }
            }
            for sample in samples {
                guard
                    .nic_meta
                    .insert(sample.alias.clone(), (sample.is_physical, sample.connected));
            }
            // Drop stale disconnected adapters that hold no persisted bucket history
            let has_history = |alias: &str| {
                guard
                    .file
                    .nic_buckets
                    .values()
                    .any(|hb| hb.nics.contains_key(alias))
            };
            let to_remove: Vec<String> = guard
                .nic_meta
                .iter()
                .filter(|(alias, (_, connected))| {
                    !*connected && !live_aliases.contains(alias.as_str()) && !has_history(alias)
                })
                .map(|(alias, _)| alias.clone())
                .collect();
            for alias in to_remove {
                guard.nic_meta.remove(&alias);
            }
        }
    }

    pub fn ingest_nic_samples(&self, samples: &[PhysicalNicSample], now_ms: i64) {
        if self.ingest_nic_samples_no_flush_at(samples, now_ms, Instant::now()) {
            let _ = self.flush_if_dirty();
        }
    }

    pub fn ingest_nic_samples_no_flush(
        &self,
        samples: &[PhysicalNicSample],
        now_ms: i64,
    ) -> bool {
        self.ingest_nic_samples_no_flush_at(samples, now_ms, Instant::now())
    }

    pub fn ingest_nic_samples_no_flush_at(
        &self,
        samples: &[PhysicalNicSample],
        now_ms: i64,
        sampled_at: Instant,
    ) -> bool {
        if samples.is_empty() {
            return false;
        }
        const MAX_PLAUSIBLE_TICK_DELTA: u64 = 2_000_000_000;
        let mut should_flush = false;
        if let Ok(mut guard) = self.inner.lock() {
            let meta_is_fresh = guard.nic_meta_at.is_none_or(|prev| sampled_at >= prev);
            if meta_is_fresh {
                guard.nic_meta_at = Some(sampled_at);
            }
            let hour_epoch = to_hour_epoch(now_ms);
            let min_keep = hour_epoch - RETENTION_HOURS;
            guard.file.nic_buckets.retain(|h, _| *h >= min_keep);

            let mut recorded_any = false;
            for sample in samples {
                if meta_is_fresh {
                    guard
                        .nic_meta
                        .insert(sample.alias.clone(), (sample.is_physical, sample.connected));
                }
                let prev = guard
                    .nic_cursors
                    .insert(sample.if_index, (sample.rx_bytes, sample.tx_bytes));
                let Some((prev_rx, prev_tx)) = prev else {
                    // First observation seeds baseline without dumping lifetime NIC octets.
                    continue;
                };
                let d_rx = sample.rx_bytes.wrapping_sub(prev_rx);
                let d_tx = sample.tx_bytes.wrapping_sub(prev_tx);
                if d_rx > MAX_PLAUSIBLE_TICK_DELTA || d_tx > MAX_PLAUSIBLE_TICK_DELTA {
                    // Likely adapter counter reset rather than normal monotonic increment.
                    continue;
                }
                if d_rx == 0 && d_tx == 0 {
                    continue;
                }
                let hb = guard.file.nic_buckets.entry(hour_epoch).or_default();
                // Only physical adapters feed aggregate totals; virtual/TUN adapters stay selectable per NIC.
                if sample.is_physical {
                    hb.upload_bytes = hb.upload_bytes.saturating_add(d_tx);
                    hb.download_bytes = hb.download_bytes.saturating_add(d_rx);
                }
                let pair = hb.nics.entry(sample.alias.clone()).or_default();
                pair.upload_bytes = pair.upload_bytes.saturating_add(d_tx);
                pair.download_bytes = pair.download_bytes.saturating_add(d_rx);
                pair.count = pair.count.saturating_add(1);
                recorded_any = true;
            }
            if recorded_any {
                guard.file.last_updated_ms = now_ms;
                guard.dirty = true;
                if guard.dirty_since_ms.is_none() {
                    guard.dirty_since_ms = Some(now_ms);
                }
            }
            if guard.dirty {
                if let Some(since) = guard.dirty_since_ms {
                    if now_ms.saturating_sub(since) >= FLUSH_INTERVAL_MS {
                        should_flush = true;
                    }
                }
            }
        }
        should_flush
    }

    /// Triggers a single non-blocking `spawn_blocking` disk flush without stalling async workers.
    pub fn spawn_flush_if_needed(self: &Arc<Self>) {
        if self
            .flush_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        struct ResetGuard(Arc<TrafficStatsStore>);
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                self.0.flush_in_flight.store(false, Ordering::Release);
            }
        }
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let _reset = ResetGuard(store.clone());
            let _ = store.flush_if_dirty();
        });
    }

    pub fn query(&self, windows: &[TrafficBucketWindow]) -> TrafficStatsReport {
        self.query_with_source(windows, "proxy")
    }

    pub fn query_with_source(
        &self,
        windows: &[TrafficBucketWindow],
        source: &str,
    ) -> TrafficStatsReport {
        self.query_with_options(windows, source, None)
    }

    pub fn query_with_options(
        &self,
        windows: &[TrafficBucketWindow],
        source: &str,
        selected_nic: Option<&str>,
    ) -> TrafficStatsReport {
        let mode = match source {
            "nic" | "proxy" | "combined" => source,
            _ => "proxy",
        };
        let nic_filter = match selected_nic.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("all_physical") => "all_physical",
            Some("all_nics") => "all_nics",
            Some(specific) => specific,
        };
        let Ok(guard) = self.inner.lock() else {
            return TrafficStatsReport {
                total_upload_bytes: 0,
                total_download_bytes: 0,
                total_connections: 0,
                buckets: Vec::new(),
                rules: Vec::new(),
                proxies: Vec::new(),
                apps: Vec::new(),
                nics: Vec::new(),
                nic_total_upload_bytes: 0,
                nic_total_download_bytes: 0,
                source: mode.to_string(),
                selected_nic: nic_filter.to_string(),
                first_recorded_hour_epoch: None,
                last_updated_ms: 0,
            };
        };

        let first_recorded_hour_epoch = match (
            guard.file.buckets.keys().next().copied(),
            guard.file.nic_buckets.keys().next().copied(),
        ) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let last_updated_ms = guard.file.last_updated_ms;

        let mut bucket_points = Vec::with_capacity(windows.len());
        let mut total_upload_bytes = 0u64;
        let mut total_download_bytes = 0u64;
        let mut nic_total_upload_bytes = 0u64;
        let mut nic_total_download_bytes = 0u64;
        let mut total_connections = 0u64;

        let mut rule_agg: HashMap<String, TrafficRuleStat> = HashMap::new();
        let mut proxy_agg: HashMap<String, TrafficProxyStat> = HashMap::new();
        let mut app_agg: HashMap<String, TrafficAppStat> = HashMap::new();
        let mut nic_agg: HashMap<String, CounterPair> = HashMap::new();

        for w in windows {
            let mut proxy_win_up = 0u64;
            let mut proxy_win_down = 0u64;
            let mut nic_win_up = 0u64;
            let mut nic_win_down = 0u64;
            if w.start_hour_epoch < w.end_hour_epoch {
                for (&_h, hb) in guard
                    .file
                    .buckets
                    .range(w.start_hour_epoch..w.end_hour_epoch)
                {
                    proxy_win_up = proxy_win_up.saturating_add(hb.upload_bytes);
                    proxy_win_down = proxy_win_down.saturating_add(hb.download_bytes);
                    total_connections = total_connections.saturating_add(hb.connection_count);

                    for (k, r) in &hb.rules {
                        let entry = rule_agg.entry(k.clone()).or_insert_with(|| TrafficRuleStat {
                            rule: r.rule.clone(),
                            action: r.action.clone(),
                            upload_bytes: 0,
                            download_bytes: 0,
                            hit_count: 0,
                        });
                        entry.upload_bytes = entry.upload_bytes.saturating_add(r.upload_bytes);
                        entry.download_bytes = entry.download_bytes.saturating_add(r.download_bytes);
                        entry.hit_count = entry.hit_count.saturating_add(r.hit_count);
                    }

                    for (p_name, c) in &hb.proxies {
                        let entry = proxy_agg
                            .entry(p_name.clone())
                            .or_insert_with(|| TrafficProxyStat {
                                proxy_name: p_name.clone(),
                                upload_bytes: 0,
                                download_bytes: 0,
                                connection_count: 0,
                            });
                        entry.upload_bytes = entry.upload_bytes.saturating_add(c.upload_bytes);
                        entry.download_bytes = entry.download_bytes.saturating_add(c.download_bytes);
                        entry.connection_count = entry.connection_count.saturating_add(c.count);
                    }

                    for (app_k, a) in &hb.apps {
                        let entry = app_agg
                            .entry(app_k.clone())
                            .or_insert_with(|| TrafficAppStat {
                                process_name: a.process_name.clone(),
                                process_path: a.process_path.clone(),
                                upload_bytes: 0,
                                download_bytes: 0,
                                connection_count: 0,
                            });
                        entry.upload_bytes = entry.upload_bytes.saturating_add(a.upload_bytes);
                        entry.download_bytes = entry.download_bytes.saturating_add(a.download_bytes);
                        entry.connection_count =
                            entry.connection_count.saturating_add(a.connection_count);
                        if entry.process_path.is_none() {
                            entry.process_path = a.process_path.clone();
                        }
                    }
                }
                for (&_h, nb) in guard
                    .file
                    .nic_buckets
                    .range(w.start_hour_epoch..w.end_hour_epoch)
                {
                    match nic_filter {
                        "all_physical" => {
                            nic_win_up = nic_win_up.saturating_add(nb.upload_bytes);
                            nic_win_down = nic_win_down.saturating_add(nb.download_bytes);
                        }
                        "all_nics" => {
                            for c in nb.nics.values() {
                                nic_win_up = nic_win_up.saturating_add(c.upload_bytes);
                                nic_win_down = nic_win_down.saturating_add(c.download_bytes);
                            }
                        }
                        specific => {
                            if let Some(c) = nb.nics.get(specific) {
                                nic_win_up = nic_win_up.saturating_add(c.upload_bytes);
                                nic_win_down = nic_win_down.saturating_add(c.download_bytes);
                            }
                        }
                    }
                    for (nic_name, c) in &nb.nics {
                        let entry = nic_agg.entry(nic_name.clone()).or_default();
                        entry.upload_bytes = entry.upload_bytes.saturating_add(c.upload_bytes);
                        entry.download_bytes = entry.download_bytes.saturating_add(c.download_bytes);
                        entry.count = entry.count.saturating_add(c.count);
                    }
                }
            }

            nic_total_upload_bytes = nic_total_upload_bytes.saturating_add(nic_win_up);
            nic_total_download_bytes = nic_total_download_bytes.saturating_add(nic_win_down);

            // Physical NIC octets already carry upstream proxy traffic; combined uses max(nic, proxy) to avoid double counting.
            let (win_up, win_down) = match mode {
                "nic" => (nic_win_up, nic_win_down),
                "combined" => (nic_win_up.max(proxy_win_up), nic_win_down.max(proxy_win_down)),
                _ => (proxy_win_up, proxy_win_down),
            };
            total_upload_bytes = total_upload_bytes.saturating_add(win_up);
            total_download_bytes = total_download_bytes.saturating_add(win_down);
            bucket_points.push(TrafficBucketPoint {
                label: w.label.clone(),
                start_hour_epoch: w.start_hour_epoch,
                end_hour_epoch: w.end_hour_epoch,
                upload_bytes: win_up,
                download_bytes: win_down,
            });
        }

        let mut rules: Vec<TrafficRuleStat> = rule_agg.into_values().collect();
        rules.sort_by(|a, b| {
            b.upload_bytes
                .saturating_add(b.download_bytes)
                .cmp(&a.upload_bytes.saturating_add(a.download_bytes))
        });
        rules.truncate(200);

        let mut proxies: Vec<TrafficProxyStat> = proxy_agg.into_values().collect();
        proxies.sort_by(|a, b| {
            b.upload_bytes
                .saturating_add(b.download_bytes)
                .cmp(&a.upload_bytes.saturating_add(a.download_bytes))
        });
        proxies.truncate(200);

        let mut apps: Vec<TrafficAppStat> = app_agg.into_values().collect();
        apps.sort_by(|a, b| {
            b.upload_bytes
                .saturating_add(b.download_bytes)
                .cmp(&a.upload_bytes.saturating_add(a.download_bytes))
        });
        apps.truncate(200);

        for nic_name in guard.nic_meta.keys() {
            nic_agg.entry(nic_name.clone()).or_default();
        }
        let mut nics: Vec<TrafficNicStat> = nic_agg
            .into_iter()
            .map(|(nic_name, c)| {
                let (is_physical, connected) = guard
                    .nic_meta
                    .get(&nic_name)
                    .copied()
                    .unwrap_or_else(|| (!crate::net_monitor::is_virtual_adapter(&nic_name, ""), false));
                TrafficNicStat {
                    nic_name,
                    upload_bytes: c.upload_bytes,
                    download_bytes: c.download_bytes,
                    is_physical,
                    connected,
                }
            })
            .collect();
        nics.sort_by(|a, b| {
            b.is_physical
                .cmp(&a.is_physical)
                .then_with(|| b.connected.cmp(&a.connected))
                .then_with(|| {
                    b.upload_bytes
                        .saturating_add(b.download_bytes)
                        .cmp(&a.upload_bytes.saturating_add(a.download_bytes))
                })
                .then_with(|| a.nic_name.cmp(&b.nic_name))
        });

        TrafficStatsReport {
            total_upload_bytes,
            total_download_bytes,
            total_connections,
            buckets: bucket_points,
            rules,
            proxies,
            apps,
            nics,
            nic_total_upload_bytes,
            nic_total_download_bytes,
            source: mode.to_string(),
            selected_nic: nic_filter.to_string(),
            first_recorded_hour_epoch,
            last_updated_ms,
        }
    }

    pub fn clear(&self) -> Result<(), String> {
        // Lock ordering: io_lock -> inner (never inverted) prevents stale flush from overwriting clear
        let _io = self
            .io_lock
            .lock()
            .map_err(|e| format!("获取流量存储 I/O 锁失败: {}", e))?;
        let serialized = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|e| format!("获取流量统计锁失败: {}", e))?;
            guard.clear_epoch = guard.clear_epoch.wrapping_add(1);
            // Retain active connection & NIC cursors and live connected adapters so post-clear deltas stay accurate
            guard.file.buckets.clear();
            guard.file.nic_buckets.clear();
            guard.nic_meta.retain(|_, (_, connected)| *connected);
            guard.file.last_updated_ms = Utc::now().timestamp_millis();
            guard.dirty = false;
            guard.dirty_since_ms = None;
            serde_json::to_string(&guard.file).map_err(|e| format!("序列化流量统计失败: {}", e))?
        };
        atomic_write_str(&self.path, &serialized)
    }

    pub fn flush_if_dirty(&self) -> Result<(), String> {
        let _io = self
            .io_lock
            .lock()
            .map_err(|e| format!("获取流量存储 I/O 锁失败: {}", e))?;
        let snapshot_json = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|e| format!("获取流量统计锁失败: {}", e))?;
            if !guard.dirty {
                return Ok(());
            }
            let mut json = serde_json::to_string(&guard.file)
                .map_err(|e| format!("序列化流量统计失败: {}", e))?;
            while json.len() > MAX_PERSIST_BYTES
                && (guard.file.buckets.len() > 1 || guard.file.nic_buckets.len() > 1)
            {
                if let Some(oldest) = guard.file.buckets.keys().next().copied() {
                    guard.file.buckets.remove(&oldest);
                } else if let Some(oldest_nic) = guard.file.nic_buckets.keys().next().copied() {
                    guard.file.nic_buckets.remove(&oldest_nic);
                }
                json = serde_json::to_string(&guard.file)
                    .map_err(|e| format!("序列化流量统计失败: {}", e))?;
            }
            guard.dirty = false;
            guard.dirty_since_ms = None;
            json
        };
        if let Err(e) = atomic_write_str(&self.path, &snapshot_json) {
            if let Ok(mut guard) = self.inner.lock() {
                guard.dirty = true;
                if guard.dirty_since_ms.is_none() {
                    guard.dirty_since_ms = Some(Utc::now().timestamp_millis());
                }
            }
            return Err(e);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct LocalTempDir(PathBuf);

    impl LocalTempDir {
        fn create(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("sparklex-{}-{}", prefix, Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }

    impl Drop for LocalTempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sample_conn(id: &str, proc_name: &str, chains: &[&str], up: u64, down: u64) -> ConnectionItem {
        ConnectionItem {
            id: id.to_string(),
            host: "api.openai.com".to_string(),
            destination_ip: "104.18.1.1".to_string(),
            destination_port: "443".to_string(),
            network: "tcp".to_string(),
            process: proc_name.to_string(),
            process_path: format!("C:\\Apps\\{}", proc_name),
            rule: "DOMAIN-SUFFIX".to_string(),
            rule_payload: "openai.com".to_string(),
            chains: chains.iter().map(|s| s.to_string()).collect(),
            upload: up,
            download: down,
            start: "2026-12-17T00:00:00Z".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn aggregates_only_proxied_deltas_and_persists_json() {
        let dir = LocalTempDir::create("traffic-stats");
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let base_ms = (Utc::now().timestamp_millis() / 3_600_000) * 3_600_000; // aligned hour boundary
        let h = to_hour_epoch(base_ms);

        let ep = store.current_epoch();
        store.reconcile_connections(
            ep,
            &[
                sample_conn("c1", "Cursor.exe", &["HK-01", "PROXY"], 100, 400),
                sample_conn("c2", "WeChat.exe", &["DIRECT"], 9999, 9999),
            ],
            base_ms,
        );
        // Delta update on c1
        store.reconcile_connections(
            ep,
            &[sample_conn("c1", "Cursor.exe", &["HK-01", "PROXY"], 250, 900)],
            base_ms + 5000,
        );
        store.flush_if_dirty().expect("flush ok");

        let reloaded = TrafficStatsStore::load_from_dir(&dir.0);
        let report = reloaded.query(&[TrafficBucketWindow {
            start_hour_epoch: h,
            end_hour_epoch: h + 1,
            label: "00:00".to_string(),
        }]);
        assert_eq!(report.total_upload_bytes, 250);
        assert_eq!(report.total_download_bytes, 900);
        assert_eq!(report.total_connections, 1);
        assert_eq!(report.proxies.len(), 1);
        assert_eq!(report.proxies[0].proxy_name, "HK-01");
        assert_eq!(report.apps.len(), 1);
        assert_eq!(report.apps[0].process_name, "Cursor.exe");
    }

    #[test]
    fn clear_epoch_blocks_stale_reconcile_writeback() {
        let dir = LocalTempDir::create("traffic-clear");
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let base_ms = (Utc::now().timestamp_millis() / 3_600_000) * 3_600_000;
        let h = to_hour_epoch(base_ms);

        let stale_epoch = store.current_epoch();
        store.reconcile_connections(
            stale_epoch,
            &[sample_conn("c1", "Antigravity.exe", &["SG-01", "PROXY"], 500, 1500)],
            base_ms,
        );
        store.clear().expect("clear ok");

        // Simulates an async /connections response that started before clear()
        store.reconcile_connections(
            stale_epoch,
            &[sample_conn("c1", "Antigravity.exe", &["SG-01", "PROXY"], 900, 2500)],
            base_ms + 1000,
        );

        let report = store.query(&[TrafficBucketWindow {
            start_hour_epoch: h,
            end_hour_epoch: h + 1,
            label: "00:00".to_string(),
        }]);
        assert_eq!(report.total_upload_bytes, 0);
        assert_eq!(report.total_download_bytes, 0);
        assert_eq!(report.total_connections, 0);
    }

    #[test]
    fn inverted_query_window_does_not_panic_and_returns_zero() {
        let dir = LocalTempDir::create("traffic-inverted");
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let report = store.query(&[TrafficBucketWindow {
            start_hour_epoch: 500,
            end_hour_epoch: 100,
            label: "inverted".to_string(),
        }]);
        assert_eq!(report.total_upload_bytes, 0);
        assert_eq!(report.total_download_bytes, 0);
        assert_eq!(report.buckets.len(), 1);
        assert_eq!(report.buckets[0].upload_bytes, 0);
    }

    #[test]
    fn clear_preserves_open_connection_baseline_and_ignores_cursor_rewind() {
        let dir = LocalTempDir::create("traffic-baseline");
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let base_ms = (Utc::now().timestamp_millis() / 3_600_000) * 3_600_000;
        let h = to_hour_epoch(base_ms);

        let ep1 = store.current_epoch();
        store.reconcile_connections(
            ep1,
            &[sample_conn("c1", "Cursor.exe", &["HK-01", "PROXY"], 500, 1500)],
            base_ms,
        );
        store.clear().expect("clear ok");

        // After clear, still-open connection c1 advances to 620 / 1800: only +120 / +300 delta counts!
        let ep2 = store.current_epoch();
        store.reconcile_connections(
            ep2,
            &[sample_conn("c1", "Cursor.exe", &["HK-01", "PROXY"], 620, 1800)],
            base_ms + 1000,
        );
        // Out-of-order smaller snapshot (400 / 1200) must neither add delta nor rewind cursor
        store.reconcile_connections(
            ep2,
            &[sample_conn("c1", "Cursor.exe", &["HK-01", "PROXY"], 400, 1200)],
            base_ms + 2000,
        );

        let report = store.query(&[TrafficBucketWindow {
            start_hour_epoch: h,
            end_hour_epoch: h + 1,
            label: "00:00".to_string(),
        }]);
        assert_eq!(report.total_upload_bytes, 120);
        assert_eq!(report.total_download_bytes, 300);
    }

    #[test]
    fn nic_samples_seed_baseline_handle_wraparound_guard_reset_and_preserve_cursor_on_clear() {
        let dir = LocalTempDir::create("nic-stats");
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let base_ms = 1_765_000_000_000i64;
        let h = to_hour_epoch(base_ms);
        let w = [TrafficBucketWindow {
            start_hour_epoch: h,
            end_hour_epoch: h + 1,
            label: "00:00".to_string(),
        }];

        // First sample seeds baseline -> 0 delta
        store.ingest_nic_samples(
            &[PhysicalNicSample {
                if_index: 7,
                alias: "WLAN".to_string(),
                rx_bytes: u64::MAX - 100,
                tx_bytes: 5000,
                is_physical: true,
                connected: true,
                description: "Wi-Fi".to_string(),
            }],
            base_ms,
        );
        // 64-bit wraparound on rx (+201), normal +400 on tx
        store.ingest_nic_samples(
            &[PhysicalNicSample {
                if_index: 7,
                alias: "WLAN".to_string(),
                rx_bytes: 100,
                tx_bytes: 5400,
                is_physical: true,
                connected: true,
                description: "Wi-Fi".to_string(),
            }],
            base_ms + 2000,
        );
        // Implausible reset jump (> 2 GiB) -> skipped, cursor re-seeded
        store.ingest_nic_samples(
            &[PhysicalNicSample {
                if_index: 7,
                alias: "WLAN".to_string(),
                rx_bytes: 3_000_000_000,
                tx_bytes: 5400,
                is_physical: true,
                connected: true,
                description: "Wi-Fi".to_string(),
            }],
            base_ms + 4000,
        );
        let r1 = store.query_with_source(&w, "nic");
        assert_eq!(r1.total_download_bytes, 201);
        assert_eq!(r1.total_upload_bytes, 400);
        assert_eq!(r1.nics[0].nic_name, "WLAN");

        // Clear clears nic_buckets while preserving cursor
        store.clear().unwrap();
        store.ingest_nic_samples(
            &[PhysicalNicSample {
                if_index: 7,
                alias: "WLAN".to_string(),
                rx_bytes: 3_000_000_500,
                tx_bytes: 5600,
                is_physical: true,
                connected: true,
                description: "Wi-Fi".to_string(),
            }],
            base_ms + 6000,
        );
        let r2 = store.query_with_source(&w, "nic");
        assert_eq!(r2.total_download_bytes, 500);
        assert_eq!(r2.total_upload_bytes, 200);
    }

    #[test]
    fn reconcile_no_flush_defers_write_and_signals_when_due() {
        let dir = LocalTempDir(std::env::temp_dir().join(format!("sx-noflush-{}", Uuid::new_v4())));
        std::fs::create_dir_all(&dir.0).unwrap();
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let base_ms = 1_735_000_000_000i64;
        let epoch = store.current_epoch();
        let first = ConnectionItem {
            id: "c1".into(),
            chains: vec!["PROXY".into(), "SG".into()],
            upload: 100,
            download: 200,
            ..Default::default()
        };
        assert!(!store.reconcile_connections_no_flush(epoch, &[first.clone()], base_ms));
        assert!(!dir.0.join(TRAFFIC_STATS_FILE).is_file());

        let second = ConnectionItem {
            upload: 300,
            download: 500,
            ..first
        };
        assert!(store.reconcile_connections_no_flush(
            epoch,
            &[second],
            base_ms + FLUSH_INTERVAL_MS + 1
        ));
        store.flush_if_dirty().unwrap();
        assert!(dir.0.join(TRAFFIC_STATS_FILE).is_file());
    }

    #[test]
    fn nic_selector_filters_physical_all_and_virtual_without_double_counting() {
        let dir = LocalTempDir::create("nic-selector");
        let store = TrafficStatsStore::load_from_dir(&dir.0);
        let base_ms = 1_765_000_000_000i64;
        let h = to_hour_epoch(base_ms);
        let w = [TrafficBucketWindow {
            start_hour_epoch: h,
            end_hour_epoch: h + 1,
            label: "00:00".to_string(),
        }];

        let samples_t0 = vec![
            PhysicalNicSample {
                if_index: 1,
                alias: "WLAN".into(),
                rx_bytes: 1000,
                tx_bytes: 500,
                is_physical: true,
                connected: true,
                description: "Wi-Fi".into(),
            },
            PhysicalNicSample {
                if_index: 2,
                alias: "以太网".into(),
                rx_bytes: 2000,
                tx_bytes: 1000,
                is_physical: true,
                connected: true,
                description: "Ethernet".into(),
            },
            PhysicalNicSample {
                if_index: 40,
                alias: "et_mesh0".into(),
                rx_bytes: 5000,
                tx_bytes: 3000,
                is_physical: false,
                connected: true,
                description: "EasyTier Wintun".into(),
            },
        ];
        store.ingest_nic_samples(&samples_t0, base_ms);

        // Seeded NICs appear with metadata even before deltas arrive
        let initial = store.query_with_options(&w, "nic", None);
        assert_eq!(initial.nics.len(), 3);
        assert_eq!(initial.nics[0].nic_name, "WLAN");
        assert!(initial.nics[0].is_physical);
        assert_eq!(initial.nics[2].nic_name, "et_mesh0");
        assert!(!initial.nics[2].is_physical);

        let samples_t1 = vec![
            PhysicalNicSample {
                rx_bytes: 1300,
                tx_bytes: 600,
                ..samples_t0[0].clone()
            },
            PhysicalNicSample {
                rx_bytes: 2200,
                tx_bytes: 1050,
                ..samples_t0[1].clone()
            },
            PhysicalNicSample {
                rx_bytes: 5900,
                tx_bytes: 3400,
                ..samples_t0[2].clone()
            },
        ];
        store.ingest_nic_samples(&samples_t1, base_ms + 2000);

        // Default all_physical excludes virtual et_mesh0
        let r_phys = store.query_with_options(&w, "nic", Some("all_physical"));
        assert_eq!(r_phys.selected_nic, "all_physical");
        assert_eq!(r_phys.total_download_bytes, 500);
        assert_eq!(r_phys.total_upload_bytes, 150);

        // all_nics sums physical + virtual
        let r_all = store.query_with_options(&w, "nic", Some("all_nics"));
        assert_eq!(r_all.total_download_bytes, 1400);
        assert_eq!(r_all.total_upload_bytes, 550);

        // Single physical NIC
        let r_eth = store.query_with_options(&w, "nic", Some("以太网"));
        assert_eq!(r_eth.total_download_bytes, 200);
        assert_eq!(r_eth.total_upload_bytes, 50);

        // Single virtual NIC
        let r_et = store.query_with_options(&w, "nic", Some("et_mesh0"));
        assert_eq!(r_et.total_download_bytes, 900);
        assert_eq!(r_et.total_upload_bytes, 400);

        // Empty seed_known_nics is a no-op (never flips live NICs offline)
        store.seed_known_nics(&[]);
        let after_empty = store.query_with_options(&w, "nic", None);
        assert!(after_empty.nics.iter().all(|n| n.connected));

        // Combined mode uses max(selected_nic, proxy)
        let ep = store.current_epoch();
        store.reconcile_connections(
            ep,
            &[sample_conn("c1", "Cursor.exe", &["HK-01", "PROXY"], 300, 500)],
            base_ms + 3000,
        );
        let r_comb_eth = store.query_with_options(&w, "combined", Some("以太网"));
        assert_eq!(r_comb_eth.total_download_bytes, 500); // max(200, 500)
        assert_eq!(r_comb_eth.total_upload_bytes, 300);   // max(50, 300)
        let r_comb_et = store.query_with_options(&w, "combined", Some("et_mesh0"));
        assert_eq!(r_comb_et.total_download_bytes, 900);  // max(900, 500)
        assert_eq!(r_comb_et.total_upload_bytes, 400);    // max(400, 300)

        // Mark an adapter disconnected, then verify clear() prunes disconnected while retaining connected + cursors
        store.seed_known_nics(&samples_t1[..2]);
        store.clear().expect("clear ok");
        let after_clear = store.query_with_options(&w, "nic", None);
        assert_eq!(after_clear.nics.len(), 2);
        assert!(after_clear.nics.iter().all(|n| n.nic_name != "et_mesh0"));

        // Persisted historical virtual adapter without nic_meta infers is_physical=false, connected=false
        {
            let mut g = store.inner.lock().unwrap();
            g.file.nic_buckets.entry(h).or_default().nics.insert(
                "et_99_old".into(),
                CounterPair {
                    upload_bytes: 11,
                    download_bytes: 22,
                    count: 1,
                },
            );
        }
        let r_hist = store.query_with_options(&w, "nic", None);
        let old_et = r_hist.nics.iter().find(|n| n.nic_name == "et_99_old").unwrap();
        assert!(!old_et.is_physical);
        assert!(!old_et.connected);
    }
}
