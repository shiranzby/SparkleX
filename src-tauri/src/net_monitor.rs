use chrono::Utc;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use crate::models::{AppSettings, ConnectionItem, SystemConnectionsSnapshot};

const MAX_SYSTEM_CONNECTIONS: usize = 400;
const IDLE_UDP_NOISE_PORTS: &[u16] = &[137, 138, 1900, 5353, 5355];
const MAX_PLAUSIBLE_NIC_TICK_DELTA: u64 = 10_000_000_000;

#[derive(Debug, Clone)]
struct TrackedSocketEntry {
    first_seen_rfc3339: String,
    upload: u64,
    download: u64,
    estats_enabled: bool,
}

#[derive(Debug, Default)]
struct SystemSocketState {
    sockets: HashMap<String, TrackedSocketEntry>,
    set_estats_denied: bool,
    last_nic_sample_at: Option<Instant>,
    last_nic_up_bps: u64,
    last_nic_down_bps: u64,
    nic_cursors: HashMap<u32, (u64, u64)>,
    nic_session_upload: u64,
    nic_session_download: u64,
}

fn snapshot_mutex() -> &'static Mutex<()> {
    static SNAP_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    SNAP_MUTEX.get_or_init(|| Mutex::new(()))
}

fn socket_tracker() -> &'static Mutex<SystemSocketState> {
    static TRACKER: OnceLock<Mutex<SystemSocketState>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(SystemSocketState::default()))
}

pub(crate) fn is_virtual_adapter(alias: &str, descr: &str) -> bool {
    const VIRTUAL_KEYWORDS: &[&str] = &[
        "virtual",
        "hyper-v",
        "vmware",
        "virtualbox",
        "wintun",
        "clash",
        "mihomo",
        "sing-box",
        "tap-windows",
        "tailscale",
        "zerotier",
        "easytier",
        "npcap",
        "loopback",
        "bluetooth",
        "openvpn",
        "wireguard",
        "nordlynx",
        "mullvad",
        "proton",
        "docker",
        "wsl",
        "teredo",
        "isatap",
        "vpn",
        "wi-fi direct",
        "microsoft hosted",
        "ras async",
        "miniport",
        "qos packet",
        "wfp ",
        "kernel debug",
    ];
    let combined = format!("{} {}", alias, descr).to_ascii_lowercase();
    let alias_lower = alias.trim().to_ascii_lowercase();
    alias_lower.starts_with("et_")
        || alias_lower.starts_with("vethernet")
        || VIRTUAL_KEYWORDS.iter().any(|kw| combined.contains(kw))
}

pub(crate) fn should_include_nic_row(
    alias: &str,
    connected: bool,
    in_octets: u64,
    out_octets: u64,
) -> bool {
    let lower = alias.trim().to_ascii_lowercase();
    let is_pseudo =
        lower.starts_with("本地连接*") || lower.starts_with("local area connection*");
    if is_pseudo && in_octets == 0 && out_octets == 0 {
        return false;
    }
    if !connected && in_octets == 0 && out_octets == 0 {
        return false;
    }
    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhysicalNicSample {
    pub if_index: u32,
    pub alias: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub is_physical: bool,
    pub connected: bool,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawSocketEntry {
    pub protocol: &'static str, // "tcp" | "udp"
    pub local_ip: IpAddr,
    pub local_port: u16,
    pub remote_ip: Option<IpAddr>,
    pub remote_port: Option<u16>,
    pub owning_pid: u32,
    pub state_label: &'static str,
    pub raw_tcp_state: u32,
    pub local_scope_id: u32,
    pub remote_scope_id: u32,
}

#[derive(Debug, Clone)]
pub struct ProxyListenerMeta {
    pub port: u16,
    pub pid: u32,
    pub process_name: String,
    pub is_managed_core: bool,
}

fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6)),
        v4 => v4,
    }
}

/// Attributes a raw OS TCP/UDP socket into one of:
/// - `LOCAL-PROXY` (local app -> local proxy listener such as `:7890` `Sparkle.exe`)
/// - `PROXY-UPSTREAM` (proxy process -> external remote endpoint over a NIC)
/// - `NIC-DIRECT` (any other process -> non-loopback remote endpoint over a NIC)
/// Returns `None` for pure non-proxy loopback IPC or idle wildcard UDP daemon noise.
pub fn attribute_socket_entry(
    entry: &RawSocketEntry,
    captured_at: &str,
    nic_by_ipv4: &HashMap<Ipv4Addr, String>,
    proxy_by_port: &HashMap<u16, ProxyListenerMeta>,
    proxy_pids: &HashSet<u32>,
    proc_info: &HashMap<u32, (String, String)>,
) -> Option<ConnectionItem> {
    let local_ip = canonical_ip(entry.local_ip);
    let nic_alias = match local_ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback() {
                "Loopback".to_string()
            } else {
                nic_by_ipv4
                    .get(&v4)
                    .cloned()
                    .unwrap_or_else(|| "本机网卡".to_string())
            }
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                "Loopback".to_string()
            } else {
                "本机 IPv6".to_string()
            }
        }
    };

    let (process, process_path) = proc_info
        .get(&entry.owning_pid)
        .cloned()
        .unwrap_or_else(|| (format!("PID {}", entry.owning_pid), String::new()));

    // Check if TCP remote is loopback -> proxy listener vs ignored IPC noise
    let (dest_ip_str, dest_port_str, chains, rule, rule_payload, iface_name, conn_type) =
        if let (Some(raw_rem_ip), Some(rem_port)) = (entry.remote_ip, entry.remote_port) {
            let rem_ip = canonical_ip(raw_rem_ip);
            if rem_ip.is_unspecified() && rem_port == 0 {
                return None;
            }
            if rem_ip.is_loopback() {
                let Some(listener) = proxy_by_port.get(&rem_port) else {
                    return None;
                };
                let label = if listener.is_managed_core {
                    format!("托管内核 (:{})", listener.port)
                } else {
                    format!("外部代理 (:{} · {})", listener.port, listener.process_name)
                };
                (
                    rem_ip.to_string(),
                    rem_port.to_string(),
                    vec![label],
                    "LOCAL-PROXY".to_string(),
                    format!("{}:{}", rem_ip, listener.port),
                    format!("本地代理 :{}", listener.port),
                    "sys-proxy-in".to_string(),
                )
            } else if proxy_pids.contains(&entry.owning_pid) {
                (
                    rem_ip.to_string(),
                    rem_port.to_string(),
                    vec![format!("代理出站 ({} · {})", process, nic_alias)],
                    "PROXY-UPSTREAM".to_string(),
                    nic_alias.clone(),
                    nic_alias.clone(),
                    "sys-proxy-out".to_string(),
                )
            } else {
                (
                    rem_ip.to_string(),
                    rem_port.to_string(),
                    vec!["DIRECT".to_string(), format!("网卡直连 ({})", nic_alias)],
                    "NIC-DIRECT".to_string(),
                    nic_alias.clone(),
                    nic_alias.clone(),
                    "sys-nic-direct".to_string(),
                )
            }
        } else {
            // Connectionless UDP socket bound to a real non-loopback NIC address
            if local_ip.is_loopback()
                || local_ip.is_unspecified()
                || IDLE_UDP_NOISE_PORTS.contains(&entry.local_port)
            {
                return None;
            }
            (
                "*".to_string(),
                "0".to_string(),
                vec!["DIRECT".to_string(), format!("UDP 监听 ({})", nic_alias)],
                "NIC-DIRECT".to_string(),
                nic_alias.clone(),
                nic_alias.clone(),
                "sys-udp".to_string(),
            )
        };

    let host = if dest_ip_str == "*" {
        format!("{}:{} (UDP)", local_ip, entry.local_port)
    } else {
        dest_ip_str.clone()
    };

    Some(ConnectionItem {
        id: format!(
            "sys-{}-{}-{}-{}-{}-{}",
            entry.protocol,
            entry.owning_pid,
            local_ip,
            entry.local_port,
            dest_ip_str,
            dest_port_str
        ),
        host,
        destination_ip: dest_ip_str,
        destination_port: dest_port_str,
        network: entry.protocol.to_string(),
        process,
        process_path,
        rule,
        rule_payload,
        chains,
        upload: 0,
        download: 0,
        start: captured_at.to_string(),
        source_ip: local_ip.to_string(),
        source_port: entry.local_port.to_string(),
        inbound_name: entry.state_label.to_string(),
        inbound_ip: local_ip.to_string(),
        inbound_port: entry.local_port.to_string(),
        conn_type,
        dns_mode: "system".to_string(),
        sniff_host: String::new(),
        special_proxy: String::new(),
        interface_name: iface_name,
        uid: Some(entry.owning_pid),
    })
}

#[cfg(target_os = "windows")]
mod win_sockets {
    use super::*;
    use crate::toolbox::parse_tcp_listener_rows;
    use windows::Win32::NetworkManagement::IpHelper::{
        FreeMibTable, GetExtendedTcpTable, GetExtendedUdpTable, GetIfEntry, GetIfTable2,
        GetIpAddrTable, GetPerTcp6ConnectionEStats, GetPerTcpConnectionEStats,
        SetPerTcp6ConnectionEStats, SetPerTcpConnectionEStats, TcpConnectionEstatsData,
        MIB_IFROW, MIB_IF_TABLE2, MIB_IPADDRROW_XP, MIB_IPADDRTABLE, MIB_TCP6ROW,
        MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_LH, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE, MIB_TCP_STATE_CLOSE_WAIT, MIB_TCP_STATE_ESTAB,
        MIB_TCP_STATE_FIN_WAIT1, MIB_TCP_STATE_FIN_WAIT2, MIB_TCP_STATE_SYN_RCVD,
        MIB_TCP_STATE_SYN_SENT, MIB_UDP6ROW_OWNER_PID, MIB_UDP6TABLE_OWNER_PID,
        MIB_UDPROW_OWNER_PID, MIB_UDPTABLE_OWNER_PID, TCP_ESTATS_DATA_ROD_v0,
        TCP_ESTATS_DATA_RW_v0, TCP_TABLE_OWNER_PID_ALL, UDP_TABLE_OWNER_PID,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::Networking::WinSock::IN6_ADDR;

    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const ERROR_ACCESS_DENIED: u32 = 5;
    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;

    fn utf16_cstr(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end]).trim().to_string()
    }

    pub fn query_tcp_estats(
        raw_local_ip: IpAddr,
        local_port: u16,
        raw_remote_ip: IpAddr,
        remote_port: u16,
        raw_tcp_state: u32,
        local_scope_id: u32,
        remote_scope_id: u32,
        allow_enable: bool,
        already_enabled: bool,
    ) -> (Option<(u64, u64)>, bool, bool) {
        if raw_tcp_state == 0 {
            return (None, false, false);
        }

        let rw_on = TCP_ESTATS_DATA_RW_v0 {
            EnableCollection: true,
        };
        let rw_on_bytes = unsafe {
            std::slice::from_raw_parts(
                (&rw_on as *const TCP_ESTATS_DATA_RW_v0).cast::<u8>(),
                std::mem::size_of::<TCP_ESTATS_DATA_RW_v0>(),
            )
        };

        let mut rw_buf = [0u8; std::mem::size_of::<TCP_ESTATS_DATA_RW_v0>()];
        let mut rod_buf = [0u8; std::mem::size_of::<TCP_ESTATS_DATA_ROD_v0>()];

        match (raw_local_ip, raw_remote_ip) {
            (IpAddr::V4(lip), IpAddr::V4(rip)) => {
                let mut row = MIB_TCPROW_LH::default();
                row.Anonymous.State = MIB_TCP_STATE(raw_tcp_state as i32);
                row.dwLocalAddr = u32::from_ne_bytes(lip.octets());
                row.dwLocalPort = local_port.to_be() as u32;
                row.dwRemoteAddr = u32::from_ne_bytes(rip.octets());
                row.dwRemotePort = remote_port.to_be() as u32;

                let mut denied = false;
                let mut enabled = already_enabled;
                if allow_enable && !already_enabled {
                    let set_rc = unsafe {
                        SetPerTcpConnectionEStats(&row, TcpConnectionEstatsData, rw_on_bytes, 0, 0)
                    };
                    if set_rc == ERROR_ACCESS_DENIED {
                        denied = true;
                    } else if set_rc == 0 {
                        enabled = true;
                    }
                }

                let rc = unsafe {
                    GetPerTcpConnectionEStats(
                        &row,
                        TcpConnectionEstatsData,
                        Some(&mut rw_buf),
                        0,
                        None,
                        0,
                        Some(&mut rod_buf),
                        0,
                    )
                };
                if rc == 0 {
                    // Read raw kernel byte directly rather than materializing potentially non-0/1 Rust bool
                    if rw_buf[0] != 0 {
                        let rod = unsafe {
                            std::ptr::read_unaligned(
                                rod_buf.as_ptr().cast::<TCP_ESTATS_DATA_ROD_v0>(),
                            )
                        };
                        return (Some((rod.DataBytesOut, rod.DataBytesIn)), true, denied);
                    }
                    return (None, false, denied);
                }
                (None, enabled, denied)
            }
            (IpAddr::V6(lip), IpAddr::V6(rip)) => {
                let mut l_in6 = IN6_ADDR::default();
                l_in6.u.Byte = lip.octets();
                let mut r_in6 = IN6_ADDR::default();
                r_in6.u.Byte = rip.octets();
                let row = MIB_TCP6ROW {
                    State: MIB_TCP_STATE(raw_tcp_state as i32),
                    LocalAddr: l_in6,
                    dwLocalScopeId: local_scope_id,
                    dwLocalPort: local_port.to_be() as u32,
                    RemoteAddr: r_in6,
                    dwRemoteScopeId: remote_scope_id,
                    dwRemotePort: remote_port.to_be() as u32,
                };

                let mut denied = false;
                let mut enabled = already_enabled;
                if allow_enable && !already_enabled {
                    let set_rc = unsafe {
                        SetPerTcp6ConnectionEStats(&row, TcpConnectionEstatsData, rw_on_bytes, 0, 0)
                    };
                    if set_rc == ERROR_ACCESS_DENIED {
                        denied = true;
                    } else if set_rc == 0 {
                        enabled = true;
                    }
                }

                let rc = unsafe {
                    GetPerTcp6ConnectionEStats(
                        &row,
                        TcpConnectionEstatsData,
                        Some(&mut rw_buf),
                        0,
                        None,
                        0,
                        Some(&mut rod_buf),
                        0,
                    )
                };
                if rc == 0 {
                    if rw_buf[0] != 0 {
                        let rod = unsafe {
                            std::ptr::read_unaligned(
                                rod_buf.as_ptr().cast::<TCP_ESTATS_DATA_ROD_v0>(),
                            )
                        };
                        return (Some((rod.DataBytesOut, rod.DataBytesIn)), true, denied);
                    }
                    return (None, false, denied);
                }
                (None, enabled, denied)
            }
            _ => (None, false, false),
        }
    }

    fn tcp_state_label(raw_state: u32) -> Option<&'static str> {
        if raw_state == MIB_TCP_STATE_ESTAB.0 as u32 {
            Some("ESTAB")
        } else if raw_state == MIB_TCP_STATE_SYN_SENT.0 as u32 {
            Some("SYN_SENT")
        } else if raw_state == MIB_TCP_STATE_SYN_RCVD.0 as u32 {
            Some("SYN_RCVD")
        } else if raw_state == MIB_TCP_STATE_CLOSE_WAIT.0 as u32 {
            Some("CLOSE_WAIT")
        } else if raw_state == MIB_TCP_STATE_FIN_WAIT1.0 as u32 {
            Some("FIN_WAIT1")
        } else if raw_state == MIB_TCP_STATE_FIN_WAIT2.0 as u32 {
            Some("FIN_WAIT2")
        } else {
            None
        }
    }

    fn friendly_if_alias(if_row: &MIB_IFROW, ip: Ipv4Addr) -> String {
        if ip.is_loopback() || if_row.dwType == 24 {
            return "Loopback".to_string();
        }
        let descr_len = (if_row.dwDescrLen as usize).min(if_row.bDescr.len());
        let descr = String::from_utf8_lossy(&if_row.bDescr[..descr_len])
            .trim_matches('\0')
            .trim()
            .to_string();
        let lower = descr.to_ascii_lowercase();
        if if_row.dwType == 71 || lower.contains("wi-fi") || lower.contains("wireless") || lower.contains("wlan") {
            return "WLAN".to_string();
        }
        if if_row.dwType == 6 && !lower.contains("virtual") && !lower.contains("hyper-v") && !lower.contains("loopback") {
            return "以太网".to_string();
        }
        if !descr.is_empty() {
            return descr.chars().take(24).collect();
        }
        format!("网卡 #{}", if_row.dwIndex)
    }

    pub fn collect_nic_aliases() -> (HashMap<Ipv4Addr, String>, Vec<String>) {
        let mut map = HashMap::new();
        let mut adapters = Vec::new();
        let mut seen_adapters = HashSet::new();
        let mut size: u32 = 0;

        let first = unsafe { GetIpAddrTable(None, &mut size, false) };
        if first != ERROR_INSUFFICIENT_BUFFER || size == 0 {
            return (map, adapters);
        }

        let word_len = (size as usize)
            .div_ceil(std::mem::size_of::<u32>())
            .max(1);
        let mut words = vec![0u32; word_len];
        let mut actual_size =
            u32::try_from(words.len() * std::mem::size_of::<u32>()).unwrap_or(size);
        let rc = unsafe {
            GetIpAddrTable(
                Some(words.as_mut_ptr() as *mut MIB_IPADDRTABLE),
                &mut actual_size,
                false,
            )
        };
        if rc != 0 {
            return (map, adapters);
        }

        let mut alias_cache: HashMap<u32, String> = HashMap::new();
        parse_tcp_listener_rows::<MIB_IPADDRROW_XP>(
            &words,
            actual_size as usize,
            std::mem::offset_of!(MIB_IPADDRTABLE, table),
            |row| {
                let ip = Ipv4Addr::from(row.dwAddr.to_ne_bytes());
                if ip.is_unspecified() {
                    return;
                }
                let alias = alias_cache.entry(row.dwIndex).or_insert_with(|| {
                    let mut if_row = MIB_IFROW::default();
                    if_row.dwIndex = row.dwIndex;
                    if unsafe { GetIfEntry(&mut if_row) } == 0 {
                        return friendly_if_alias(&if_row, ip);
                    }
                    if ip.is_loopback() {
                        "Loopback".to_string()
                    } else {
                        format!("网卡 #{}", row.dwIndex)
                    }
                });
                if !ip.is_loopback() && seen_adapters.insert(alias.clone()) {
                    adapters.push(alias.clone());
                }
                map.insert(ip, alias.clone());
            },
        );
        adapters.sort();
        (map, adapters)
    }

    pub fn collect_physical_nic_counters() -> Vec<PhysicalNicSample> {
        struct MibTableGuard(*mut MIB_IF_TABLE2);
        impl Drop for MibTableGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        FreeMibTable(self.0.cast());
                    }
                }
            }
        }

        let mut out = Vec::new();
        let mut table_ptr: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        let rc = unsafe { GetIfTable2(&mut table_ptr) };
        if rc.0 != 0 || table_ptr.is_null() {
            return out;
        }
        let _guard = MibTableGuard(table_ptr);

        let mut alias_counts: HashMap<String, usize> = HashMap::new();
        let mut raw_rows: Vec<(u32, String, String, u64, u64, bool, bool)> = Vec::new();

        unsafe {
            let num = (*table_ptr).NumEntries as usize;
            let max_rows = (isize::MAX as usize) / std::mem::size_of::<windows::Win32::NetworkManagement::IpHelper::MIB_IF_ROW2>();
            if num > max_rows {
                return out;
            }
            let rows_ptr = std::ptr::addr_of!((*table_ptr).Table)
                .cast::<windows::Win32::NetworkManagement::IpHelper::MIB_IF_ROW2>();
            let slice = std::slice::from_raw_parts(rows_ptr, num);
            for row in slice {
                if row.Type == 24 {
                    // Skip software loopback interfaces
                    continue;
                }
                let flags = row.InterfaceAndOperStatusFlags._bitfield;
                let is_hw = (flags & 0x01) != 0;
                let is_filter = (flags & 0x02) != 0;
                if is_filter {
                    // Skip NDIS LWF filter sub-layers so bytes are never double-counted
                    continue;
                }
                let alias_raw = utf16_cstr(&row.Alias);
                let descr = utf16_cstr(&row.Description);
                let alias = if !alias_raw.is_empty() {
                    alias_raw
                } else if !descr.is_empty() {
                    descr.chars().take(28).collect()
                } else {
                    format!("网卡 #{}", row.InterfaceIndex)
                };
                let connected = row.OperStatus == IfOperStatusUp;
                let is_physical =
                    is_hw && (row.Type == 6 || row.Type == 71) && !is_virtual_adapter(&alias, &descr);
                // Count aliases across all non-loopback non-filter rows so ghost filtering never renames active adapters
                *alias_counts.entry(alias.clone()).or_insert(0) += 1;
                if !should_include_nic_row(&alias, connected, row.InOctets, row.OutOctets) {
                    // Hide dead disconnected zero-traffic adapters and idle pseudo-adapters
                    continue;
                }
                raw_rows.push((
                    row.InterfaceIndex,
                    alias,
                    descr,
                    row.InOctets,
                    row.OutOctets,
                    is_physical,
                    connected,
                ));
            }
        }

        for (if_index, alias, description, rx_bytes, tx_bytes, is_physical, connected) in raw_rows {
            let final_alias = if alias_counts.get(&alias).copied().unwrap_or(0) > 1 {
                format!("{} (#{})", alias, if_index)
            } else {
                alias
            };
            out.push(PhysicalNicSample {
                if_index,
                alias: final_alias,
                rx_bytes,
                tx_bytes,
                is_physical,
                connected,
                description,
            });
        }
        out.sort_by(|a, b| {
            b.is_physical
                .cmp(&a.is_physical)
                .then_with(|| b.connected.cmp(&a.connected))
                .then_with(|| a.alias.cmp(&b.alias))
        });
        out
    }

    /// Detects the active IPv4 default gateway via Win32 `GetBestRoute` for `1.1.1.1`.
    pub fn detect_default_gateway_ipv4() -> Option<Ipv4Addr> {
        #[repr(C)]
        #[derive(Default)]
        struct MibIpForwardRow {
            dw_forward_dest: u32,
            dw_forward_mask: u32,
            dw_forward_policy: u32,
            dw_forward_next_hop: u32,
            dw_forward_if_index: u32,
            dw_forward_type: u32,
            dw_forward_proto: u32,
            dw_forward_age: u32,
            dw_forward_next_hop_as: u32,
            dw_forward_metric1: u32,
            dw_forward_metric2: u32,
            dw_forward_metric3: u32,
            dw_forward_metric4: u32,
            dw_forward_metric5: u32,
        }
        #[link(name = "iphlpapi")]
        extern "system" {
            fn GetBestRoute(
                dw_dest_addr: u32,
                dw_source_addr: u32,
                p_best_route: *mut MibIpForwardRow,
            ) -> u32;
        }
        let mut row = MibIpForwardRow::default();
        let dest_addr = u32::from_ne_bytes([1, 1, 1, 1]);
        let rc = unsafe { GetBestRoute(dest_addr, 0, &mut row) };
        if rc != 0 {
            return None;
        }
        let gw = Ipv4Addr::from(row.dw_forward_next_hop.to_ne_bytes());
        if gw.is_unspecified() || gw.is_loopback() {
            None
        } else {
            Some(gw)
        }
    }

    pub fn collect_active_sockets() -> Vec<RawSocketEntry> {
        let mut out = Vec::new();

        // TCP IPv4
        query_tcp_all::<MIB_TCPROW_OWNER_PID>(
            AF_INET,
            std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table),
            |row| {
                let state_label = tcp_state_label(row.dwState)?;
                let local_ip = IpAddr::V4(Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()));
                let remote_ip = IpAddr::V4(Ipv4Addr::from(row.dwRemoteAddr.to_ne_bytes()));
                out.push(RawSocketEntry {
                    protocol: "tcp",
                    local_ip,
                    local_port: u16::from_be(row.dwLocalPort as u16),
                    remote_ip: Some(remote_ip),
                    remote_port: Some(u16::from_be(row.dwRemotePort as u16)),
                    owning_pid: row.dwOwningPid,
                    state_label,
                    raw_tcp_state: row.dwState,
                    local_scope_id: 0,
                    remote_scope_id: 0,
                });
                Some(())
            },
        );

        // TCP IPv6
        query_tcp_all::<MIB_TCP6ROW_OWNER_PID>(
            AF_INET6,
            std::mem::offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
            |row| {
                let state_label = tcp_state_label(row.dwState)?;
                let local_ip = IpAddr::V6(Ipv6Addr::from(row.ucLocalAddr));
                let remote_ip = IpAddr::V6(Ipv6Addr::from(row.ucRemoteAddr));
                out.push(RawSocketEntry {
                    protocol: "tcp",
                    local_ip,
                    local_port: u16::from_be(row.dwLocalPort as u16),
                    remote_ip: Some(remote_ip),
                    remote_port: Some(u16::from_be(row.dwRemotePort as u16)),
                    owning_pid: row.dwOwningPid,
                    state_label,
                    raw_tcp_state: row.dwState,
                    local_scope_id: row.dwLocalScopeId,
                    remote_scope_id: row.dwRemoteScopeId,
                });
                Some(())
            },
        );

        // UDP IPv4
        query_udp_all::<MIB_UDPROW_OWNER_PID>(
            AF_INET,
            std::mem::offset_of!(MIB_UDPTABLE_OWNER_PID, table),
            |row| {
                let local_ip = IpAddr::V4(Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()));
                out.push(RawSocketEntry {
                    protocol: "udp",
                    local_ip,
                    local_port: u16::from_be(row.dwLocalPort as u16),
                    remote_ip: None,
                    remote_port: None,
                    owning_pid: row.dwOwningPid,
                    state_label: "UDP",
                    raw_tcp_state: 0,
                    local_scope_id: 0,
                    remote_scope_id: 0,
                });
            },
        );

        // UDP IPv6
        query_udp_all::<MIB_UDP6ROW_OWNER_PID>(
            AF_INET6,
            std::mem::offset_of!(MIB_UDP6TABLE_OWNER_PID, table),
            |row| {
                let local_ip = IpAddr::V6(Ipv6Addr::from(row.ucLocalAddr));
                out.push(RawSocketEntry {
                    protocol: "udp",
                    local_ip,
                    local_port: u16::from_be(row.dwLocalPort as u16),
                    remote_ip: None,
                    remote_port: None,
                    owning_pid: row.dwOwningPid,
                    state_label: "UDP",
                    raw_tcp_state: 0,
                    local_scope_id: 0,
                    remote_scope_id: 0,
                });
            },
        );

        out
    }

    fn query_tcp_all<Row: Copy>(
        address_family: u32,
        rows_offset: usize,
        mut on_row: impl FnMut(Row) -> Option<()>,
    ) {
        let mut size: u32 = 0;
        let first = unsafe {
            GetExtendedTcpTable(None, &mut size, false, address_family, TCP_TABLE_OWNER_PID_ALL, 0)
        };
        if first != ERROR_INSUFFICIENT_BUFFER || size == 0 {
            return;
        }
        let word_len = (size as usize)
            .div_ceil(std::mem::size_of::<u32>())
            .max(1);
        let mut words = vec![0u32; word_len];
        let mut actual_size =
            u32::try_from(words.len() * std::mem::size_of::<u32>()).unwrap_or(size);
        let rc = unsafe {
            GetExtendedTcpTable(
                Some(words.as_mut_ptr() as *mut _),
                &mut actual_size,
                false,
                address_family,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if rc == 0 {
            parse_tcp_listener_rows::<Row>(&words, actual_size as usize, rows_offset, |row| {
                let _ = on_row(row);
            });
        }
    }

    fn query_udp_all<Row: Copy>(
        address_family: u32,
        rows_offset: usize,
        mut on_row: impl FnMut(Row),
    ) {
        let mut size: u32 = 0;
        let first = unsafe {
            GetExtendedUdpTable(None, &mut size, false, address_family, UDP_TABLE_OWNER_PID, 0)
        };
        if first != ERROR_INSUFFICIENT_BUFFER || size == 0 {
            return;
        }
        let word_len = (size as usize)
            .div_ceil(std::mem::size_of::<u32>())
            .max(1);
        let mut words = vec![0u32; word_len];
        let mut actual_size =
            u32::try_from(words.len() * std::mem::size_of::<u32>()).unwrap_or(size);
        let rc = unsafe {
            GetExtendedUdpTable(
                Some(words.as_mut_ptr() as *mut _),
                &mut actual_size,
                false,
                address_family,
                UDP_TABLE_OWNER_PID,
                0,
            )
        };
        if rc == 0 {
            parse_tcp_listener_rows::<Row>(&words, actual_size as usize, rows_offset, |row| {
                on_row(row);
            });
        }
    }
}

pub fn collect_system_connections_snapshot(
    settings: &AppSettings,
    core_running: bool,
) -> SystemConnectionsSnapshot {
    let captured_at = Utc::now().to_rfc3339();
    #[cfg(target_os = "windows")]
    {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System, UpdateKind};

        let inet = crate::toolbox::read_windows_internet_settings();
        let mut extra_ports = vec![settings.mixed_port];
        let sys_proxy_port = if inet.proxy_enable != 0 {
            inet.proxy_server
                .as_deref()
                .and_then(crate::toolbox::parse_windows_proxy_server_loopback_http)
                .map(|(_, p)| p)
        } else {
            None
        };
        if let Some(p) = sys_proxy_port {
            extra_ports.push(p);
        }

        let mut candidate_ports = vec![7890, 7891, 7897, 1080, 10808, 10809, 17890, 17897, 20170];
        candidate_ports.extend_from_slice(&extra_ports);
        candidate_ports.sort_unstable();
        candidate_ports.dedup();
        let bindings = crate::toolbox::resolve_port_bindings(&candidate_ports);

        let mut proxy_by_port: HashMap<u16, ProxyListenerMeta> = HashMap::new();
        let mut proxy_pids: HashSet<u32> = HashSet::new();
        for b in bindings {
            if b.port == settings.controller_port {
                continue;
            }
            let is_managed_core = core_running && b.port == settings.mixed_port;
            proxy_pids.insert(b.pid);
            proxy_by_port.insert(
                b.port,
                ProxyListenerMeta {
                    port: b.port,
                    pid: b.pid,
                    process_name: b.process_name,
                    is_managed_core,
                },
            );
        }

        // Prefer alive Windows System Proxy listener, else :7890, else lowest non-managed proxy port
        let primary_external = sys_proxy_port
            .and_then(|p| proxy_by_port.get(&p))
            .filter(|m| !m.is_managed_core)
            .or_else(|| proxy_by_port.get(&7890).filter(|m| !m.is_managed_core))
            .or_else(|| {
                proxy_by_port
                    .iter()
                    .filter(|(_, m)| !m.is_managed_core)
                    .min_by_key(|(port, _)| **port)
                    .map(|(_, m)| m)
            });

        let external_proxy_port = primary_external.map(|m| m.port);
        let external_proxy_process = primary_external.map(|m| m.process_name.clone());

        let (nic_by_ipv4, adapters) = win_sockets::collect_nic_aliases();
        let raw_sockets = win_sockets::collect_active_sockets();

        let unique_pids: Vec<Pid> = raw_sockets
            .iter()
            .map(|s| s.owning_pid)
            .collect::<HashSet<_>>()
            .into_iter()
            .map(Pid::from_u32)
            .collect();

        let mut sys = System::new_with_specifics(RefreshKind::new());
        if !unique_pids.is_empty() {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&unique_pids),
                false,
                ProcessRefreshKind::new().with_exe(UpdateKind::OnlyIfNotSet),
            );
        }

        let mut proc_info: HashMap<u32, (String, String)> = HashMap::new();
        for pid in unique_pids {
            if let Some(p) = sys.process(pid) {
                proc_info.insert(
                    pid.as_u32(),
                    (
                        p.name().to_string_lossy().to_string(),
                        p.exe()
                            .map(|e| e.to_string_lossy().to_string())
                            .unwrap_or_default(),
                    ),
                );
            }
        }

        let mut attributed: Vec<(ConnectionItem, RawSocketEntry)> = raw_sockets
            .iter()
            .filter_map(|entry| {
                let item = attribute_socket_entry(
                    entry,
                    &captured_at,
                    &nic_by_ipv4,
                    &proxy_by_port,
                    &proxy_pids,
                    &proc_info,
                )?;
                Some((item, entry.clone()))
            })
            .collect();

        // Prioritize LOCAL-PROXY -> PROXY-UPSTREAM -> ESTAB NIC-DIRECT -> UDP
        attributed.sort_by_key(|(c, _)| {
            let tier = match c.rule.as_str() {
                "LOCAL-PROXY" => 0,
                "PROXY-UPSTREAM" => 1,
                _ if c.network == "tcp" && c.inbound_name == "ESTAB" => 2,
                _ if c.network == "tcp" => 3,
                _ => 4,
            };
            (tier, c.process.to_ascii_lowercase(), c.destination_ip.clone())
        });
        attributed.truncate(MAX_SYSTEM_CONNECTIONS);

        // Deduplicate rare identical socket tuple IDs within the same snapshot
        let mut seen_ids: HashMap<String, usize> = HashMap::new();
        for (conn, _) in &mut attributed {
            let count = seen_ids
                .entry(conn.id.clone())
                .and_modify(|n| *n += 1)
                .or_insert(1);
            if *count > 1 {
                conn.id = format!("{}#{}", conn.id, *count);
            }
        }

        // Serialize tracker state updates so overlapping spawn_blocking calls never rewind cursors/rates
        let _snap_guard = snapshot_mutex().lock().unwrap_or_else(|e| e.into_inner());
        let nic_samples = win_sockets::collect_physical_nic_counters();
        let now_inst = Instant::now();
        let (mut allow_enable, prev_entries) = {
            let guard = socket_tracker().lock().unwrap_or_else(|e| e.into_inner());
            (!guard.set_estats_denied, guard.sockets.clone())
        };

        let mut any_denied = false;
        let mut estats_available = false;
        let mut next_entries: HashMap<String, TrackedSocketEntry> =
            HashMap::with_capacity(attributed.len());
        let mut connections: Vec<ConnectionItem> = Vec::with_capacity(attributed.len());

        for (mut conn, raw_entry) in attributed {
            let prev = prev_entries.get(&conn.id);
            let mut first_seen = prev
                .map(|p| p.first_seen_rfc3339.clone())
                .unwrap_or_else(|| captured_at.clone());
            let mut upload = prev.map(|p| p.upload).unwrap_or(0);
            let mut download = prev.map(|p| p.download).unwrap_or(0);
            let prev_estats_enabled = prev.map(|p| p.estats_enabled).unwrap_or(false);
            let mut estats_enabled = prev_estats_enabled;

            if conn.network == "tcp" && raw_entry.raw_tcp_state != 0 {
                if let (Some(rem_ip), Some(rem_port)) = (raw_entry.remote_ip, raw_entry.remote_port) {
                    let (bytes_opt, enabled_now, denied) = win_sockets::query_tcp_estats(
                        raw_entry.local_ip,
                        raw_entry.local_port,
                        rem_ip,
                        rem_port,
                        raw_entry.raw_tcp_state,
                        raw_entry.local_scope_id,
                        raw_entry.remote_scope_id,
                        allow_enable,
                        prev_estats_enabled,
                    );
                    if denied {
                        any_denied = true;
                        allow_enable = false;
                    }
                    estats_enabled = enabled_now;
                    if let Some((out_bytes, in_bytes)) = bytes_opt {
                        estats_available = true;
                        // Tuple reuse resets kernel counters
                        if out_bytes < upload || in_bytes < download {
                            first_seen = captured_at.clone();
                        }
                        upload = out_bytes;
                        download = in_bytes;
                    } else if prev_estats_enabled && !enabled_now {
                        first_seen = captured_at.clone();
                        upload = 0;
                        download = 0;
                    }
                }
            }

            conn.start = first_seen.clone();
            conn.upload = upload;
            conn.download = download;
            next_entries.insert(
                conn.id.clone(),
                TrackedSocketEntry {
                    first_seen_rfc3339: first_seen,
                    upload,
                    download,
                    estats_enabled,
                },
            );
            connections.push(conn);
        }

        let (nic_up_bps, nic_down_bps, nic_session_upload, nic_session_download) = {
            let mut guard = socket_tracker().lock().unwrap_or_else(|e| e.into_inner());
            if any_denied {
                guard.set_estats_denied = true;
            }
            guard.sockets = next_entries;

            let dt_secs = guard
                .last_nic_sample_at
                .map(|prev| now_inst.duration_since(prev).as_secs_f64())
                .unwrap_or(0.0);
            if guard.last_nic_sample_at.is_some() && dt_secs < 0.25 {
                // Keep prior cursors & rates on rapid overlapping polls
                (
                    guard.last_nic_up_bps,
                    guard.last_nic_down_bps,
                    guard.nic_session_upload,
                    guard.nic_session_download,
                )
            } else {
                let mut d_rx_total = 0u64;
                let mut d_tx_total = 0u64;
                for sample in &nic_samples {
                    let prev = guard
                        .nic_cursors
                        .insert(sample.if_index, (sample.rx_bytes, sample.tx_bytes));
                    if !sample.is_physical {
                        continue;
                    }
                    let Some((prev_rx, prev_tx)) = prev else {
                        continue;
                    };
                    if sample.rx_bytes >= prev_rx {
                        let dr = sample.rx_bytes - prev_rx;
                        if dr <= MAX_PLAUSIBLE_NIC_TICK_DELTA {
                            d_rx_total = d_rx_total.saturating_add(dr);
                        }
                    }
                    if sample.tx_bytes >= prev_tx {
                        let dt = sample.tx_bytes - prev_tx;
                        if dt <= MAX_PLAUSIBLE_NIC_TICK_DELTA {
                            d_tx_total = d_tx_total.saturating_add(dt);
                        }
                    }
                }
                guard.last_nic_sample_at = Some(now_inst);
                guard.nic_session_upload = guard.nic_session_upload.saturating_add(d_tx_total);
                guard.nic_session_download = guard.nic_session_download.saturating_add(d_rx_total);
                let up_bps = if dt_secs >= 0.25 {
                    (d_tx_total as f64 / dt_secs).round() as u64
                } else {
                    0
                };
                let down_bps = if dt_secs >= 0.25 {
                    (d_rx_total as f64 / dt_secs).round() as u64
                } else {
                    0
                };
                guard.last_nic_up_bps = up_bps;
                guard.last_nic_down_bps = down_bps;
                (
                    up_bps,
                    down_bps,
                    guard.nic_session_upload,
                    guard.nic_session_download,
                )
            }
        };

        SystemConnectionsSnapshot {
            captured_at,
            external_proxy_port,
            external_proxy_process,
            adapters,
            connections,
            estats_available,
            nic_up_bps,
            nic_down_bps,
            nic_session_upload,
            nic_session_download,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (settings, core_running);
        SystemConnectionsSnapshot {
            captured_at,
            external_proxy_port: None,
            external_proxy_process: None,
            adapters: Vec::new(),
            connections: Vec::new(),
            estats_available: false,
            nic_up_bps: 0,
            nic_down_bps: 0,
            nic_session_upload: 0,
            nic_session_download: 0,
        }
    }
}

pub fn collect_physical_nic_counters() -> Vec<PhysicalNicSample> {
    #[cfg(target_os = "windows")]
    {
        win_sockets::collect_physical_nic_counters()
    }
    #[cfg(not(target_os = "windows"))]
    {
        Vec::new()
    }
}

/// Fast non-loopback active socket counter without `sysinfo` process enumeration.
pub fn count_active_non_loopback_sockets() -> usize {
    #[cfg(target_os = "windows")]
    {
        win_sockets::collect_active_sockets()
            .into_iter()
            .filter(|s| {
                let Some(rip) = s.remote_ip else {
                    return false;
                };
                match canonical_ip(rip) {
                    IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_unspecified(),
                    IpAddr::V6(v6) => !v6.is_loopback() && !v6.is_unspecified(),
                }
            })
            .count()
    }
    #[cfg(not(target_os = "windows"))]
    {
        0
    }
}

pub fn detect_default_gateway_ipv4() -> Option<Ipv4Addr> {
    #[cfg(target_os = "windows")]
    {
        win_sockets::detect_default_gateway_ipv4()
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attributes_local_proxy_upstream_and_nic_direct_sockets_correctly() {
        let mut nic_by_ipv4 = HashMap::new();
        nic_by_ipv4.insert(Ipv4Addr::new(192, 168, 1, 20), "WLAN".to_string());

        let mut proxy_by_port = HashMap::new();
        proxy_by_port.insert(
            7890,
            ProxyListenerMeta {
                port: 7890,
                pid: 4200,
                process_name: "Sparkle.exe".to_string(),
                is_managed_core: false,
            },
        );
        let mut proxy_pids = HashSet::new();
        proxy_pids.insert(4200);

        let mut proc_info = HashMap::new();
        proc_info.insert(1001, ("chrome.exe".to_string(), r"C:\chrome.exe".to_string()));
        proc_info.insert(4200, ("Sparkle.exe".to_string(), r"C:\Sparkle.exe".to_string()));
        proc_info.insert(2002, ("Weixin.exe".to_string(), r"C:\Weixin.exe".to_string()));

        // 1. chrome -> 127.0.0.1:7890 => LOCAL-PROXY with deterministic tuple ID
        let to_proxy = RawSocketEntry {
            protocol: "tcp",
            local_ip: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            local_port: 51234,
            remote_ip: Some(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))),
            remote_port: Some(7890),
            owning_pid: 1001,
            state_label: "ESTAB",
            raw_tcp_state: 5,
            local_scope_id: 0,
            remote_scope_id: 0,
        };
        let c1 = attribute_socket_entry(
            &to_proxy,
            "2026-12-19T00:00:00Z",
            &nic_by_ipv4,
            &proxy_by_port,
            &proxy_pids,
            &proc_info,
        )
        .expect("local proxy socket");
        assert_eq!(c1.id, "sys-tcp-1001-127.0.0.1-51234-127.0.0.1-7890");
        assert_eq!(c1.rule, "LOCAL-PROXY");
        assert_eq!(c1.chains, vec!["外部代理 (:7890 · Sparkle.exe)"]);

        // 1b. IPv4-mapped IPv6 loopback (::ffff:127.0.0.1 -> :7890) => LOCAL-PROXY
        let mapped_v6 = RawSocketEntry {
            protocol: "tcp",
            local_ip: IpAddr::V6(Ipv4Addr::new(127, 0, 0, 1).to_ipv6_mapped()),
            local_port: 51240,
            remote_ip: Some(IpAddr::V6(Ipv4Addr::new(127, 0, 0, 1).to_ipv6_mapped())),
            remote_port: Some(7890),
            owning_pid: 1001,
            state_label: "ESTAB",
            raw_tcp_state: 5,
            local_scope_id: 0,
            remote_scope_id: 0,
        };
        let c1b = attribute_socket_entry(
            &mapped_v6,
            "2026-12-19T00:00:00Z",
            &nic_by_ipv4,
            &proxy_by_port,
            &proxy_pids,
            &proc_info,
        )
        .expect("mapped ipv6 local proxy socket");
        assert_eq!(c1b.rule, "LOCAL-PROXY");
        assert_eq!(c1b.rule_payload, "127.0.0.1:7890");

        // 2. chrome -> 127.0.0.1:59999 (non-proxy IPC) => ignored
        let ipc = RawSocketEntry {
            remote_port: Some(59999),
            ..to_proxy.clone()
        };
        assert!(attribute_socket_entry(
            &ipc,
            "2026-12-19T00:00:00Z",
            &nic_by_ipv4,
            &proxy_by_port,
            &proxy_pids,
            &proc_info,
        )
        .is_none());

        // 3. Sparkle.exe -> 203.0.113.50:443 => PROXY-UPSTREAM
        let upstream = RawSocketEntry {
            protocol: "tcp",
            local_ip: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)),
            local_port: 51235,
            remote_ip: Some(IpAddr::V4(Ipv4Addr::new(82, 109, 96, 150))),
            remote_port: Some(443),
            owning_pid: 4200,
            state_label: "ESTAB",
            raw_tcp_state: 5,
            local_scope_id: 0,
            remote_scope_id: 0,
        };
        let c3 = attribute_socket_entry(
            &upstream,
            "2026-12-19T00:00:00Z",
            &nic_by_ipv4,
            &proxy_by_port,
            &proxy_pids,
            &proc_info,
        )
        .expect("upstream socket");
        assert_eq!(c3.rule, "PROXY-UPSTREAM");
        assert!(c3.chains[0].contains("Sparkle.exe") && c3.chains[0].contains("WLAN"));

        // 4. Weixin.exe -> 183.3.226.35:443 => NIC-DIRECT (WLAN)
        let direct = RawSocketEntry {
            protocol: "tcp",
            local_ip: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)),
            local_port: 51236,
            remote_ip: Some(IpAddr::V4(Ipv4Addr::new(183, 3, 226, 35))),
            remote_port: Some(443),
            owning_pid: 2002,
            state_label: "ESTAB",
            raw_tcp_state: 5,
            local_scope_id: 0,
            remote_scope_id: 0,
        };
        let c4 = attribute_socket_entry(
            &direct,
            "2026-12-19T00:00:00Z",
            &nic_by_ipv4,
            &proxy_by_port,
            &proxy_pids,
            &proc_info,
        )
        .expect("direct nic socket");
        assert_eq!(c4.rule, "NIC-DIRECT");
        assert_eq!(c4.chains, vec!["DIRECT", "网卡直连 (WLAN)"]);
    }

    #[test]
    fn filters_dead_and_idle_pseudo_nic_rows() {
        assert!(!should_include_nic_row("以太网 2", false, 0, 0));
        assert!(!should_include_nic_row("本地连接* 6", false, 0, 0));
        assert!(!should_include_nic_row("本地连接* 8", true, 0, 0));
        assert!(!should_include_nic_row("Local Area Connection* 10", true, 0, 0));
        assert!(should_include_nic_row("WLAN", true, 0, 0));
        assert!(should_include_nic_row("以太网 3", false, 1024, 512));
        assert!(should_include_nic_row("et_mesh0", true, 2048, 4096));
    }
}
