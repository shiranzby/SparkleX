export interface IpPureLike {
  ip?: string | null
  country?: string | null
  countryCode?: string | null
  region?: string | null
  city?: string | null
  asn?: string | null
  org?: string | null
  isp?: string | null
  riskScore?: number | null
  purityScore?: number | null
  riskLevel?: string | null
  networkType?: string | null
  isNative?: boolean | null
  isResidential?: boolean | null
}

const NETWORK_TYPE_ZH_MAP: Record<string, string> = {
  datacenter: '机房 IP',
  hosting: '机房 IP',
  idc: '机房 IP',
  cloud: '机房 IP',
  server: '机房 IP',
  colo: '机房 IP',
  colocation: '机房 IP',
  vps: '机房 IP',
  residential: '住宅 IP',
  home: '住宅 IP',
  broadband: '住宅 IP',
  isp: '住宅 IP',
  'fixed-line': '住宅 IP',
  fixed_line: '住宅 IP',
  fixedline: '住宅 IP',
  mobile: '移动网络',
  cellular: '移动网络',
  '4g': '移动网络',
  '5g': '移动网络',
  business: '商业宽带',
  enterprise: '商业宽带',
  corporate: '商业宽带',
  education: '教育网',
  edu: '教育网',
  university: '教育网',
  government: '政务网',
  gov: '政务网',
  vpn: '代理 IP',
  proxy: '代理 IP',
  tor: '匿名节点',
  relay: '中继 IP',
  satellite: '卫星网络',
  cdn: 'CDN 节点'
}

export function formatIpLocationFull(info?: IpPureLike | null): string {
  if (!info) return ''
  const parts = [info.country, info.region, info.city]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx)
  return parts.join(', ')
}

const COMPOUND_PRIORITY_KEYS = [
  'mobile',
  'cellular',
  '5g',
  '4g',
  'vpn',
  'proxy',
  'tor',
  'education',
  'university',
  'edu',
  'government',
  'gov',
  'cdn',
  'satellite',
  'datacenter',
  'hosting',
  'colocation',
  'colo',
  'idc',
  'cloud',
  'vps',
  'business',
  'enterprise',
  'corporate',
  'residential',
  'fixed-line',
  'fixed_line',
  'fixedline',
  'broadband',
  'home',
  'isp',
  'server',
  'relay'
] as const

export function translateIpNetworkType(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'unknown' || lower === 'n/a' || lower === 'none' || lower === 'null' || lower === '-') {
    return null
  }
  const mapped = NETWORK_TYPE_ZH_MAP[lower]
  if (mapped) return mapped
  // Match specific network classes before generic terms like "broadband" or "server"
  for (const key of COMPOUND_PRIORITY_KEYS) {
    if (key.length >= 2 && new RegExp(`\\b${key}\\b`, 'i').test(lower)) {
      return NETWORK_TYPE_ZH_MAP[key] ?? null
    }
  }
  // Never leak raw English tokens even inside mixed CJK strings like "机房 datacenter"
  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    const cleaned = trimmed.replace(/[a-zA-Z0-9_-]{3,}/g, '').replace(/[()（）/·\s]+/g, ' ').trim()
    return cleaned || null
  }
  return null
}

export function translateIpNetworkTags(info?: IpPureLike | null): string[] {
  if (!info) return []
  const out: string[] = []
  const pushUnique = (tag: string | null | undefined) => {
    if (tag && !out.includes(tag)) out.push(tag)
  }

  if (info.isNative === true) pushUnique('原生 IP')
  else if (info.isNative === false) pushUnique('广播 IP')

  const typeLabel = translateIpNetworkType(info.networkType)
  if (typeLabel === '移动网络') {
    pushUnique(typeLabel)
  } else if (info.isResidential === true) {
    pushUnique('住宅 IP')
  } else if (info.isResidential === false) {
    pushUnique('机房 IP')
  } else if (typeLabel) {
    pushUnique(typeLabel)
  }

  return out
}

export function resolveIpPurityPercent(info?: IpPureLike | null): number | null {
  if (!info) return null
  if (typeof info.purityScore === 'number' && Number.isFinite(info.purityScore)) {
    return Math.max(0, Math.min(100, Math.round(info.purityScore)))
  }
  if (typeof info.riskScore === 'number' && Number.isFinite(info.riskScore)) {
    return Math.max(0, Math.min(100, Math.round(100 - info.riskScore)))
  }
  return null
}
