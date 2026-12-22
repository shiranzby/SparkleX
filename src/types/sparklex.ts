export type UiMode = 'simple' | 'advanced'
export type EngineMode = 'ruleInject' | 'winDivert' | 'onDemandTun'
export type SkinName = 'sparkle' | 'salt' | 'linear' | 'bento' | 'radar' | 'stripe'
export type FontPreference =
  | 'auto'
  | 'builtinHarmony'
  | 'systemPingFang'
  | 'customImported'
  | 'systemYaHei'
  | 'systemCustom'

export interface FontSettings {
  preference: FontPreference
  customFontId: string | null
  systemFontFamily?: string | null
  fontSize: number
  fontWeight: number
  clearTypeSharp: boolean
}

export interface WebDavConfig {
  url: string
  username: string
  password: string
  backupPath: string
}

function parseIpv6Hextets(raw: string): number[] | null {
  const host = raw.trim().toLowerCase()
  if (!host.includes(':') || host.includes('%')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null
  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const parts = side.split(':')
    const out: number[] = []
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      if (part.includes('.')) {
        if (i !== parts.length - 1) return null
        const octets = part.split('.').map((o) => Number(o))
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
          return null
        }
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null
        out.push(parseInt(part, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0])
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = expandSide(halves[1])
  if (!right || left.length + right.length >= 8) return null
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
}

export function isSafePublicHttpUrl(raw: string): string | null {
  const candidate = raw.trim()
  if (!candidate || candidate.length > 512) return null
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return null
  if (
    host === 'localhost' ||
    host === 'local' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost')
  ) {
    return null
  }
  // IPv4 literal checks (matches net_probes::is_public_unicast_ip)
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    const c = Number(v4[3])
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return null
    }
    return parsed.toString()
  }
  // IPv6 literal checks (expanded to 8 16-bit hextets; matches Rust is_public_unicast_ip)
  if (host.includes(':')) {
    const h = parseIpv6Hextets(host)
    if (!h) return null
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    if (allZeroPrefix && (h[5] === 0 || h[5] === 0xffff)) return null // ::, ::1, ::/96 IPv4-compat, ::ffff:/96 IPv4-mapped
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return null // NAT64 64:ff9b::/96
    if ((h[0] & 0xfe00) === 0xfc00) return null // ULA fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return null // link-local fe80::/10
    if ((h[0] & 0xffc0) === 0xfec0) return null // site-local fec0::/10
    if ((h[0] & 0xff00) === 0xff00) return null // multicast ff00::/8
    if (h[0] === 0x2001 && h[1] === 0x0db8) return null // doc 2001:db8::/32
  }
  return parsed.toString()
}

export interface CustomServiceProbe {
  id: string
  name: string
  url: string
  iconUrl?: string | null
  category?: string | null
}

export interface BuiltinServiceProbeDef {
  id: string
  label: string
  toolboxLabel: string
  url: string
  category: 'ai' | 'dev' | 'infra' | 'media'
}

export const BUILTIN_SERVICE_PROBES: ReadonlyArray<BuiltinServiceProbeDef> = [
  { id: 'chatgpt', label: 'ChatGPT', toolboxLabel: 'OpenAI API', url: 'https://api.openai.com', category: 'ai' },
  { id: 'claude', label: 'Claude', toolboxLabel: 'Claude', url: 'https://claude.ai/cdn-cgi/trace', category: 'ai' },
  { id: 'gemini', label: 'Gemini', toolboxLabel: 'Gemini', url: 'https://gemini.google.com/', category: 'ai' },
  { id: 'cursor', label: 'Cursor', toolboxLabel: 'Cursor', url: 'https://cursor.com/', category: 'ai' },
  { id: 'grok', label: 'Grok', toolboxLabel: 'Grok', url: 'https://grok.com/', category: 'ai' },
  { id: 'github', label: 'GitHub', toolboxLabel: 'GitHub API', url: 'https://api.github.com', category: 'dev' },
  { id: 'google', label: 'Google', toolboxLabel: 'Google Generate 204', url: 'https://www.gstatic.com/generate_204', category: 'infra' },
  { id: 'cloudflare', label: 'Cloudflare', toolboxLabel: 'Cloudflare Trace', url: 'https://www.cloudflare.com/cdn-cgi/trace', category: 'infra' },
  { id: 'youtube', label: 'YouTube', toolboxLabel: 'YouTube', url: 'https://www.youtube.com/generate_204', category: 'media' },
  { id: 'netflix', label: 'Netflix', toolboxLabel: 'Netflix', url: 'https://www.netflix.com/title/81280792', category: 'media' },
  { id: 'disney', label: 'Disney+', toolboxLabel: 'Disney+', url: 'https://www.disneyplus.com/', category: 'media' },
  { id: 'tiktok', label: 'TikTok', toolboxLabel: 'TikTok', url: 'https://www.tiktok.com/', category: 'media' },
  { id: 'spotify', label: 'Spotify', toolboxLabel: 'Spotify', url: 'https://open.spotify.com/', category: 'media' },
  { id: 'baidu', label: 'Baidu', toolboxLabel: 'Baidu (直连参考)', url: 'https://www.baidu.com/favicon.ico', category: 'infra' }
]

export const DEFAULT_DASHBOARD_PROBE_IDS: string[] = ['chatgpt', 'claude', 'gemini']
export const DEFAULT_TOOLBOX_PROBE_IDS: string[] = [
  'baidu',
  'google',
  'gemini',
  'claude',
  'cursor',
  'github',
  'chatgpt',
  'cloudflare'
]

export const PROXY_NODE_ABOVE_PURITY_IDS = [
  'title',
  'delay',
  'protocol',
  'risk',
  'location',
  'ip',
  'asn',
  'tags'
] as const

export type ProxyNodeAbovePurityId = (typeof PROXY_NODE_ABOVE_PURITY_IDS)[number]

export interface ProxyNodeCardLayout {
  left: ProxyNodeAbovePurityId[]
  right: ProxyNodeAbovePurityId[]
  hidden: ProxyNodeAbovePurityId[]
  showPurity: boolean
}

export const DEFAULT_PROXY_NODE_CARD_LAYOUT: ProxyNodeCardLayout = {
  left: ['title', 'protocol', 'location', 'ip', 'asn'],
  right: ['delay', 'risk', 'tags'],
  hidden: [],
  showPurity: true
}

const KNOWN_ABOVE_PURITY_SET = new Set<string>(PROXY_NODE_ABOVE_PURITY_IDS)

export function normalizeProxyNodeCardLayout(
  raw?: Partial<ProxyNodeCardLayout> | null
): ProxyNodeCardLayout {
  const seen = new Set<string>()
  const pick = (list: unknown): ProxyNodeAbovePurityId[] => {
    if (!Array.isArray(list)) return []
    const out: ProxyNodeAbovePurityId[] = []
    for (const item of list) {
      if (typeof item === 'string' && KNOWN_ABOVE_PURITY_SET.has(item) && !seen.has(item)) {
        seen.add(item)
        out.push(item as ProxyNodeAbovePurityId)
      }
    }
    return out
  }
  const hasExplicit =
    raw &&
    (Array.isArray(raw.left) || Array.isArray(raw.right) || Array.isArray(raw.hidden))
  const left = hasExplicit ? pick(raw?.left) : pick(DEFAULT_PROXY_NODE_CARD_LAYOUT.left)
  const right = hasExplicit ? pick(raw?.right) : pick(DEFAULT_PROXY_NODE_CARD_LAYOUT.right)
  const hidden = hasExplicit ? pick(raw?.hidden) : []
  for (const id of DEFAULT_PROXY_NODE_CARD_LAYOUT.left) {
    if (!seen.has(id)) {
      seen.add(id)
      left.push(id)
    }
  }
  for (const id of DEFAULT_PROXY_NODE_CARD_LAYOUT.right) {
    if (!seen.has(id)) {
      seen.add(id)
      right.push(id)
    }
  }
  return {
    left,
    right,
    hidden,
    showPurity: typeof raw?.showPurity === 'boolean' ? raw.showPurity : true
  }
}

export const PROXY_NODE_FIELD_IDS = [
  'protocol',
  'delay',
  'ip',
  'asn',
  'risk',
  'tags',
  'purity'
] as const

export type ProxyNodeFieldId = (typeof PROXY_NODE_FIELD_IDS)[number]

const KNOWN_PROXY_NODE_FIELD_SET = new Set<string>([
  ...PROXY_NODE_FIELD_IDS,
  'title',
  'location'
])

export interface AdvancedCustomization {
  accentColor: string
  sidebarStyle: 'solid' | 'soft'
  sidebarWidth: number
  navOrder: NavPage[]
  hiddenNavItems: NavPage[]
  showSidebarStatusCard: boolean
  dashboardWidgets: string[]
  dashboardSubfields: string[]
  dashboardQuickGroup: string
  profileCardFields: string[]
  trafficWidgets: string[]
  toolboxWidgets: string[]
  layoutSchemaVersion?: number
  telemetryIntervalMs: number
  proxyColumns: number
  proxySortMode: 'default' | 'delay' | 'name'
  proxyCardDensity: 'compact' | 'standard' | 'comfortable'
  proxyNodeFields: string[]
  proxyNodeLayout: ProxyNodeCardLayout
  autoProbeOnHover: boolean
  autoCloseConnectionsOnSwitch: boolean
  delayTestTimeoutMs: number
  delayTestConcurrency: number
  connectionHeaderMetrics: string[]
  connectionVisibleFields: string[]
  connectionLayout: 'card' | 'table'
  allowLan: boolean
  ipv6: boolean
  logLevel: 'silent' | 'error' | 'warning' | 'info' | 'debug'
  findProcessMode: 'always' | 'strict' | 'off'
  unifiedDelay: boolean
  tcpConcurrent: boolean
  snifferEnabled: boolean
  tunStack: 'system' | 'gvisor' | 'mixed'
  tunMtu: number
  tunStrictRoute: boolean
  customCss: string
  uiScalePct: number
  fontScalePct: number
  proxyGroupOrder: string[]
  hiddenProxyGroups: string[]
  hiddenProxyNodes: Record<string, string[]>
  wallpaperMode: 'none' | 'preset' | 'custom'
  wallpaperPreset: 'aurora' | 'mist' | 'sunset' | 'grid'
  wallpaperDataPath: string | null
  wallpaperOpacityPct: number
  wallpaperBlurPx: number
  cardOpacityPct: number
  cardBlurPx: number
  shellOpacityPct: number
  dashboardProbeIds: string[]
  toolboxProbeIds: string[]
  customServiceProbes: CustomServiceProbe[]
  onboardingDismissed?: boolean
  geodataMode?: boolean
  geodataLoader?: 'standard' | 'memconservative'
  geoAutoUpdate?: boolean
  geoUpdateIntervalHours?: number
  geoxGeoipUrl?: string
  geoxGeositeUrl?: string
  geoxMmdbUrl?: string
  geoxAsnUrl?: string
}

export const DEFAULT_ADVANCED_CUSTOMIZATION: AdvancedCustomization = {
  accentColor: '#006FEE',
  sidebarStyle: 'solid',
  sidebarWidth: 228,
  navOrder: [
    'dashboard',
    'proxies',
    'node_monitor',
    'chains',
    'proxy_pool',
    'link_aggregation',
    'overlay_mesh',
    'apps',
    'profiles',
    'connections',
    'traffic',
    'rules',
    'resources',
    'toolbox',
    'logs',
    'settings'
  ],
  hiddenNavItems: [],
  showSidebarStatusCard: true,
  dashboardWidgets: [
    'route_entry',
    'core_guard',
    'live_status',
    'egress_ai',
    'proxy_quick_switch',
    'quick_metrics'
  ],
  dashboardSubfields: [
    'route_mode',
    'route_group_node',
    'route_profile',
    'route_mixed_port',
    'guard_engine',
    'guard_ipv6',
    'guard_dns',
    'egress_ip_geo',
    'egress_risk_tags',
    'egress_purity_map',
    'egress_ai_badges'
  ],
  dashboardQuickGroup: '',
  profileCardFields: [
    'name',
    'updateBtn',
    'deleteBtn',
    'moreMenu',
    'trafficText',
    'updatedAt',
    'progressBar'
  ],
  trafficWidgets: ['summary_cards', 'trend_chart', 'breakdown_table'],
  toolboxWidgets: [
    'env_audit',
    'exit_matrix',
    'dns_latency',
    'deep_probes',
    'terminal_proxy',
    'kernel_maintenance'
  ],
  layoutSchemaVersion: 4,
  telemetryIntervalMs: 1000,
  proxyColumns: 0,
  proxySortMode: 'default',
  proxyCardDensity: 'standard',
  proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
  proxyNodeLayout: {
    left: [...DEFAULT_PROXY_NODE_CARD_LAYOUT.left],
    right: [...DEFAULT_PROXY_NODE_CARD_LAYOUT.right],
    hidden: [],
    showPurity: true
  },
  autoProbeOnHover: true,
  autoCloseConnectionsOnSwitch: false,
  delayTestTimeoutMs: 5000,
  delayTestConcurrency: 8,
  connectionHeaderMetrics: ['relay', 'nat', 'jobs', 'proxied', 'blocked', 'active', 'speed', 'total'],
  connectionVisibleFields: [
    'icon',
    'source',
    'destination',
    'interface',
    'protocol',
    'chain',
    'speed',
    'traffic',
    'duration',
    'dns',
    'sni',
    'process',
    'rule'
  ],
  connectionLayout: 'card',
  allowLan: false,
  ipv6: false,
  logLevel: 'info',
  findProcessMode: 'always',
  unifiedDelay: true,
  tcpConcurrent: true,
  snifferEnabled: true,
  tunStack: 'mixed',
  tunMtu: 1500,
  tunStrictRoute: true,
  customCss: '',
  uiScalePct: 100,
  fontScalePct: 100,
  proxyGroupOrder: [],
  hiddenProxyGroups: [],
  hiddenProxyNodes: {},
  wallpaperMode: 'none',
  wallpaperPreset: 'aurora',
  wallpaperDataPath: null,
  wallpaperOpacityPct: 18,
  wallpaperBlurPx: 12,
  cardOpacityPct: 100,
  cardBlurPx: 0,
  shellOpacityPct: 92,
  dashboardProbeIds: [...DEFAULT_DASHBOARD_PROBE_IDS],
  toolboxProbeIds: [...DEFAULT_TOOLBOX_PROBE_IDS],
  customServiceProbes: [],
  onboardingDismissed: false,
  geodataMode: false,
  geodataLoader: 'standard',
  geoAutoUpdate: false,
  geoUpdateIntervalHours: 24,
  geoxGeoipUrl: '',
  geoxGeositeUrl: '',
  geoxMmdbUrl: '',
  geoxAsnUrl: ''
}

function dedupStrings(list: unknown, fallback: string[]): string[] {
  if (!Array.isArray(list)) return [...fallback]
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (typeof item === 'string' && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export function normalizeAdvancedCustomization(
  raw?: Partial<AdvancedCustomization> | null
): AdvancedCustomization {
  const merged = { ...DEFAULT_ADVANCED_CUSTOMIZATION, ...(raw ?? {}) }
  const known = new Set<NavPage>(DEFAULT_ADVANCED_CUSTOMIZATION.navOrder)
  const rawNavOrder = Array.isArray(merged.navOrder)
    ? merged.navOrder
    : DEFAULT_ADVANCED_CUSTOMIZATION.navOrder
  const navOrder: NavPage[] = []
  for (const id of rawNavOrder) {
    if (typeof id === 'string' && known.has(id as NavPage) && !navOrder.includes(id as NavPage)) {
      navOrder.push(id as NavPage)
    }
  }
  if (!navOrder.includes('chains')) {
    const proxiesIdx = navOrder.indexOf('proxies')
    if (proxiesIdx >= 0) {
      navOrder.splice(proxiesIdx + 1, 0, 'chains')
    }
  }
  if (!navOrder.includes('proxy_pool')) {
    const chainsIdx = navOrder.indexOf('chains')
    if (chainsIdx >= 0) {
      navOrder.splice(chainsIdx + 1, 0, 'proxy_pool')
    } else {
      navOrder.push('proxy_pool')
    }
  }
  if (!navOrder.includes('node_monitor')) {
    const proxiesIdx = navOrder.indexOf('proxies')
    if (proxiesIdx >= 0) {
      navOrder.splice(proxiesIdx + 1, 0, 'node_monitor')
    } else {
      navOrder.push('node_monitor')
    }
  }
  if (!navOrder.includes('link_aggregation')) {
    const poolIdx = navOrder.indexOf('proxy_pool')
    if (poolIdx >= 0) {
      navOrder.splice(poolIdx + 1, 0, 'link_aggregation')
    } else {
      navOrder.push('link_aggregation')
    }
  }
  if (!navOrder.includes('overlay_mesh')) {
    const linkAggIdx = navOrder.indexOf('link_aggregation')
    if (linkAggIdx >= 0) {
      navOrder.splice(linkAggIdx + 1, 0, 'overlay_mesh')
    } else {
      navOrder.push('overlay_mesh')
    }
  }
  if (!navOrder.includes('resources')) {
    const rulesIdx = navOrder.indexOf('rules')
    if (rulesIdx >= 0) {
      navOrder.splice(rulesIdx + 1, 0, 'resources')
    } else {
      navOrder.push('resources')
    }
  }
  for (const id of DEFAULT_ADVANCED_CUSTOMIZATION.navOrder) {
    if (!navOrder.includes(id)) navOrder.push(id)
  }

  const schemaVersion =
    typeof raw?.layoutSchemaVersion === 'number' && Number.isFinite(raw.layoutSchemaVersion)
      ? raw.layoutSchemaVersion
      : 0
  const rawDashWidgets = dedupStrings(
    merged.dashboardWidgets,
    DEFAULT_ADVANCED_CUSTOMIZATION.dashboardWidgets
  )
  if (schemaVersion < 1 && !rawDashWidgets.includes('proxy_quick_switch')) {
    const metricsIdx = rawDashWidgets.indexOf('quick_metrics')
    if (metricsIdx >= 0) {
      rawDashWidgets.splice(metricsIdx, 0, 'proxy_quick_switch')
    } else {
      rawDashWidgets.push('proxy_quick_switch')
    }
  }

  const hiddenNavItems = dedupStrings(merged.hiddenNavItems, []).filter(
    (x): x is NavPage => known.has(x as NavPage) && x !== 'settings'
  )

  const validDashSubfields = new Set(DEFAULT_ADVANCED_CUSTOMIZATION.dashboardSubfields)
  const normalizedDashSubfields = dedupStrings(
    merged.dashboardSubfields,
    DEFAULT_ADVANCED_CUSTOMIZATION.dashboardSubfields
  ).filter((id) => validDashSubfields.has(id))
  if (schemaVersion < 2 && !normalizedDashSubfields.includes('egress_purity_map')) {
    const aiIdx = normalizedDashSubfields.indexOf('egress_ai_badges')
    if (aiIdx >= 0) {
      normalizedDashSubfields.splice(aiIdx, 0, 'egress_purity_map')
    } else {
      normalizedDashSubfields.push('egress_purity_map')
    }
  }
  const clampScale = (v: unknown) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) return 100
    return Math.min(135, Math.max(85, Math.round(n)))
  }

  const rawToolboxWidgets = dedupStrings(
    merged.toolboxWidgets,
    DEFAULT_ADVANCED_CUSTOMIZATION.toolboxWidgets
  )
  const migratedToolboxWidgets: string[] = []
  for (const w of rawToolboxWidgets) {
    if (w === 'terminal_kernel') {
      if (!migratedToolboxWidgets.includes('terminal_proxy')) {
        migratedToolboxWidgets.push('terminal_proxy')
      }
      if (!migratedToolboxWidgets.includes('kernel_maintenance')) {
        migratedToolboxWidgets.push('kernel_maintenance')
      }
    } else if (!migratedToolboxWidgets.includes(w)) {
      migratedToolboxWidgets.push(w)
    }
  }

  const hiddenProxyNodes: Record<string, string[]> = {}
  if (merged.hiddenProxyNodes && typeof merged.hiddenProxyNodes === 'object') {
    for (const [k, v] of Object.entries(merged.hiddenProxyNodes)) {
      const cleanKey = k.trim()
      if (!cleanKey) continue
      const cleanList = dedupStrings(v, [])
      if (cleanList.length > 0) hiddenProxyNodes[cleanKey] = cleanList
    }
  }

  const clamp0To100 = (v: unknown, fallback: number): number => {
    if (typeof v === 'number') {
      return Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : fallback
    }
    if (typeof v === 'string') {
      const trimmed = v.trim()
      if (!trimmed) return fallback
      const n = Number(trimmed)
      return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : fallback
    }
    return fallback
  }

  return {
    ...merged,
    accentColor: /^#[0-9a-fA-F]{6}$/.test(merged.accentColor) ? merged.accentColor : '#006FEE',
    sidebarStyle: merged.sidebarStyle === 'soft' ? 'soft' : 'solid',
    sidebarWidth: Math.min(320, Math.max(180, Number(merged.sidebarWidth) || 228)),
    tunMtu: Math.min(65535, Math.max(576, Number(merged.tunMtu) || 1500)),
    navOrder,
    hiddenNavItems,
    dashboardWidgets: rawDashWidgets,
    dashboardSubfields: normalizedDashSubfields,
    dashboardQuickGroup:
      typeof merged.dashboardQuickGroup === 'string' ? merged.dashboardQuickGroup.trim() : '',
    profileCardFields: dedupStrings(
      merged.profileCardFields,
      DEFAULT_ADVANCED_CUSTOMIZATION.profileCardFields
    ),
    trafficWidgets: dedupStrings(
      merged.trafficWidgets,
      DEFAULT_ADVANCED_CUSTOMIZATION.trafficWidgets
    ),
    toolboxWidgets: migratedToolboxWidgets,
    proxyNodeFields: dedupStrings(
      merged.proxyNodeFields,
      DEFAULT_ADVANCED_CUSTOMIZATION.proxyNodeFields
    ).filter((x) => KNOWN_PROXY_NODE_FIELD_SET.has(x)),
    proxyNodeLayout: (() => {
      if (raw?.proxyNodeLayout) {
        return normalizeProxyNodeCardLayout(raw.proxyNodeLayout)
      }
      if (Array.isArray(raw?.proxyNodeFields)) {
        const legacySet = new Set(
          raw.proxyNodeFields.filter((x): x is string => typeof x === 'string')
        )
        const legacyAbove = ['protocol', 'delay', 'ip', 'asn', 'risk', 'tags'] as const
        const hidden = legacyAbove.filter((id) => !legacySet.has(id))
        const left = DEFAULT_PROXY_NODE_CARD_LAYOUT.left.filter(
          (id) => !hidden.includes(id as (typeof legacyAbove)[number])
        )
        const right = DEFAULT_PROXY_NODE_CARD_LAYOUT.right.filter(
          (id) => !hidden.includes(id as (typeof legacyAbove)[number])
        )
        return normalizeProxyNodeCardLayout({
          left,
          right,
          hidden,
          showPurity: legacySet.has('purity')
        })
      }
      return normalizeProxyNodeCardLayout(undefined)
    })(),
    autoProbeOnHover:
      typeof raw?.autoProbeOnHover === 'boolean' ? raw.autoProbeOnHover : true,
    layoutSchemaVersion: Math.max(4, schemaVersion),
    uiScalePct: clampScale(merged.uiScalePct),
    fontScalePct: clampScale(merged.fontScalePct),
    proxyGroupOrder: dedupStrings(merged.proxyGroupOrder, []),
    hiddenProxyGroups: dedupStrings(merged.hiddenProxyGroups, []),
    hiddenProxyNodes,
    wallpaperMode:
      merged.wallpaperMode === 'preset' || merged.wallpaperMode === 'custom'
        ? merged.wallpaperMode
        : 'none',
    wallpaperPreset:
      merged.wallpaperPreset === 'mist' ||
      merged.wallpaperPreset === 'sunset' ||
      merged.wallpaperPreset === 'grid'
        ? merged.wallpaperPreset
        : 'aurora',
    wallpaperDataPath:
      typeof merged.wallpaperDataPath === 'string' && merged.wallpaperDataPath.trim()
        ? merged.wallpaperDataPath
        : null,
    wallpaperOpacityPct: clamp0To100(merged.wallpaperOpacityPct, 18),
    wallpaperBlurPx: clamp0To100(merged.wallpaperBlurPx, 12),
    cardOpacityPct: clamp0To100(merged.cardOpacityPct, 100),
    cardBlurPx: clamp0To100(merged.cardBlurPx, 0),
    shellOpacityPct: clamp0To100(merged.shellOpacityPct, 92),
    dashboardProbeIds: dedupStrings(
      merged.dashboardProbeIds,
      DEFAULT_DASHBOARD_PROBE_IDS
    ).filter((id) => id.trim().length > 0 && id.length <= 80),
    toolboxProbeIds: dedupStrings(
      merged.toolboxProbeIds,
      DEFAULT_TOOLBOX_PROBE_IDS
    ).filter((id) => id.trim().length > 0 && id.length <= 80),
    customServiceProbes: Array.isArray(merged.customServiceProbes)
      ? (() => {
          const out: CustomServiceProbe[] = []
          const seen = new Set<string>()
          for (const rawItem of merged.customServiceProbes) {
            if (!rawItem || typeof rawItem !== 'object') continue
            const id = typeof rawItem.id === 'string' ? rawItem.id.trim() : ''
            const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : ''
            const url = typeof rawItem.url === 'string' ? rawItem.url.trim() : ''
            const validUrl = isSafePublicHttpUrl(url)
            if (!id || !name || !validUrl || seen.has(id)) continue
            seen.add(id)
            const ic =
              typeof rawItem.iconUrl === 'string' ? isSafePublicHttpUrl(rawItem.iconUrl) : null
            out.push({
              id,
              name,
              url: validUrl,
              iconUrl: ic,
              category: typeof rawItem.category === 'string' ? rawItem.category.trim() : null
            })
            if (out.length >= 40) break
          }
          return out
        })()
      : [],
    onboardingDismissed: Boolean(merged.onboardingDismissed),
    geodataMode: Boolean(merged.geodataMode),
    geodataLoader:
      merged.geodataLoader === 'memconservative' ? 'memconservative' : 'standard',
    geoAutoUpdate: Boolean(merged.geoAutoUpdate),
    geoUpdateIntervalHours: (() => {
      const n = Number(merged.geoUpdateIntervalHours)
      if (!Number.isFinite(n) || n <= 0) return 24
      return Math.min(720, Math.max(1, Math.round(n)))
    })(),
    geoxGeoipUrl: typeof merged.geoxGeoipUrl === 'string' ? merged.geoxGeoipUrl.trim() : '',
    geoxGeositeUrl: typeof merged.geoxGeositeUrl === 'string' ? merged.geoxGeositeUrl.trim() : '',
    geoxMmdbUrl: typeof merged.geoxMmdbUrl === 'string' ? merged.geoxMmdbUrl.trim() : '',
    geoxAsnUrl: typeof merged.geoxAsnUrl === 'string' ? merged.geoxAsnUrl.trim() : ''
  }
}

export type SystemProxyMode = 'off' | 'manual' | 'pac'

export interface PacScriptPreview {
  pacUrl: string
  script: string
  running: boolean
  mode: SystemProxyMode
}

export interface HotkeyConfig {
  toggleWindow: string
  cycleSysproxy: string
  toggleTun: string
  cycleProxyMode: string
}

export interface AppSettings {
  uiMode: UiMode
  skin: SkinName
  brandName: string
  brandSubtitle: string
  mixedPort: number
  controllerPort: number
  controllerSecret: string
  proxyMode: 'rule' | 'global' | 'direct'
  dnsEnhancedMode: 'redir-host' | 'fake-ip'
  dnsOverrideProtection: boolean
  customNameservers: string[]
  engineMode: EngineMode
  systemProxyEnabled: boolean
  systemProxyMode?: SystemProxyMode
  pacPort?: number
  pacCustomBypass?: string[]
  tunEnabled: boolean
  mihomoPath: string | null
  font: FontSettings
  webdav: WebDavConfig
  delayTestUrl: string
  advanced?: AdvancedCustomization
  appSplitEnabled?: boolean
  appSplitMode?: 'auto' | 'whitelist' | 'blacklist'
  appDefaultProxyGroup?: string
  appTunIntegration?: boolean
  directBypassLanTargets?: string[]
  directBypassExcludeGateway?: boolean
  launchAtLogin?: boolean
  startMinimized?: boolean
  closeToTray?: boolean
  autoStartCore?: boolean
  hotkeys?: HotkeyConfig
  floatingWidgetEnabled?: boolean
  floatingWidgetX?: number | null
  floatingWidgetY?: number | null
}

export interface ParsedRuleRow {
  index: number
  raw: string
  kind: string
  payload: string
  target: string
  isProcess: boolean
  noResolve: boolean
}

export interface ProfileMeta {
  id: string
  name: string
  url: string | null
  updatedAt: string
  proxyCount: number
  groupCount: number
  chainedCount: number
  ruleCount: number
  providerCount: number
  uploadBytes: number | null
  downloadBytes: number | null
  totalBytes: number | null
  expireTs: number | null
  updateIntervalHours?: number | null
  autoUpdate?: boolean
  useProxy?: boolean
  webPageUrl?: string | null
}

export interface ProfileStore {
  activeId: string | null
  profiles: ProfileMeta[]
}

export interface ChainedProxyRule {
  id: string
  name: string
  landingNode: string
  dialerProxy: string
  landingGroup?: string | null
  dialerGroup?: string | null
  enabled: boolean
  note: string
}

export type MatchKind =
  | 'installedApp'
  | 'runningProcess'
  | 'exePath'
  | 'shortcut'
  | 'processName'

export type RouteTarget =
  | { kind: 'direct' }
  | { kind: 'reject' }
  | { kind: 'followRules' }
  | { kind: 'proxyGroup'; group: string }
  | { kind: 'proxyNode'; group: string; node: string }
  | { kind: 'chainedProxy'; chainId: string }

export interface AppProxyRule {
  id: string
  name: string
  enabled: boolean
  matchKind: MatchKind
  matchValue: string
  exePath: string | null
  iconDataUrl: string | null
  includeChildren: boolean
  cmdlinePattern: string | null
  target: RouteTarget
  verifiedHits: number
  lastExitIp: string | null
  killSwitch?: boolean
  allowQuic?: boolean
  bypassTailscale?: boolean
  bypassLanDirect?: boolean
  category?: string | null
  uploadLimitKbps?: number | null
  downloadLimitKbps?: number | null
}

export interface UserRuleOverride {
  id: string
  enabled: boolean
  ruleType: string
  payload: string
  target: string
  noResolve: boolean
  comment: string
}

export interface RuleProviderView {
  name: string
  behavior: string
  vehicleType: string
  ruleCount: number
  updatedAt?: string | null
}

export interface ProxyProviderView {
  name: string
  vehicleType: string
  providerType: string
  proxyCount: number
  updatedAt?: string | null
  uploadBytes?: number | null
  downloadBytes?: number | null
  totalBytes?: number | null
  expireTs?: number | null
  proxyNames: string[]
}

export interface GeoAssetInfo {
  key: string
  fileName: string
  exists: boolean
  sizeBytes: number
  modifiedAt?: string | null
  path: string
}

export interface CoreReleaseCheck {
  currentVersion?: string | null
  latestVersion: string
  publishedAt?: string | null
  releaseUrl: string
  downloadUrl?: string | null
  assetName?: string | null
  assetSha256?: string | null
  checksumUrl?: string | null
  hasUpdate: boolean
  channel: string
}

export interface SystemFontInfo {
  name: string
  family: string
  file: string
  isPingfang: boolean
}

export interface CustomFontMeta {
  id: string
  displayName: string
  familyName: string
  fileName: string
  format: string
  weight?: number
  sizeBytes: number
  importedAt: string
}

export interface FontInventory {
  pingfangInstalled: boolean
  systemFonts: SystemFontInfo[]
  customFonts: CustomFontMeta[]
}

export interface InstalledAppInfo {
  id: string
  name: string
  exePath: string
  source: string
  publisher: string | null
  iconDataUrl: string | null
}

export interface RunningProcessInfo {
  pid: number
  name: string
  exePath: string | null
  cmdline: string | null
  parentPid?: number | null
  parentName?: string | null
  iconDataUrl?: string | null
}

export interface ProxyNodeDetail {
  name: string
  proxyType: string
  now: string | null
  all: string[]
  delay: number | null
  dialerProxy: string | null
  udp: boolean
  server?: string | null
}

export interface ProxyGroupView {
  name: string
  groupType: string
  now: string
  all: string[]
  icon: string | null
  hidden: boolean
}

export interface ProxiesSnapshot {
  groups: ProxyGroupView[]
  nodes: Record<string, ProxyNodeDetail>
  coreRunning: boolean
}

export interface CoreStatus {
  running: boolean
  pid: number | null
  mihomoPath: string | null
  version: string | null
  mixedPort: number
  controllerPort: number
  configPath: string
  lastError: string | null
}

export interface AuditCheckItem {
  layer: number
  title: string
  status: 'ok' | 'warn' | 'error'
  detail: string
  fixableId: string | null
}

export interface PortOwnerInfo {
  port: number
  pid: number
  processName: string
}

export interface SixLayerAuditReport {
  checkedAt: string
  overall: 'ok' | 'warn' | 'error'
  systemProxyEnabled: boolean
  systemProxyServer: string | null
  wpadEnabled?: boolean
  dnsServers: string[]
  fakeIpResidual: boolean
  activePorts: number[]
  portBindings?: PortOwnerInfo[]
  items: AuditCheckItem[]
}

export interface RepairSnapshotMeta {
  id: string
  createdAt: string
  action: string
  description: string
  proxyEnable: number | null
  proxyServer: string | null
  autoConfigUrl: string | null
  proxyOverride?: string | null
  envBackups?: Record<string, string | null>
  gitProxyBackups?: Record<string, string | null>
  winhttpBackup?: string | null
  autoDetectBackup?: number | null
  wpadBlobBackup?: number[] | null
}

export interface ConnectivityTargetResult {
  serviceId?: string | null
  name: string
  url: string
  ok: boolean
  statusCode: number | null
  latencyMs: number | null
  viaProxy: boolean
  error: string | null
  iconUrl?: string | null
}

export interface ExitIpInfo {
  ip: string
  country: string | null
  city: string | null
  isp: string | null
  viaProxy: boolean
  error: string | null
  countryCode?: string | null
  region?: string | null
  asn?: string | null
  org?: string | null
  riskScore?: number | null
  purityScore?: number | null
  riskLevel?: 'low' | 'medium' | 'high' | string | null
  networkType?: 'residential' | 'datacenter' | 'mobile' | 'unknown' | string | null
  isNative?: boolean | null
  isResidential?: boolean | null
  latitude?: number | null
  longitude?: number | null
}

export interface WinDivertListenerPlan {
  routeId: string
  routeName: string
  localPort: number
  targetOutbound: string
  includeChildren: boolean
  cmdlinePattern: string | null
}

export interface WinDivertStatus {
  available: boolean
  running: boolean
  isAdmin: boolean
  driverPresent: boolean
  driverPath: string | null
  message: string
  activePlans: WinDivertListenerPlan[]
}

export interface ConnectionItem {
  id: string
  host: string
  destinationIp: string
  destinationPort: string
  network: string
  process: string
  processPath: string
  rule: string
  rulePayload: string
  chains: string[]
  upload: number
  download: number
  start: string
  sourceIp?: string
  sourcePort?: string
  inboundName?: string
  inboundIp?: string
  inboundPort?: string
  connType?: string
  dnsMode?: string
  sniffHost?: string
  specialProxy?: string
  interfaceName?: string
  uid?: number | null
}

export interface CloseConnectionsResult {
  matched: number
  closed: number
}

export interface SystemConnectionsSnapshot {
  capturedAt: string
  externalProxyPort: number | null
  externalProxyProcess: string | null
  adapters: string[]
  connections: ConnectionItem[]
  estatsAvailable?: boolean
  nicUpBps?: number
  nicDownBps?: number
  nicSessionUpload?: number
  nicSessionDownload?: number
}

export type NavPage =
  | 'dashboard'
  | 'proxies'
  | 'node_monitor'
  | 'chains'
  | 'proxy_pool'
  | 'link_aggregation'
  | 'overlay_mesh'
  | 'apps'
  | 'profiles'
  | 'connections'
  | 'traffic'
  | 'rules'
  | 'resources'
  | 'toolbox'
  | 'logs'
  | 'settings'

export interface TelemetrySpeedPoint {
  tsMs: number
  upBps: number
  downBps: number
}

export interface LiveNicTelemetry {
  ifIndex: number
  alias: string
  isPhysical: boolean
  connected: boolean
  upBps: number
  downBps: number
  rxBytes: number
  txBytes: number
  history: TelemetrySpeedPoint[]
  minuteHistory?: TelemetrySpeedPoint[]
}

export interface LiveTelemetrySnapshot {
  running: boolean
  uptimeSecs: number
  upBps: number
  downBps: number
  uploadTotal: number
  downloadTotal: number
  memoryBytes: number
  activeConnections: number
  proxiedConnections: number
  directConnections: number
  blockedConnections: number
  trackedAppsCount: number
  sampledAtMs: number
  history: TelemetrySpeedPoint[]
  sysUpBps?: number
  sysDownBps?: number
  sysActiveConnections?: number
  sysHistory?: TelemetrySpeedPoint[]
  minuteHistory?: TelemetrySpeedPoint[]
  sysMinuteHistory?: TelemetrySpeedPoint[]
  nics?: LiveNicTelemetry[]
}

export interface MonitorTargetConfig {
  id: string
  name: string
  kind: 'node' | 'vps'
  proxyName?: string | null
  firstHopNode?: string | null
  vpsHost?: string | null
  vpsPort?: number | null
  enabled: boolean
  note?: string | null
}

export interface MonitorPolicy {
  enabled: boolean
  intervalSecs: number
  sampleCount: number
  bandwidthTestUrl: string
  bandwidthMaxBytes: number
  autoSwitchEnabled: boolean
  targetGroup?: string | null
  failStreakThreshold: number
  scoreMargin: number
  cooldownSecs: number
}

export interface MonitorSamplePoint {
  tsMs: number
  avgRttMs?: number | null
  jitterMs?: number | null
  lossPct: number
  downMbps?: number | null
  score: number
  ok: boolean
}

export interface MonitorTargetState {
  targetId: string
  online: boolean
  avgRttMs?: number | null
  p95RttMs?: number | null
  jitterMs?: number | null
  lossPct: number
  downMbps?: number | null
  score: number
  failStreak: number
  lastCheckedMs: number
  lastError?: string | null
  ippureCountryCode?: string | null
  ippureRiskScore?: number | null
  history: MonitorSamplePoint[]
}

export interface MonitorSwitchLogEntry {
  tsMs: number
  group: string
  fromNode?: string | null
  toNode: string
  reason: string
  scoreFrom?: number | null
  scoreTo: number
}

export interface NodeMonitorConfig {
  targets: MonitorTargetConfig[]
  policy: MonitorPolicy
}

export interface NodeMonitorSnapshot {
  config: NodeMonitorConfig
  states: MonitorTargetState[]
  switchLogs: MonitorSwitchLogEntry[]
  lastAutoSwitchMs?: number | null
  updatedAtMs: number
}

export interface AiServiceCheck {
  service: 'chatgpt' | 'claude' | 'gemini' | string
  label: string
  status: 'available' | 'restricted' | 'unknown' | 'error'
  countryCode?: string | null
  regionInferred: boolean
  detail?: string | null
  latencyMs?: number | null
  iconUrl?: string | null
}

export interface EgressAiProbeReport {
  viaProxy: boolean
  provider: string
  ip: string
  country?: string | null
  countryCode?: string | null
  region?: string | null
  city?: string | null
  asn?: string | null
  org?: string | null
  isp?: string | null
  riskScore?: number | null
  purityScore?: number | null
  riskLevel?: 'low' | 'medium' | 'high' | string | null
  networkType?: 'residential' | 'datacenter' | 'mobile' | 'unknown' | string | null
  isNative?: boolean | null
  isResidential?: boolean | null
  latitude?: number | null
  longitude?: number | null
  checkedAtMs: number
  aiChecks: AiServiceCheck[]
  errors: string[]
  routeMode?: string
  routeLabel?: string
}

export interface TrafficBucketWindow {
  startHourEpoch: number
  endHourEpoch: number
  label: string
}

export interface TrafficBucketPoint {
  label: string
  startHourEpoch: number
  endHourEpoch: number
  uploadBytes: number
  downloadBytes: number
}

export interface TrafficRuleStat {
  rule: string
  action: string
  uploadBytes: number
  downloadBytes: number
  hitCount: number
}

export interface TrafficProxyStat {
  proxyName: string
  uploadBytes: number
  downloadBytes: number
  connectionCount: number
}

export interface TrafficAppStat {
  processName: string
  processPath?: string | null
  uploadBytes: number
  downloadBytes: number
  connectionCount: number
}

export interface TrafficNicStat {
  nicName: string
  uploadBytes: number
  downloadBytes: number
  isPhysical?: boolean
  connected?: boolean
}

export interface TrafficStatsReport {
  totalUploadBytes: number
  totalDownloadBytes: number
  totalConnections: number
  buckets: TrafficBucketPoint[]
  rules: TrafficRuleStat[]
  proxies: TrafficProxyStat[]
  apps: TrafficAppStat[]
  nics?: TrafficNicStat[]
  nicTotalUploadBytes?: number
  nicTotalDownloadBytes?: number
  source?: string
  selectedNic?: string
  firstRecordedHourEpoch?: number | null
  lastUpdatedMs: number
}

export interface ProxyPoolEntry {
  id: string
  port: number
  proxyName: string
  enabled: boolean
  remark: string
  lastDelayMs?: number | null
  lastExitIp?: ExitIpInfo | null
  checkedAt?: string | null
}

export interface ProxyPoolConfig {
  enabled: boolean
  startPort: number
  listenHost: '127.0.0.1' | '0.0.0.0'
  protocol: 'mixed' | 'socks5' | 'http'
  authUser: string
  authPass: string
  maxRiskScore: number
  autoDisableHighRisk: boolean
  entries: ProxyPoolEntry[]
}

export interface DnsHijackReport {
  host: string
  localIps: string[]
  dohIps: string[]
  fakeIpDetected: boolean
  loopbackDetected: boolean
  ipv6Present: boolean
  hijackSuspected: boolean
  provider: string
  latencyMs: number
  summary: string
}

export interface TargetLatencyProbe {
  url: string
  resolvedIps: string[]
  roundsMs: Array<number | null>
  avgMs: number | null
  p95Ms: number | null
  jitterMs: number | null
  lossPct: number
  httpStatus: number | null
  stability: 'stable' | 'slow' | 'congested' | 'flaky' | 'down' | string
  viaProxy: boolean
  error: string | null
}

export interface DeepNetProbeItem {
  id: string
  label: string
  status: 'ok' | 'warn' | 'fail'
  latencyMs: number
  detail: string
}

export interface DeepNetProbesReport {
  testedAt: string
  wpadEnabled: boolean
  wpadAutoDetect: boolean
  items: DeepNetProbeItem[]
}

export interface UwpLoopbackApp {
  name: string
  sid: string
}

export const MUX_OUTBOUND_NAME = '_sx_multipath_mux'

export interface LinkAggregationLeg {
  id: string
  label: string
  nicAlias: string
  ifIndex: number
  mode: 'direct' | 'proxy' | string
  proxyName: string
  weight: number
  enabled: boolean
}

export interface LinkAggregationConfig {
  enabled: boolean
  listenPort: number
  scheduler: 'anti_starvation' | 'weighted_rr' | string
  failoverRetries: number
  quarantineSecs: number
  legs: LinkAggregationLeg[]
}

export interface LinkAggregationLegRuntime extends LinkAggregationLeg {
  connected: boolean
  ipv4: string | null
  ipv6: string | null
  upBps: number
  downBps: number
  totalTxBytes: number
  totalRxBytes: number
  activeFlows: number
  heavyFlows: number
  ewmaRttMs: number | null
  consecutiveFailures: number
  quarantinedUntilMs: number
  assignedStreams: number
  effectiveUpstreamPort: number | null
}

export interface LinkAggregationSelftestResult {
  totalStreams: number
  succeededStreams: number
  elapsedMs: number
  perLegStreams: Record<string, number>
  detail: string
}

export interface LinkAggregationSnapshot {
  config: LinkAggregationConfig
  running: boolean
  activeListenPort: number | null
  outboundProxyName: string
  totalActiveFlows: number
  totalHeavyFlows: number
  legs: LinkAggregationLegRuntime[]
  availableNics: LiveNicTelemetry[]
  lastError: string | null
}

export const OVERLAY_OUTBOUND_NAME = '_sx_overlay_easytier'

export type OverlayMeshMode = 'external_coexist' | 'single_tun_userspace'

export interface OverlayPeerItem {
  id: string
  hostname: string
  virtualIp: string
  provider: string
  online: boolean
  relayOrDirect: string
  lastPingMs: number | null
}

export interface OverlayMeshConfig {
  enabled: boolean
  mode: OverlayMeshMode | string
  virtualCidrs: string[]
  meshDomains: string[]
  tailscaleDnsServer: string
  managedEasytierEnabled: boolean
  easytierBinaryPath: string
  easytierSocks5Port: number
  easytierIpv4: string
  easytierNetworkName: string
  easytierNetworkSecret: string
  easytierPeers: string[]
}

export interface OverlayMeshSnapshot {
  config: OverlayMeshConfig
  detectedEasytierNics: string[]
  detectedTailscaleNics: string[]
  externalEasytierRunning: boolean
  externalTailscaleRunning: boolean
  detectedEasytierBin: string | null
  detectedTailscaleBin: string | null
  managedEasytierRunning: boolean
  managedEasytierPid: number | null
  cliPreview: string
  socks5BindWarning: string
  windowsNetworkProfile?: 'public' | 'private' | 'domain' | 'unknown' | string
  firewallLoopbackCommand?: string
  peers: OverlayPeerItem[]
  injectedRulesPreview: string[]
  lastError: string | null
}

export interface ServiceStatusSnapshot {
  installed: boolean
  running: boolean
  pipeReachable: boolean
  protocolVersion: number
  servicePid: number | null
  message: string
  canManage: boolean
}

export type OverrideKind = 'yaml' | 'js'
export type OverrideScope = 'global' | 'profile'

export interface OverrideItem {
  id: string
  name: string
  kind: OverrideKind
  scope: OverrideScope
  profileId: string | null
  enabled: boolean
  order: number
  updatedAt: string
  lastError: string | null
}

export interface OverrideStore {
  items: OverrideItem[]
}

export interface OverrideDiffPreview {
  beforeLines: number
  afterLines: number
  diff: string
  truncated: boolean
  appliedIds: string[]
  skipped: string[]
}

export interface RuleMatchResult {
  matched: boolean
  ruleIndex: number | null
  ruleLine: string | null
  ruleType: string | null
  payload: string | null
  target: string | null
  reason: string
  skippedDynamicRules: number
}

export type DnsQueryType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'HTTPS'

export interface DnsQueryAnswer {
  name: string
  rtype: string
  ttl: number
  data: string
}

export interface DnsQueryResponse {
  status: number
  question: string
  qtype: DnsQueryType
  answers: DnsQueryAnswer[]
  elapsedMs: number
}

export interface UrlSchemeStatus {
  prismlineRegistered?: boolean
  clashRegistered: boolean
  mihomoRegistered: boolean
  registeredExe: string | null
  currentExe: string
  portableMode: boolean
  dataDir: string
  canManage: boolean
}
