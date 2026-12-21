use std::net::IpAddr;
use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::header::{ACCEPT_ENCODING, COOKIE};
use reqwest::redirect::Policy;
use reqwest::{Client, Proxy};
use serde_json::Value;

use crate::models::{AiServiceCheck, CustomServiceProbe, EgressAiProbeReport, ExitIpInfo};

const PROVIDER_TIMEOUT: Duration = Duration::from_millis(2800);
const TRACK_B_TIMEOUT: Duration = Duration::from_millis(2500);
const TRACE_TIMEOUT: Duration = Duration::from_millis(4000);
const GEMINI_TIMEOUT: Duration = Duration::from_millis(6000);
const TOTAL_PROBE_BUDGET: Duration = Duration::from_secs(12);
const MAX_ACTIVE_SERVICE_PROBES: usize = 16;

const CHROME_131_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const GEMINI_SOCS_COOKIE: &str = "SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg";

const CHATGPT_RESTRICTED_COUNTRIES: &[&str] =
    &["BY", "CN", "CU", "HK", "IR", "KP", "MO", "RU", "SY", "VE"];
const CLAUDE_RESTRICTED_COUNTRIES: &[&str] = &[
    "AF", "BY", "CN", "CU", "HK", "IR", "KP", "MM", "MO", "RU", "SY", "VE", "YE",
];
pub const GEMINI_RESTRICTED_COUNTRIES: &[&str] =
    &["BY", "CN", "CU", "HK", "IR", "KP", "MO", "RU", "SY"];

#[derive(Debug, Clone, Copy)]
pub struct BuiltinServiceSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub toolbox_label: &'static str,
    pub url: &'static str,
    pub category: &'static str,
    pub allows_403_available: bool,
}

pub const BUILTIN_SERVICE_CATALOG: &[BuiltinServiceSpec] = &[
    BuiltinServiceSpec {
        id: "chatgpt",
        label: "ChatGPT",
        toolbox_label: "OpenAI API",
        url: "https://api.openai.com",
        category: "ai",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "claude",
        label: "Claude",
        toolbox_label: "Claude",
        url: "https://claude.ai/cdn-cgi/trace",
        category: "ai",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "gemini",
        label: "Gemini",
        toolbox_label: "Gemini",
        url: "https://gemini.google.com/",
        category: "ai",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "cursor",
        label: "Cursor",
        toolbox_label: "Cursor",
        url: "https://cursor.com/",
        category: "ai",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "grok",
        label: "Grok",
        toolbox_label: "Grok",
        url: "https://grok.com/",
        category: "ai",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "github",
        label: "GitHub",
        toolbox_label: "GitHub API",
        url: "https://api.github.com",
        category: "dev",
        allows_403_available: true,
    },
    BuiltinServiceSpec {
        id: "google",
        label: "Google",
        toolbox_label: "Google Generate 204",
        url: "https://www.gstatic.com/generate_204",
        category: "infra",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "cloudflare",
        label: "Cloudflare",
        toolbox_label: "Cloudflare Trace",
        url: "https://www.cloudflare.com/cdn-cgi/trace",
        category: "infra",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "youtube",
        label: "YouTube",
        toolbox_label: "YouTube",
        url: "https://www.youtube.com/generate_204",
        category: "media",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "netflix",
        label: "Netflix",
        toolbox_label: "Netflix",
        url: "https://www.netflix.com/title/81280792",
        category: "media",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "disney",
        label: "Disney+",
        toolbox_label: "Disney+",
        url: "https://www.disneyplus.com/",
        category: "media",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "tiktok",
        label: "TikTok",
        toolbox_label: "TikTok",
        url: "https://www.tiktok.com/",
        category: "media",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "spotify",
        label: "Spotify",
        toolbox_label: "Spotify",
        url: "https://open.spotify.com/",
        category: "media",
        allows_403_available: false,
    },
    BuiltinServiceSpec {
        id: "baidu",
        label: "Baidu",
        toolbox_label: "Baidu (直连参考)",
        url: "https://www.baidu.com/favicon.ico",
        category: "infra",
        allows_403_available: false,
    },
];

pub fn find_builtin_service(id: &str) -> Option<&'static BuiltinServiceSpec> {
    let key = id.trim().to_ascii_lowercase();
    BUILTIN_SERVICE_CATALOG.iter().find(|s| s.id == key)
}

pub fn validate_custom_probe_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("自定义检测 URL 长度不合法".to_string());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "自定义检测 URL 格式无效".to_string())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err("仅支持 http:// 或 https:// 协议".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("自定义检测 URL 不允许包含用户名或密码".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "自定义检测 URL 缺少主机名".to_string())?;
    if crate::net_probes::is_blocked_local_hostname(host) {
        return Err("禁止探测本机或局域网域名".to_string());
    }
    let bare = host.trim_matches(['[', ']']);
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !crate::net_probes::is_public_unicast_ip(ip) {
            return Err("禁止探测回环、私网、链路本地或保留 IP 地址".to_string());
        }
    }
    Ok(parsed.to_string())
}

pub fn safe_public_redirect_policy(max_hops: usize) -> Policy {
    Policy::custom(move |attempt| {
        if attempt.previous().len() >= max_hops {
            return attempt.stop();
        }
        match validate_custom_probe_url(attempt.url().as_str()) {
            Ok(_) => attempt.follow(),
            Err(err) => attempt.error(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                err,
            )),
        }
    })
}

pub async fn build_pinned_custom_probe_client(
    raw_url: &str,
    proxy_url: Option<&str>,
    timeout: Duration,
) -> Result<(Client, String), String> {
    let valid_url = validate_custom_probe_url(raw_url)?;
    let parsed = url::Url::parse(&valid_url).map_err(|_| "自定义检测 URL 格式无效".to_string())?;
    let mut builder = Client::builder()
        .timeout(timeout)
        .user_agent(CHROME_131_UA)
        .redirect(Policy::none());
    if let Some(p_url) = proxy_url {
        let proxy = Proxy::all(p_url).map_err(|_| "代理地址无效".to_string())?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder.no_proxy();
        let host = parsed
            .host_str()
            .ok_or_else(|| "自定义检测 URL 缺少主机名".to_string())?;
        let port = parsed.port_or_known_default().unwrap_or(443);
        let bare = host.trim_matches(['[', ']']);
        if let Ok(ip) = bare.parse::<IpAddr>() {
            if !crate::net_probes::is_public_unicast_ip(ip) {
                return Err("已拦截私网或保留地址".to_string());
            }
        } else {
            let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((bare, port))
                .await
                .map_err(|_| "域名解析失败".to_string())?
                .collect();
            if addrs.is_empty() {
                return Err("域名未解析到可用地址".to_string());
            }
            for addr in &addrs {
                if !crate::net_probes::is_public_unicast_ip(addr.ip()) {
                    return Err("已拦截私网或保留地址".to_string());
                }
            }
            builder = builder.resolve_to_addrs(bare, &addrs);
        }
    }
    let client = builder
        .build()
        .map_err(|_| "创建自定义探测客户端失败".to_string())?;
    Ok((client, valid_url))
}

pub fn resolve_gemini_status_with_egress(
    check: &mut AiServiceCheck,
    egress_country_code: Option<&str>,
) {
    if check.status != "unknown" {
        return;
    }
    if let Some(d) = check.detail.as_deref() {
        let dt = d.trim();
        if !dt.is_empty() && dt != "HTTP 200" && !dt.starts_with("HTTP 200 ") {
            return;
        }
    }
    let candidate = check
        .country_code
        .as_deref()
        .or(egress_country_code)
        .map(str::trim)
        .filter(|s| s.len() == 2 && s.chars().all(|c| c.is_ascii_alphabetic()))
        .map(|s| s.to_ascii_uppercase());
    if let Some(cc) = candidate {
        let is_restricted = GEMINI_RESTRICTED_COUNTRIES.contains(&cc.as_str());
        check.status = if is_restricted {
            "restricted".to_string()
        } else {
            "available".to_string()
        };
        check.country_code = Some(cc);
        check.region_inferred = true;
        let next_detail = match check.detail.take() {
            Some(prev) if !prev.trim().is_empty() => format!("{} · 区域策略判定", prev),
            _ => "区域策略判定".to_string(),
        };
        check.detail = Some(next_detail);
    }
}

#[derive(Debug, Clone, Default)]
struct ParsedEgress {
    provider: String,
    ip: String,
    country: Option<String>,
    country_code: Option<String>,
    region: Option<String>,
    city: Option<String>,
    asn: Option<String>,
    org: Option<String>,
    isp: Option<String>,
    risk_score: Option<u32>,
    network_type: Option<String>,
    is_native: Option<bool>,
    is_residential: Option<bool>,
    latitude: Option<f64>,
    longitude: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ResolvedProbeRoute {
    pub proxy_url: Option<String>,
    pub effective_via_proxy: bool,
    pub route_mode: String,
    pub route_label: String,
}

fn humanize_egress_error(err: &reqwest::Error, via_proxy: bool) -> String {
    if err.is_timeout() {
        "请求超时".to_string()
    } else if err.is_connect() {
        if via_proxy {
            "代理连接失败".to_string()
        } else {
            "直连不可达".to_string()
        }
    } else {
        "网络不可达".to_string()
    }
}

pub fn resolve_probe_route(
    mixed_port: u16,
    core_running: bool,
    via_proxy: bool,
    route_pref: Option<&str>,
) -> ResolvedProbeRoute {
    let pref = route_pref
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| if via_proxy { "auto".to_string() } else { "direct".to_string() });

    if pref == "direct" {
        return ResolvedProbeRoute {
            proxy_url: None,
            effective_via_proxy: false,
            route_mode: "direct".to_string(),
            route_label: "网卡直连".to_string(),
        };
    }

    if (pref == "core" || pref == "auto" || pref == "proxy")
        && core_running
        && crate::toolbox::probe_tcp_port(mixed_port)
    {
        return ResolvedProbeRoute {
            proxy_url: Some(format!("http://127.0.0.1:{}", mixed_port)),
            effective_via_proxy: true,
            route_mode: "core".to_string(),
            route_label: format!("托管内核 (:{})", mixed_port),
        };
    }

    if pref == "auto" || pref == "proxy" || pref == "sysproxy" {
        let win_proxy = crate::toolbox::read_windows_internet_settings();
        if win_proxy.proxy_enable != 0 {
            if let Some(ref srv) = win_proxy.proxy_server {
                if let Some((host, port)) =
                    crate::toolbox::parse_windows_proxy_server_loopback_http(srv)
                {
                    if crate::toolbox::probe_tcp_port(port) {
                        let url_host = if host.contains(':') {
                            format!("[{}]", host)
                        } else {
                            host.clone()
                        };
                        return ResolvedProbeRoute {
                            proxy_url: Some(format!("http://{}:{}", url_host, port)),
                            effective_via_proxy: true,
                            route_mode: "sysproxy".to_string(),
                            route_label: format!("系统代理 ({}:{})", url_host, port),
                        };
                    }
                }
            }
        }
    }

    if pref == "proxy" || pref == "core" || pref == "sysproxy" {
        return ResolvedProbeRoute {
            proxy_url: None,
            effective_via_proxy: true,
            route_mode: "unavailable".to_string(),
            route_label: format!("代理未启动 (:{})", mixed_port),
        };
    }

    ResolvedProbeRoute {
        proxy_url: None,
        effective_via_proxy: false,
        route_mode: "direct".to_string(),
        route_label: "网卡直连".to_string(),
    }
}

fn build_probe_client_for_url(
    proxy_url: Option<&str>,
    timeout: Duration,
    follow_redirects: bool,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .timeout(timeout)
        .user_agent(CHROME_131_UA);
    if !follow_redirects {
        builder = builder.redirect(Policy::none());
    } else {
        builder = builder.redirect(safe_public_redirect_policy(5));
    }
    if let Some(url) = proxy_url {
        let proxy = Proxy::all(url).map_err(|_| "代理地址无效".to_string())?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|_| "创建网络探测客户端失败".to_string())
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn first_non_empty<'a>(obj: &'a Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = non_empty_str(obj.get(*key)) {
            return Some(s);
        }
    }
    None
}

fn normalize_asn(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(n) = v.as_u64() {
        return Some(format!("AS{}", n));
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return None;
        }
        if trimmed.to_ascii_uppercase().starts_with("AS") {
            return Some(trimmed.to_ascii_uppercase());
        }
        if trimmed.chars().all(|c| c.is_ascii_digit()) {
            return Some(format!("AS{}", trimmed));
        }
        return Some(trimmed.to_string());
    }
    None
}

fn classify_risk_level(score: Option<u32>) -> Option<String> {
    score.map(|s| {
        if s <= 25 {
            "low".to_string()
        } else if s <= 60 {
            "medium".to_string()
        } else {
            "high".to_string()
        }
    })
}

fn bool_flag(obj: &Value, key: &str) -> Option<bool> {
    obj.get(key).and_then(|v| v.as_bool())
}

fn parse_finite_f64(val: Option<&Value>) -> Option<f64> {
    let v = val?;
    let n = if let Some(f) = v.as_f64() {
        f
    } else if let Some(s) = v.as_str() {
        s.trim().parse::<f64>().ok()?
    } else {
        return None;
    };
    n.is_finite().then_some(n)
}

fn parse_lat_lon_pair(v: &Value, lat_keys: &[&str], lon_keys: &[&str]) -> (Option<f64>, Option<f64>) {
    let lat = lat_keys.iter().find_map(|k| parse_finite_f64(v.get(*k)));
    let lon = lon_keys.iter().find_map(|k| parse_finite_f64(v.get(*k)));
    match (lat, lon) {
        (Some(la), Some(lo)) if (-90.0..=90.0).contains(&la) && (-180.0..=180.0).contains(&lo) => {
            (Some(la), Some(lo))
        }
        _ => (None, None),
    }
}

fn parse_loc_coord_str(raw: Option<&str>) -> (Option<f64>, Option<f64>) {
    let Some(s) = raw else {
        return (None, None);
    };
    let Some((lat_s, lon_s)) = s.split_once(',') else {
        return (None, None);
    };
    let Ok(la) = lat_s.trim().parse::<f64>() else {
        return (None, None);
    };
    let Ok(lo) = lon_s.trim().parse::<f64>() else {
        return (None, None);
    };
    if la.is_finite() && lo.is_finite() && (-90.0..=90.0).contains(&la) && (-180.0..=180.0).contains(&lo) {
        (Some(la), Some(lo))
    } else {
        (None, None)
    }
}

fn compute_purity_score(risk_score: Option<u32>) -> Option<u32> {
    risk_score.map(|r| 100u32.saturating_sub(r.min(100)))
}

fn derive_network_type(
    is_mobile: Option<bool>,
    is_residential: Option<bool>,
    is_datacenter: Option<bool>,
) -> Option<String> {
    if is_mobile == Some(true) {
        Some("mobile".to_string())
    } else if is_residential == Some(true) {
        Some("residential".to_string())
    } else if is_datacenter == Some(true) {
        Some("datacenter".to_string())
    } else if is_mobile.is_some() || is_residential.is_some() || is_datacenter.is_some() {
        Some("unknown".to_string())
    } else {
        None
    }
}

fn parse_ippure_json(v: &Value) -> Option<ParsedEgress> {
    let ip = first_non_empty(v, &["ip"])?;
    let risk_score = v
        .get("fraudScore")
        .and_then(|x| x.as_u64())
        .map(|x| x.min(100) as u32);
    let is_res = bool_flag(v, "isResidential");
    let network_type = derive_network_type(
        bool_flag(v, "isMobile"),
        is_res,
        bool_flag(v, "isDataCenter"),
    );
    let is_native = bool_flag(v, "isBroadcast").map(|b| !b);
    let (latitude, longitude) = parse_lat_lon_pair(v, &["latitude", "lat"], &["longitude", "lon", "lng"]);

    Some(ParsedEgress {
        provider: "my.ippure.com".to_string(),
        ip,
        country: first_non_empty(v, &["country"]),
        country_code: first_non_empty(v, &["countryCode", "country_code"])
            .map(|s| s.to_ascii_uppercase()),
        region: first_non_empty(v, &["region", "regionName"]),
        city: first_non_empty(v, &["city"]),
        asn: normalize_asn(v.get("asn")),
        org: first_non_empty(v, &["asOrganization", "organization", "org"]),
        isp: first_non_empty(v, &["isp", "organization", "asOrganization"]),
        risk_score,
        network_type,
        is_native,
        is_residential: is_res,
        latitude,
        longitude,
    })
}

fn parse_ipquery_json(v: &Value) -> Option<ParsedEgress> {
    let ip = first_non_empty(v, &["ip"])?;
    let loc = v.get("location").unwrap_or(&Value::Null);
    let isp = v.get("isp").unwrap_or(&Value::Null);
    let risk = v.get("risk").unwrap_or(&Value::Null);

    let risk_score = risk
        .get("risk_score")
        .and_then(|x| x.as_u64())
        .map(|x| x.min(100) as u32);
    let is_mobile = bool_flag(risk, "is_mobile");
    let is_datacenter = bool_flag(risk, "is_datacenter");
    let is_residential = bool_flag(risk, "is_residential").or_else(|| {
        if is_mobile == Some(false)
            && is_datacenter == Some(false)
            && bool_flag(risk, "is_vpn") == Some(false)
            && bool_flag(risk, "is_proxy") == Some(false)
        {
            Some(true)
        } else {
            None
        }
    });

    let (latitude, longitude) = parse_lat_lon_pair(loc, &["latitude", "lat"], &["longitude", "lon", "lng"]);

    Some(ParsedEgress {
        provider: "api.ipquery.io".to_string(),
        ip,
        country: first_non_empty(loc, &["country"]),
        country_code: first_non_empty(loc, &["country_code"]).map(|s| s.to_ascii_uppercase()),
        region: first_non_empty(loc, &["state", "region"]),
        city: first_non_empty(loc, &["city"]),
        asn: normalize_asn(isp.get("asn")),
        org: first_non_empty(isp, &["org"]),
        isp: first_non_empty(isp, &["isp", "org"]),
        risk_score,
        network_type: derive_network_type(is_mobile, is_residential, is_datacenter),
        is_native: None,
        is_residential,
        latitude,
        longitude,
    })
}

fn parse_ipsb_json(v: &Value) -> Option<ParsedEgress> {
    let ip = first_non_empty(v, &["ip"])?;
    let (latitude, longitude) = parse_lat_lon_pair(v, &["latitude", "lat"], &["longitude", "lon", "lng"]);
    Some(ParsedEgress {
        provider: "api.ip.sb".to_string(),
        ip,
        country: first_non_empty(v, &["country"]),
        country_code: first_non_empty(v, &["country_code", "countryCode"])
            .map(|s| s.to_ascii_uppercase()),
        region: first_non_empty(v, &["region"]),
        city: first_non_empty(v, &["city"]),
        asn: normalize_asn(v.get("asn")),
        org: first_non_empty(v, &["asn_organization", "organization", "org"]),
        isp: first_non_empty(v, &["isp", "organization"]),
        risk_score: None,
        network_type: None,
        is_native: None,
        is_residential: None,
        latitude,
        longitude,
    })
}

fn parse_ipwhois_json(v: &Value) -> Option<ParsedEgress> {
    if v.get("success").and_then(|s| s.as_bool()) == Some(false) {
        return None;
    }
    let ip = first_non_empty(v, &["ip"])?;
    let conn = v.get("connection").unwrap_or(&Value::Null);
    let (latitude, longitude) = parse_lat_lon_pair(v, &["latitude", "lat"], &["longitude", "lon", "lng"]);
    Some(ParsedEgress {
        provider: "ipwho.is".to_string(),
        ip,
        country: first_non_empty(v, &["country"]),
        country_code: first_non_empty(v, &["country_code"]).map(|s| s.to_ascii_uppercase()),
        region: first_non_empty(v, &["region"]),
        city: first_non_empty(v, &["city"]),
        asn: normalize_asn(conn.get("asn")),
        org: first_non_empty(conn, &["org"]),
        isp: first_non_empty(conn, &["isp", "org"]),
        risk_score: None,
        network_type: None,
        is_native: None,
        is_residential: None,
        latitude,
        longitude,
    })
}

fn parse_ipinfo_json(v: &Value) -> Option<ParsedEgress> {
    let ip = first_non_empty(v, &["ip"])?;
    let org_raw = first_non_empty(v, &["org"]);
    let (asn, org_name) = match org_raw.as_deref() {
        Some(raw) => {
            if let Some((a, rest)) = raw.split_once(' ') {
                if a.to_ascii_uppercase().starts_with("AS") {
                    (Some(a.to_ascii_uppercase()), Some(rest.trim().to_string()).filter(|s| !s.is_empty()))
                } else {
                    (None, Some(raw.to_string()))
                }
            } else {
                (None, Some(raw.to_string()))
            }
        }
        None => (None, None),
    };
    let (latitude, longitude) = parse_loc_coord_str(non_empty_str(v.get("loc")).as_deref());
    Some(ParsedEgress {
        provider: "ipinfo.io".to_string(),
        ip,
        country: None,
        country_code: first_non_empty(v, &["country"]).map(|s| s.to_ascii_uppercase()),
        region: first_non_empty(v, &["region"]),
        city: first_non_empty(v, &["city"]),
        asn,
        org: org_name.clone(),
        isp: org_name,
        risk_score: None,
        network_type: None,
        is_native: None,
        is_residential: None,
        latitude,
        longitude,
    })
}

fn parse_ipip_cn_json(v: &Value) -> Option<ParsedEgress> {
    if v.get("ret").and_then(|x| x.as_str()) != Some("ok") {
        return None;
    }
    let data = v.get("data")?;
    let ip = first_non_empty(data, &["ip"])?;
    let locs: Vec<String> = data
        .get("location")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .map(|x| x.as_str().unwrap_or("").trim().to_string())
                .collect()
        })
        .unwrap_or_default();
    let country = locs.first().filter(|s| !s.is_empty()).cloned();
    let country_code = if country.as_deref() == Some("中国") {
        Some("CN".to_string())
    } else {
        None
    };
    let region = locs.get(1).filter(|s| !s.is_empty()).cloned();
    let city = locs.get(2).filter(|s| !s.is_empty()).cloned();
    let isp = locs.get(4).filter(|s| !s.is_empty()).cloned();
    Some(ParsedEgress {
        provider: "myip.ipip.net".to_string(),
        ip,
        country,
        country_code,
        region,
        city,
        asn: None,
        org: isp.clone(),
        isp,
        risk_score: None,
        network_type: None,
        is_native: None,
        is_residential: None,
        latitude: None,
        longitude: None,
    })
}

pub fn parse_cf_trace(text: &str) -> (Option<String>, Option<String>) {
    let mut ip = None;
    let mut loc = None;
    for raw in text.lines() {
        let line = raw.trim();
        if let Some((k, v)) = line.split_once('=') {
            let val = v.trim();
            if val.is_empty() {
                continue;
            }
            match k.trim() {
                "ip" => ip = Some(val.to_string()),
                "loc" => loc = Some(val.to_ascii_uppercase()),
                _ => {}
            }
        }
    }
    (ip, loc)
}

fn map_iso3_to_iso2(iso3: &str) -> Option<&'static str> {
    match iso3.to_ascii_uppercase().as_str() {
        "SGP" => Some("SG"),
        "USA" => Some("US"),
        "JPN" => Some("JP"),
        "HKG" => Some("HK"),
        "TWN" => Some("TW"),
        "KOR" => Some("KR"),
        "GBR" => Some("GB"),
        "DEU" => Some("DE"),
        "FRA" => Some("FR"),
        "CAN" => Some("CA"),
        "AUS" => Some("AU"),
        "NLD" => Some("NL"),
        "IND" => Some("IN"),
        "MYS" => Some("MY"),
        "THA" => Some("TH"),
        "VNM" => Some("VN"),
        "IDN" => Some("ID"),
        "PHL" => Some("PH"),
        "CHN" => Some("CN"),
        "RUS" => Some("RU"),
        "ARE" => Some("AE"),
        "TUR" => Some("TR"),
        "BRA" => Some("BR"),
        "ITA" => Some("IT"),
        "ESP" => Some("ES"),
        "POL" => Some("PL"),
        "CHE" => Some("CH"),
        "SWE" => Some("SE"),
        "NOR" => Some("NO"),
        "FIN" => Some("FI"),
        "DNK" => Some("DK"),
        "IRL" => Some("IE"),
        "NZL" => Some("NZ"),
        _ => None,
    }
}

pub fn parse_gemini_html(html: &str) -> (&'static str, Option<String>) {
    let status = if html.contains("45631641,null,true") || html.contains("\"45631641\":true") {
        "available"
    } else if html.contains("45631641,null,false") || html.contains("\"45631641\":false") {
        "restricted"
    } else {
        "unknown"
    };

    let mut country_code = None;
    for marker in [",2,1,200,\"", ",2,1,200,\\\""] {
        if let Some(pos) = html.find(marker) {
            let rest = &html[pos + marker.len()..];
            let end = rest.find('"').or_else(|| rest.find('\\'));
            if let Some(end_idx) = end {
                let code = rest[..end_idx].trim_end_matches('\\');
                if code.len() == 3 {
                    country_code = map_iso3_to_iso2(code).map(ToString::to_string);
                } else if code.len() == 2 && code.chars().all(|c| c.is_ascii_alphabetic()) {
                    country_code = Some(code.to_ascii_uppercase());
                }
                if country_code.is_some() {
                    break;
                }
            }
        }
    }
    if country_code.is_none() {
        if let Some(pos) = html.find("\"countryCode\":\"") {
            let rest = &html[pos + 15..];
            if let Some(end) = rest.find('"') {
                let code = &rest[..end];
                if code.len() == 2 && code.chars().all(|c| c.is_ascii_alphabetic()) {
                    country_code = Some(code.to_ascii_uppercase());
                }
            }
        }
    }

    (status, country_code)
}

fn evaluate_trace_service(
    service: &str,
    label: &str,
    restricted_list: &[&str],
    body: &str,
    latency_ms: u64,
) -> AiServiceCheck {
    let (ip, loc) = parse_cf_trace(body);
    let status = match loc.as_deref() {
        None => "unknown",
        Some(cc) if restricted_list.contains(&cc) => "restricted",
        Some(_) => "available",
    };
    AiServiceCheck {
        service: service.to_string(),
        label: label.to_string(),
        status: status.to_string(),
        country_code: loc,
        region_inferred: true,
        detail: ip.map(|i| format!("{} · {} ms", i, latency_ms)),
        latency_ms: Some(latency_ms),
        icon_url: None,
    }
}

async fn probe_trace_service(
    client: &Client,
    url: &str,
    service: &str,
    label: &str,
    restricted_list: &[&str],
    via_proxy: bool,
) -> AiServiceCheck {
    let started = Instant::now();
    match client
        .get(url)
        .header(ACCEPT_ENCODING, "identity")
        .timeout(TRACE_TIMEOUT)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.text().await {
            Ok(text) => evaluate_trace_service(
                service,
                label,
                restricted_list,
                &text,
                started.elapsed().as_millis() as u64,
            ),
            Err(_) => AiServiceCheck {
                service: service.to_string(),
                label: label.to_string(),
                status: "error".to_string(),
                country_code: None,
                region_inferred: true,
                detail: Some("响应解析失败".to_string()),
                latency_ms: Some(started.elapsed().as_millis() as u64),
                icon_url: None,
            },
        },
        Ok(resp) => AiServiceCheck {
            service: service.to_string(),
            label: label.to_string(),
            status: if resp.status().as_u16() == 403 {
                "restricted".to_string()
            } else {
                "error".to_string()
            },
            country_code: None,
            region_inferred: true,
            detail: Some(format!("HTTP {}", resp.status().as_u16())),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            icon_url: None,
        },
        Err(e) => AiServiceCheck {
            service: service.to_string(),
            label: label.to_string(),
            status: "error".to_string(),
            country_code: None,
            region_inferred: true,
            detail: Some(humanize_egress_error(&e, via_proxy)),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            icon_url: None,
        },
    }
}

fn resolve_allowed_google_redirect(current_url: &str, location: &str) -> Option<String> {
    let base = reqwest::Url::parse(current_url).ok()?;
    let resolved = base.join(location.trim()).ok()?;
    if resolved.scheme() != "https" {
        return None;
    }
    let host = resolved.host_str()?.to_ascii_lowercase();
    if host == "google.com" || host.ends_with(".google.com") {
        Some(resolved.into())
    } else {
        None
    }
}

async fn probe_gemini_service(proxy_url: Option<&str>, via_proxy: bool) -> AiServiceCheck {
    let started = Instant::now();
    let client = match build_probe_client_for_url(proxy_url, GEMINI_TIMEOUT, false) {
        Ok(c) => c,
        Err(e) => {
            return AiServiceCheck {
                service: "gemini".to_string(),
                label: "Gemini".to_string(),
                status: "error".to_string(),
                country_code: None,
                region_inferred: false,
                detail: Some(e),
                latency_ms: None,
                icon_url: None,
            }
        }
    };

    let mut current_url = "https://gemini.google.com/".to_string();
    for hop in 0..=2 {
        let resp = match client
            .get(&current_url)
            .header(ACCEPT_ENCODING, "identity")
            .header(COOKIE, GEMINI_SOCS_COOKIE)
            .timeout(GEMINI_TIMEOUT)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                return AiServiceCheck {
                    service: "gemini".to_string(),
                    label: "Gemini".to_string(),
                    status: "error".to_string(),
                    country_code: None,
                    region_inferred: false,
                    detail: Some(humanize_egress_error(&e, via_proxy)),
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    icon_url: None,
                };
            }
        };

        if resp.status().is_redirection() && hop < 2 {
            if let Some(loc) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            {
                if let Some(next_url) = resolve_allowed_google_redirect(&current_url, loc) {
                    current_url = next_url;
                    continue;
                }
            }
        }

        let code = resp.status().as_u16();
        let latency = started.elapsed().as_millis() as u64;
        if !resp.status().is_success() {
            return AiServiceCheck {
                service: "gemini".to_string(),
                label: "Gemini".to_string(),
                status: if code == 403 { "restricted" } else { "error" }.to_string(),
                country_code: None,
                region_inferred: false,
                detail: Some(format!("HTTP {}", code)),
                latency_ms: Some(latency),
                icon_url: None,
            };
        }

        match resp.text().await {
            Ok(html) => {
                let (status, country_code) = parse_gemini_html(&html);
                return AiServiceCheck {
                    service: "gemini".to_string(),
                    label: "Gemini".to_string(),
                    status: status.to_string(),
                    country_code,
                    region_inferred: false,
                    detail: Some(format!("HTTP {} · {} ms", code, latency)),
                    latency_ms: Some(latency),
                    icon_url: None,
                };
            }
            Err(_) => {
                return AiServiceCheck {
                    service: "gemini".to_string(),
                    label: "Gemini".to_string(),
                    status: "error".to_string(),
                    country_code: None,
                    region_inferred: false,
                    detail: Some("解析页面失败".to_string()),
                    latency_ms: Some(latency),
                    icon_url: None,
                };
            }
        }
    }

    AiServiceCheck {
        service: "gemini".to_string(),
        label: "Gemini".to_string(),
        status: "error".to_string(),
        country_code: None,
        region_inferred: false,
        detail: Some("重定向次数超限".to_string()),
        latency_ms: Some(started.elapsed().as_millis() as u64),
        icon_url: None,
    }
}

async fn fetch_json_value(
    client: &Client,
    url: &str,
    label: &str,
    timeout: Duration,
    via_proxy: bool,
) -> Result<Value, String> {
    let resp = client
        .get(url)
        .header(ACCEPT_ENCODING, "identity")
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| format!("{}: {}", label, humanize_egress_error(&e, via_proxy)))?;
    if !resp.status().is_success() {
        return Err(format!("{}: HTTP {}", label, resp.status().as_u16()));
    }
    resp.json::<Value>()
        .await
        .map_err(|_| format!("{}: 数据解析失败", label))
}

fn enrich_egress(base: &mut ParsedEgress, extra: &ParsedEgress) {
    if base.ip != extra.ip {
        return;
    }
    if base.risk_score.is_none() {
        base.risk_score = extra.risk_score;
    }
    if base.is_native.is_none() {
        base.is_native = extra.is_native;
    }
    if base.is_residential.is_none() {
        base.is_residential = extra.is_residential;
    }
    if (base.latitude.is_none() || base.longitude.is_none())
        && extra.latitude.is_some()
        && extra.longitude.is_some()
    {
        base.latitude = extra.latitude;
        base.longitude = extra.longitude;
    }
    if base.network_type.is_none() || base.network_type.as_deref() == Some("unknown") {
        if let Some(ref nt) = extra.network_type {
            if nt != "unknown" {
                base.network_type = Some(nt.clone());
            }
        }
    }
    if base.country.is_none() {
        base.country = extra.country.clone();
    }
    if base.country_code.is_none() {
        base.country_code = extra.country_code.clone();
    }
    if base.region.is_none() {
        base.region = extra.region.clone();
    }
    if base.city.is_none() {
        base.city = extra.city.clone();
    }
    if base.asn.is_none() {
        base.asn = extra.asn.clone();
    }
    if base.org.is_none() {
        base.org = extra.org.clone();
    }
    if base.isp.is_none() {
        base.isp = extra.isp.clone();
    }
}

async fn probe_egress_dual_track(client: &Client, via_proxy: bool) -> (Option<ParsedEgress>, Vec<String>) {
    // Fast Track A first: short-circuit in ~200-400ms whenever IPPure / IPQuery yields complete metadata.
    let (ippure_res, ipquery_res) = tokio::join!(
        fetch_json_value(client, "https://my.ippure.com/v1/info", "my.ippure.com", PROVIDER_TIMEOUT, via_proxy),
        fetch_json_value(client, "https://api.ipquery.io/?format=json", "api.ipquery.io", PROVIDER_TIMEOUT, via_proxy),
    );

    let mut errors = Vec::new();
    let mut track_a_items: Vec<ParsedEgress> = Vec::new();
    match ippure_res {
        Ok(v) => {
            if let Some(p) = parse_ippure_json(&v) {
                track_a_items.push(p);
            }
        }
        Err(e) => errors.push(e),
    }
    match ipquery_res {
        Ok(v) => {
            if let Some(p) = parse_ipquery_json(&v) {
                track_a_items.push(p);
            }
        }
        Err(e) => errors.push(e),
    }

    let mut track_a_iter = track_a_items.into_iter();
    let mut primary = track_a_iter.next();
    if let Some(ref mut p) = primary {
        for extra in track_a_iter {
            enrich_egress(p, &extra);
        }
    }

    // Only run HTTPS Track B fallbacks if Track A failed or missed core identity/location fields.
    let track_a_complete = primary
        .as_ref()
        .is_some_and(|p| !p.ip.is_empty() && p.country_code.is_some() && p.risk_score.is_some());

    let mut track_b_items: Vec<ParsedEgress> = Vec::new();
    if !track_a_complete {
        let (ipwhois_res, ipinfo_res, ipsb_res, ipip_res, cf_res) = tokio::join!(
            fetch_json_value(client, "https://ipwho.is/", "ipwho.is", TRACK_B_TIMEOUT, via_proxy),
            fetch_json_value(client, "https://ipinfo.io/json", "ipinfo.io", TRACK_B_TIMEOUT, via_proxy),
            fetch_json_value(client, "https://api.ip.sb/geoip", "api.ip.sb", TRACK_B_TIMEOUT, via_proxy),
            fetch_json_value(client, "https://myip.ipip.net/json", "myip.ipip.net", TRACK_B_TIMEOUT, via_proxy),
            async {
                let resp = client
                    .get("https://www.cloudflare.com/cdn-cgi/trace")
                    .header(ACCEPT_ENCODING, "identity")
                    .timeout(TRACK_B_TIMEOUT)
                    .send()
                    .await
                    .map_err(|e| format!("cloudflare.com: {}", humanize_egress_error(&e, via_proxy)))?;
                if !resp.status().is_success() {
                    return Err(format!("cloudflare.com: HTTP {}", resp.status().as_u16()));
                }
                let text = resp.text().await.map_err(|_| "cloudflare.com: 响应读取失败".to_string())?;
                let (ip, loc) = parse_cf_trace(&text);
                Ok(ParsedEgress {
                    provider: "cloudflare.com".to_string(),
                    ip: ip.unwrap_or_default(),
                    country_code: loc,
                    ..Default::default()
                })
            }
        );

        if let Ok(v) = ipip_res {
            if let Some(p) = parse_ipip_cn_json(&v) {
                track_b_items.push(p);
            }
        }
        if let Ok(v) = ipwhois_res {
            if let Some(p) = parse_ipwhois_json(&v) {
                track_b_items.push(p);
            }
        }
        if let Ok(v) = ipinfo_res {
            if let Some(p) = parse_ipinfo_json(&v) {
                track_b_items.push(p);
            }
        }
        if let Ok(v) = ipsb_res {
            if let Some(p) = parse_ipsb_json(&v) {
                track_b_items.push(p);
            }
        }
        if let Ok(cf) = cf_res {
            if !cf.ip.is_empty() {
                track_b_items.push(cf);
            }
        }
    }

    if primary.is_none() {
        primary = track_b_items.first().cloned();
    }
    if let Some(ref mut p) = primary {
        for extra in &track_b_items {
            enrich_egress(p, extra);
        }
        errors.clear();
    }

    // Secondary enrichment via ipquery.io whenever risk/network metadata is still missing
    if let Some(ref mut p) = primary {
        let needs_risk = p.risk_score.is_none() || p.network_type.is_none();
        if needs_risk && !p.ip.is_empty() && p.provider != "api.ipquery.io" {
            if let Ok(valid_ip) = p.ip.parse::<IpAddr>() {
                let enrich_url = format!("https://api.ipquery.io/{}?format=json", valid_ip);
                if let Ok(v) = fetch_json_value(client, &enrich_url, "api.ipquery.io", Duration::from_millis(1800), via_proxy).await {
                    if let Some(extra) = parse_ipquery_json(&v) {
                        enrich_egress(p, &extra);
                    }
                }
            }
        }
    }

    (primary, errors)
}

pub async fn probe_exit_ip_rich_for_url(proxy_url: Option<&str>, via_proxy: bool) -> ExitIpInfo {
    let client = match build_probe_client_for_url(proxy_url, PROVIDER_TIMEOUT, false) {
        Ok(c) => c,
        Err(e) => {
            return ExitIpInfo {
                via_proxy,
                error: Some(e),
                ..Default::default()
            };
        }
    };
    let (egress_opt, errors) = tokio::time::timeout(
        TOTAL_PROBE_BUDGET,
        probe_egress_dual_track(&client, via_proxy),
    )
    .await
    .unwrap_or_else(|_| (None, vec!["出口 IP 探测超时".to_string()]));

    match egress_opt {
        Some(p) if !p.ip.is_empty() => {
            let purity_score = compute_purity_score(p.risk_score);
            let risk_level = classify_risk_level(p.risk_score);
            ExitIpInfo {
                ip: p.ip,
                country: p.country,
                city: p.city,
                isp: p.isp,
                via_proxy,
                error: None,
                country_code: p.country_code,
                region: p.region,
                asn: p.asn,
                org: p.org,
                risk_score: p.risk_score,
                purity_score,
                risk_level,
                network_type: p.network_type,
                is_native: p.is_native,
                is_residential: p.is_residential,
                latitude: p.latitude,
                longitude: p.longitude,
            }
        }
        _ => ExitIpInfo {
            via_proxy,
            error: Some(if errors.is_empty() {
                "多源出口探测均失败".to_string()
            } else {
                format!("多源出口探测均失败 ({})", errors.join(" / "))
            }),
            ..Default::default()
        },
    }
}

pub async fn probe_exit_ip_rich(mixed_port: u16, via_proxy: bool) -> ExitIpInfo {
    let proxy_url = via_proxy.then(|| format!("http://127.0.0.1:{}", mixed_port));
    probe_exit_ip_rich_for_url(proxy_url.as_deref(), via_proxy).await
}

pub async fn probe_egress_and_ai(mixed_port: u16, via_proxy: bool) -> EgressAiProbeReport {
    let route_pref = if via_proxy { "auto" } else { "direct" };
    probe_egress_and_ai_with_route(mixed_port, crate::toolbox::probe_tcp_port(mixed_port), via_proxy, Some(route_pref)).await
}

pub async fn probe_egress_and_ai_with_route(
    mixed_port: u16,
    core_running: bool,
    via_proxy: bool,
    route_pref: Option<&str>,
) -> EgressAiProbeReport {
    let defaults: Vec<String> = vec!["chatgpt", "claude", "gemini"]
        .into_iter()
        .map(String::from)
        .collect();
    probe_egress_and_ai_with_services(
        mixed_port,
        core_running,
        via_proxy,
        route_pref,
        &defaults,
        &[],
    )
    .await
}

async fn probe_http_service_check(
    client: &Client,
    service_id: &str,
    label: &str,
    url: &str,
    proxy_url: Option<&str>,
    via_proxy: bool,
    allows_403_available: bool,
    is_custom: bool,
    egress_cc: Option<String>,
    icon_url: Option<String>,
) -> AiServiceCheck {
    let started = Instant::now();
    // Only custom user-provided URLs enforce local DNS pinning + Policy::none();
    // built-in hardcoded public URLs keep redirect support & Mihomo TUN Fake-IP compatibility.
    let pinned_target = if is_custom {
        match build_pinned_custom_probe_client(url, proxy_url, TRACE_TIMEOUT).await {
            Ok(pair) => Some(pair),
            Err(err) => {
                return AiServiceCheck {
                    service: service_id.to_string(),
                    label: label.to_string(),
                    status: "error".to_string(),
                    country_code: None,
                    region_inferred: false,
                    detail: Some(err),
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    icon_url,
                };
            }
        }
    } else {
        None
    };

    let (active_client, active_url) = match pinned_target.as_ref() {
        Some((c, u)) => (c, u.as_str()),
        None => (client, url),
    };
    match active_client.get(active_url).timeout(TRACE_TIMEOUT).send().await {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let ms = started.elapsed().as_millis() as u64;
            let status = if (200..400).contains(&code)
                || (allows_403_available && code == 403)
                || matches!(code, 401 | 405 | 421 | 429)
            {
                "available"
            } else if code == 403 || code == 451 {
                "restricted"
            } else {
                "error"
            };
            AiServiceCheck {
                service: service_id.to_string(),
                label: label.to_string(),
                status: status.to_string(),
                country_code: egress_cc,
                region_inferred: true,
                detail: Some(format!("HTTP {} · {} ms", code, ms)),
                latency_ms: Some(ms),
                icon_url,
            }
        }
        Err(e) => AiServiceCheck {
            service: service_id.to_string(),
            label: label.to_string(),
            status: "error".to_string(),
            country_code: None,
            region_inferred: false,
            detail: Some(humanize_egress_error(&e, via_proxy)),
            latency_ms: Some(started.elapsed().as_millis() as u64),
            icon_url,
        },
    }
}

pub async fn probe_egress_and_ai_with_services(
    mixed_port: u16,
    core_running: bool,
    via_proxy: bool,
    route_pref: Option<&str>,
    selected_ids: &[String],
    custom_probes: &[CustomServiceProbe],
) -> EgressAiProbeReport {
    let checked_at_ms = Utc::now().timestamp_millis();
    let route = resolve_probe_route(mixed_port, core_running, via_proxy, route_pref);

    // Fast-fail immediately when proxy mode was requested but no local proxy port is alive
    if route.effective_via_proxy && route.proxy_url.is_none() {
        return EgressAiProbeReport {
            via_proxy: true,
            provider: "unavailable".to_string(),
            ip: String::new(),
            country: None,
            country_code: None,
            region: None,
            city: None,
            asn: None,
            org: None,
            isp: None,
            risk_score: None,
            purity_score: None,
            risk_level: None,
            network_type: None,
            is_native: None,
            is_residential: None,
            latitude: None,
            longitude: None,
            checked_at_ms,
            ai_checks: Vec::new(),
            errors: vec![format!("{}，请先启动内核或系统代理后再试", route.route_label)],
            route_mode: route.route_mode,
            route_label: route.route_label,
        };
    }

    let client = match build_probe_client_for_url(route.proxy_url.as_deref(), PROVIDER_TIMEOUT, true) {
        Ok(c) => c,
        Err(e) => {
            return EgressAiProbeReport {
                via_proxy: route.effective_via_proxy,
                provider: "none".to_string(),
                ip: String::new(),
                country: None,
                country_code: None,
                region: None,
                city: None,
                asn: None,
                org: None,
                isp: None,
                risk_score: None,
                purity_score: None,
                risk_level: None,
                network_type: None,
                is_native: None,
                is_residential: None,
                latitude: None,
                longitude: None,
                checked_at_ms,
                ai_checks: Vec::new(),
                errors: vec![e],
                route_mode: route.route_mode,
                route_label: route.route_label,
            };
        }
    };

    let custom_map: std::collections::HashMap<String, &CustomServiceProbe> = custom_probes
        .iter()
        .map(|p| (p.id.trim().to_string(), p))
        .collect();

    let requested: Vec<String> = {
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let src: Vec<String> = if selected_ids.is_empty() {
            vec!["chatgpt".into(), "claude".into(), "gemini".into()]
        } else {
            selected_ids.to_vec()
        };
        for raw in src {
            let clean = raw.trim().to_string();
            if clean.is_empty() {
                continue;
            }
            if let Some(spec) = find_builtin_service(&clean) {
                if seen.insert(spec.id.to_string()) {
                    out.push(spec.id.to_string());
                }
            } else if custom_map.contains_key(&clean) && seen.insert(clean.clone()) {
                out.push(clean);
            }
            if out.len() >= MAX_ACTIVE_SERVICE_PROBES {
                break;
            }
        }
        out
    };

    let egress_fut = tokio::time::timeout(
        TOTAL_PROBE_BUDGET,
        probe_egress_dual_track(&client, route.effective_via_proxy),
    );

    let mut join_set = tokio::task::JoinSet::new();
    for (idx, id) in requested.iter().enumerate() {
        let id_owned = id.clone();
        let client_c = client.clone();
        let proxy_url_c = route.proxy_url.clone();
        let effective_via = route.effective_via_proxy;
        let custom_owned = custom_map.get(&id_owned).map(|c| (*c).clone());
        join_set.spawn(async move {
            let res = if id_owned == "chatgpt" {
                tokio::time::timeout(
                    TOTAL_PROBE_BUDGET,
                    probe_trace_service(
                        &client_c,
                        "https://chatgpt.com/cdn-cgi/trace",
                        "chatgpt",
                        "ChatGPT",
                        CHATGPT_RESTRICTED_COUNTRIES,
                        effective_via,
                    ),
                )
                .await
                .unwrap_or_else(|_| AiServiceCheck {
                    service: "chatgpt".into(),
                    label: "ChatGPT".into(),
                    status: "error".into(),
                    country_code: None,
                    region_inferred: true,
                    detail: Some("请求超时".into()),
                    latency_ms: None,
                    icon_url: None,
                })
            } else if id_owned == "claude" {
                tokio::time::timeout(
                    TOTAL_PROBE_BUDGET,
                    probe_trace_service(
                        &client_c,
                        "https://claude.ai/cdn-cgi/trace",
                        "claude",
                        "Claude",
                        CLAUDE_RESTRICTED_COUNTRIES,
                        effective_via,
                    ),
                )
                .await
                .unwrap_or_else(|_| AiServiceCheck {
                    service: "claude".into(),
                    label: "Claude".into(),
                    status: "error".into(),
                    country_code: None,
                    region_inferred: true,
                    detail: Some("请求超时".into()),
                    latency_ms: None,
                    icon_url: None,
                })
            } else if id_owned == "gemini" {
                tokio::time::timeout(
                    GEMINI_TIMEOUT + Duration::from_secs(4),
                    probe_gemini_service(proxy_url_c.as_deref(), effective_via),
                )
                .await
                .unwrap_or_else(|_| AiServiceCheck {
                    service: "gemini".into(),
                    label: "Gemini".into(),
                    status: "error".into(),
                    country_code: None,
                    region_inferred: false,
                    detail: Some("请求超时".into()),
                    latency_ms: None,
                    icon_url: None,
                })
            } else if let Some(spec) = find_builtin_service(&id_owned) {
                tokio::time::timeout(
                    TRACE_TIMEOUT + Duration::from_secs(2),
                    probe_http_service_check(
                        &client_c,
                        spec.id,
                        spec.label,
                        spec.url,
                        proxy_url_c.as_deref(),
                        effective_via,
                        spec.allows_403_available,
                        false,
                        None,
                        None,
                    ),
                )
                .await
                .unwrap_or_else(|_| AiServiceCheck {
                    service: spec.id.into(),
                    label: spec.label.into(),
                    status: "error".into(),
                    country_code: None,
                    region_inferred: false,
                    detail: Some("请求超时".into()),
                    latency_ms: None,
                    icon_url: None,
                })
            } else if let Some(custom) = custom_owned {
                match validate_custom_probe_url(&custom.url) {
                    Ok(valid_url) => tokio::time::timeout(
                        TRACE_TIMEOUT + Duration::from_secs(2),
                        probe_http_service_check(
                            &client_c,
                            &custom.id,
                            &custom.name,
                            &valid_url,
                            proxy_url_c.as_deref(),
                            effective_via,
                            false,
                            true,
                            None,
                            custom.icon_url.clone(),
                        ),
                    )
                    .await
                    .unwrap_or_else(|_| AiServiceCheck {
                        service: custom.id,
                        label: custom.name,
                        status: "error".into(),
                        country_code: None,
                        region_inferred: false,
                        detail: Some("请求超时".into()),
                        latency_ms: None,
                        icon_url: custom.icon_url,
                    }),
                    Err(err) => AiServiceCheck {
                        service: custom.id,
                        label: custom.name,
                        status: "error".into(),
                        country_code: None,
                        region_inferred: false,
                        detail: Some(err),
                        latency_ms: None,
                        icon_url: custom.icon_url,
                    },
                }
            } else {
                return (
                    idx,
                    AiServiceCheck {
                        service: id_owned.clone(),
                        label: id_owned,
                        status: "error".into(),
                        country_code: None,
                        region_inferred: false,
                        detail: Some("未知服务".into()),
                        latency_ms: None,
                        icon_url: None,
                    },
                );
            };
            (idx, res)
        });
    }

    let egress_res = egress_fut.await;
    let mut indexed: Vec<(usize, AiServiceCheck)> = Vec::with_capacity(requested.len());
    while let Some(joined) = join_set.join_next().await {
        if let Ok(pair) = joined {
            indexed.push(pair);
        }
    }
    indexed.sort_by_key(|(idx, _)| *idx);

    let (egress_opt, mut errors) = egress_res.unwrap_or_else(|_| {
        (None, vec!["出口 IP 探测超时，请检查网络连接".to_string()])
    });
    let egress = egress_opt.unwrap_or_else(|| ParsedEgress {
        provider: "unavailable".to_string(),
        ..Default::default()
    });
    if egress.ip.is_empty() && errors.is_empty() {
        errors.push("未能获取出口 IP 信息".to_string());
    }

    let ai_checks: Vec<AiServiceCheck> = indexed
        .into_iter()
        .map(|(_, mut check)| {
            if check.service == "gemini" {
                resolve_gemini_status_with_egress(&mut check, egress.country_code.as_deref());
            } else if check.status != "error" && check.country_code.is_none() && egress.country_code.is_some() {
                check.country_code = egress.country_code.clone();
                check.region_inferred = true;
            }
            check
        })
        .collect();

    let risk_level = classify_risk_level(egress.risk_score);
    let purity_score = compute_purity_score(egress.risk_score);
    EgressAiProbeReport {
        via_proxy: route.effective_via_proxy,
        provider: egress.provider,
        ip: egress.ip,
        country: egress.country,
        country_code: egress.country_code,
        region: egress.region,
        city: egress.city,
        asn: egress.asn,
        org: egress.org,
        isp: egress.isp,
        risk_score: egress.risk_score,
        purity_score,
        risk_level,
        network_type: egress.network_type,
        is_native: egress.is_native,
        is_residential: egress.is_residential,
        latitude: egress.latitude,
        longitude: egress.longitude,
        checked_at_ms,
        ai_checks,
        errors,
        route_mode: route.route_mode,
        route_label: route.route_label,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_ippure_extracts_risk_hosting_and_native_broadcast() {
        let payload = json!({
            "ip": "203.0.113.50",
            "country": "新加坡",
            "countryCode": "sg",
            "region": "Singapore",
            "city": "Singapore",
            "asn": 142433,
            "asOrganization": "Example Cloud LLC",
            "fraudScore": 51,
            "isResidential": false,
            "isMobile": false,
            "isDataCenter": true,
            "isBroadcast": true
        });
        let parsed = parse_ippure_json(&payload).expect("parsed ippure");
        assert_eq!(parsed.ip, "203.0.113.50");
        assert_eq!(parsed.country_code.as_deref(), Some("SG"));
        assert_eq!(parsed.asn.as_deref(), Some("AS142433"));
        assert_eq!(parsed.risk_score, Some(51));
        assert_eq!(parsed.network_type.as_deref(), Some("datacenter"));
        assert_eq!(parsed.is_native, Some(false));
        assert_eq!(classify_risk_level(parsed.risk_score).as_deref(), Some("medium"));
    }

    #[test]
    fn parse_ipquery_extracts_nested_risk_and_isp() {
        let payload = json!({
            "ip": "1.2.3.4",
            "location": {
                "country": "United States",
                "country_code": "us",
                "state": "California",
                "city": "San Jose"
            },
            "isp": {
                "asn": "13335",
                "org": "Cloudflare, Inc.",
                "isp": "Cloudflare"
            },
            "risk": {
                "risk_score": 12,
                "is_mobile": false,
                "is_datacenter": false,
                "is_vpn": false,
                "is_proxy": false
            }
        });
        let parsed = parse_ipquery_json(&payload).expect("parsed ipquery");
        assert_eq!(parsed.asn.as_deref(), Some("AS13335"));
        assert_eq!(parsed.risk_score, Some(12));
        assert_eq!(parsed.network_type.as_deref(), Some("residential"));
        assert_eq!(classify_risk_level(parsed.risk_score).as_deref(), Some("low"));
    }

    #[test]
    fn parse_cf_trace_and_trace_restriction_rules() {
        let body = "fl=123f\nip=203.0.113.10\nloc=SG\ntls=TLSv1.3\n";
        let res = evaluate_trace_service("chatgpt", "ChatGPT", CHATGPT_RESTRICTED_COUNTRIES, body, 88);
        assert_eq!(res.status, "available");
        assert_eq!(res.country_code.as_deref(), Some("SG"));
        assert!(res.region_inferred);

        let hk_body = "ip=1.2.3.4\nloc=HK\n";
        let claude = evaluate_trace_service("claude", "Claude", CLAUDE_RESTRICTED_COUNTRIES, hk_body, 90);
        assert_eq!(claude.status, "restricted");
    }

    #[test]
    fn parse_gemini_html_extracts_unlock_and_country() {
        let ok_html = r#"<script>window.WIZ_global_data = {"x":45631641,null,true,"extra":",2,1,200,\"SGP\""};</script>"#;
        let (st, cc) = parse_gemini_html(ok_html);
        assert_eq!(st, "available");
        assert_eq!(cc.as_deref(), Some("SG"));

        let blocked_html = r#"{"flags":{"45631641":false},"countryCode":"hk"}"#;
        let (st2, cc2) = parse_gemini_html(blocked_html);
        assert_eq!(st2, "restricted");
        assert_eq!(cc2.as_deref(), Some("HK"));
    }

    #[test]
    fn parse_flclash_and_cn_providers_and_risk_bands() {
        assert_eq!(classify_risk_level(Some(25)).as_deref(), Some("low"));
        assert_eq!(classify_risk_level(Some(26)).as_deref(), Some("medium"));
        assert_eq!(classify_risk_level(Some(60)).as_deref(), Some("medium"));
        assert_eq!(classify_risk_level(Some(61)).as_deref(), Some("high"));

        let ipip = parse_ipip_cn_json(&json!({
            "ret": "ok",
            "data": { "ip": "198.51.100.16", "location": ["中国", "上海", "上海", "", "移动"] }
        })).expect("parsed ipip");
        assert_eq!(ipip.country_code.as_deref(), Some("CN"));
        assert_eq!(ipip.isp.as_deref(), Some("移动"));

        let info = parse_ipinfo_json(&json!({
            "ip": "1.1.1.1",
            "country": "US",
            "region": "California",
            "city": "Los Angeles",
            "org": "AS13335 Cloudflare, Inc."
        })).expect("parsed ipinfo");
        assert_eq!(info.asn.as_deref(), Some("AS13335"));
        assert_eq!(info.org.as_deref(), Some("Cloudflare, Inc."));

        // Non-ok ipip response must be rejected
        assert!(parse_ipip_cn_json(&json!({
            "ret": "err",
            "data": { "ip": "1.2.3.4", "location": ["中国"] }
        }))
        .is_none());

        // Windows ProxyServer parser picks loopback http= only, never socks= or remote hosts
        assert_eq!(
            crate::toolbox::parse_windows_proxy_server_loopback_http(
                "http=127.0.0.1:7890;socks=127.0.0.1:7891"
            ),
            Some(("127.0.0.1".to_string(), 7890))
        );
        assert_eq!(
            crate::toolbox::parse_windows_proxy_server_loopback_http("socks=127.0.0.1:7891"),
            None
        );
        assert_eq!(
            crate::toolbox::parse_windows_proxy_server_loopback_http("proxy.corp.local:8080"),
            None
        );
        assert_eq!(
            crate::toolbox::parse_windows_proxy_server_loopback_http("localhost:17890"),
            Some(("localhost".to_string(), 17890))
        );
    }

    #[tokio::test]
    async fn dead_proxy_route_fast_fails_without_probing() {
        let report = probe_egress_and_ai_with_route(59999, false, true, Some("core")).await;
        assert_eq!(report.route_mode, "unavailable");
        assert!(report.ip.is_empty());
        assert!(report.ai_checks.is_empty());
        assert!(report.errors[0].contains("代理未启动"));
    }

    #[test]
    fn parses_ippure_coordinates_purity_and_merges_pairs_safely() {
        let ippure = parse_ippure_json(&json!({
            "ip": "198.51.100.10",
            "country": "China",
            "countryCode": "CN",
            "region": "Shanghai",
            "city": "Shanghai",
            "asn": 56045,
            "asOrganization": "China Mobile Communications Corporation",
            "fraudScore": 3,
            "isResidential": true,
            "isBroadcast": false,
            "latitude": 28.68,
            "longitude": 115.85
        }))
        .expect("ippure with coords");
        assert_eq!(ippure.latitude, Some(28.68));
        assert_eq!(ippure.longitude, Some(115.85));
        assert_eq!(ippure.is_residential, Some(true));
        assert_eq!(ippure.is_native, Some(true));
        assert_eq!(compute_purity_score(ippure.risk_score), Some(97));

        let ipinfo = parse_ipinfo_json(&json!({
            "ip": "1.2.3.4",
            "loc": "37.7510,-97.8220"
        }))
        .expect("ipinfo loc");
        assert_eq!(ipinfo.latitude, Some(37.751));
        assert_eq!(ipinfo.longitude, Some(-97.822));

        // Out-of-range coordinates must be rejected
        assert_eq!(parse_loc_coord_str(Some("99.0,10.0")), (None, None));

        // enrich_egress copies lat/lon as a pair only when both are valid
        let mut base = ParsedEgress {
            ip: "1.2.3.4".to_string(),
            latitude: None,
            longitude: None,
            ..Default::default()
        };
        let half = ParsedEgress {
            ip: "1.2.3.4".to_string(),
            latitude: Some(12.34),
            longitude: None,
            ..Default::default()
        };
        enrich_egress(&mut base, &half);
        assert_eq!(base.latitude, None);
        enrich_egress(&mut base, &ipinfo);
        assert_eq!(base.latitude, Some(37.751));
        assert_eq!(base.longitude, Some(-97.822));
    }

    #[test]
    fn resolve_gemini_status_with_egress_fixes_unknown_sg_and_blocks_restricted() {
        let mut sg = AiServiceCheck {
            service: "gemini".into(),
            label: "Gemini".into(),
            status: "unknown".into(),
            country_code: Some("SG".into()),
            region_inferred: false,
            detail: Some("HTTP 200 · 180 ms".into()),
            latency_ms: Some(180),
            icon_url: None,
        };
        resolve_gemini_status_with_egress(&mut sg, Some("SG"));
        assert_eq!(sg.status, "available");
        assert_eq!(sg.country_code.as_deref(), Some("SG"));
        assert!(sg.region_inferred);

        let mut hk = AiServiceCheck {
            service: "gemini".into(),
            label: "Gemini".into(),
            status: "unknown".into(),
            country_code: None,
            region_inferred: false,
            detail: Some("HTTP 200 · 95 ms".into()),
            latency_ms: Some(95),
            icon_url: None,
        };
        resolve_gemini_status_with_egress(&mut hk, Some("hk"));
        assert_eq!(hk.status, "restricted");
        assert_eq!(hk.country_code.as_deref(), Some("HK"));

        let mut explicit = AiServiceCheck {
            service: "gemini".into(),
            label: "Gemini".into(),
            status: "restricted".into(),
            country_code: Some("SG".into()),
            region_inferred: false,
            detail: None,
            latency_ms: None,
            icon_url: None,
        };
        resolve_gemini_status_with_egress(&mut explicit, Some("US"));
        assert_eq!(explicit.status, "restricted");

        // Non-HTTP-200 unknown response (e.g. redirect loop) must NOT be misclassified as available
        let mut redir = AiServiceCheck {
            service: "gemini".into(),
            label: "Gemini".into(),
            status: "unknown".into(),
            country_code: None,
            region_inferred: false,
            detail: Some("重定向次数超限".into()),
            latency_ms: Some(400),
            icon_url: None,
        };
        resolve_gemini_status_with_egress(&mut redir, Some("SG"));
        assert_eq!(redir.status, "unknown");
    }

    #[test]
    fn validate_custom_probe_url_blocks_ssrf_and_non_http_schemes() {
        assert!(validate_custom_probe_url("https://claude.ai/").is_ok());
        assert!(validate_custom_probe_url("https://cursor.com").is_ok());
        assert!(validate_custom_probe_url("ftp://example.com").is_err());
        assert!(validate_custom_probe_url("file:///etc/passwd").is_err());
        assert!(validate_custom_probe_url("https://user:pass@example.com").is_err());
        assert!(validate_custom_probe_url("http://127.0.0.1:7890").is_err());
        assert!(validate_custom_probe_url("http://localhost:3000").is_err());
        assert!(validate_custom_probe_url("http://192.168.1.1/status").is_err());
        assert!(validate_custom_probe_url("http://100.64.0.1/").is_err());
        assert!(validate_custom_probe_url("http://[::1]/").is_err());
        assert!(validate_custom_probe_url("http://[::ffff:127.0.0.1]/").is_err());
        assert!(validate_custom_probe_url("http://[fd00::1]/").is_err());
        assert_eq!(BUILTIN_SERVICE_CATALOG.len(), 14);
        assert!(find_builtin_service("claude").is_some());
        assert!(find_builtin_service("cursor").is_some());
        assert!(find_builtin_service("grok").is_some());
    }
}
