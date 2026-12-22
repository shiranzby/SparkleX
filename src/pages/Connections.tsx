import { useEffect, useMemo, useRef, useState } from 'react'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Globe,
  Info,
  Layers,
  LayoutGrid,
  Link2,
  ListFilter,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Route,
  Shield,
  SlidersHorizontal,
  Table2,
  Unplug,
  X
} from 'lucide-react'
import { CascadeRoutePicker, formatRouteTargetSummary } from '../components/CascadeRoutePicker'
import { Modal } from '../components/Modal'
import { OutboundTargetPicker } from '../components/OutboundTargetPicker'
import { formatConnectionsCsv } from '../utils/powerFeatures'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api } from '../services/api'
import {
  getCachedSystemConnections,
  invalidateEgressCache,
  invalidateRulesRuntimeCache,
  setCachedSystemConnections
} from '../services/runtimeWarmCache'
import { invalidateExitMatrixCache } from '../services/exitMatrixCache'
import { useAppStore } from '../store/useAppStore'
import {
  DEFAULT_ADVANCED_CUSTOMIZATION,
  type AppProxyRule,
  type ConnectionItem,
  type RouteTarget,
  type SystemConnectionsSnapshot,
  type UserRuleOverride
} from '../types/sparklex'
import {
  buildDeterministicAppRuleId,
  findReusableAppRule,
  resolveRouteTargetFromChains
} from '../utils/appRouting'
import { formatBytes, formatSpeed, formatUptime } from '../utils/format'
import { copyTextWithFallback } from '../utils/clipboard'

export { buildDeterministicAppRuleId, findReusableAppRule, resolveRouteTargetFromChains }

const HEADER_METRIC_DEFS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'relay', label: 'Relay 端口' },
  { id: 'nat', label: 'NAT 活跃数' },
  { id: 'jobs', label: 'Jobs 总连接' },
  { id: 'proxied', label: 'Proxied 已代理' },
  { id: 'blocked', label: 'Blocked 已拦截' },
  { id: 'active', label: '代理/直连分布' },
  { id: 'speed', label: '实时聚合速率' },
  { id: 'total', label: '活动连接用量' }
]

const FIELD_DEFS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'icon', label: '应用图标' },
  { id: 'source', label: '来源地址' },
  { id: 'destination', label: '接收地址' },
  { id: 'interface', label: '出站网卡' },
  { id: 'protocol', label: '传输协议' },
  { id: 'chain', label: '代理链路' },
  { id: 'speed', label: '实时速率' },
  { id: 'traffic', label: '流量使用量' },
  { id: 'duration', label: '连接时长' },
  { id: 'dns', label: 'DNS 模式' },
  { id: 'sni', label: '域名 / SNI' },
  { id: 'process', label: '进程路径' },
  { id: 'rule', label: '命中规则' }
]

interface EnrichedConn {
  raw: ConnectionItem
  upBps: number
  downBps: number
  durationSecs: number
  isProxied: boolean
  isBlocked: boolean
  closedAt?: string
}

function getConnProcessName(conn: ConnectionItem): string {
  return conn.process.trim() || conn.processPath.split(/[\\/]/).pop()?.trim() || ''
}

function isConnBlocked(c: ConnectionItem): boolean {
  return (
    c.chains.some((x) => {
      const u = x.toUpperCase()
      return u === 'REJECT' || u === 'REJECT-DROP'
    }) || c.rule.toUpperCase().includes('REJECT')
  )
}

function isConnProxied(c: ConnectionItem): boolean {
  if (c.id.startsWith('sys-')) {
    return c.rule === 'LOCAL-PROXY' || c.rule === 'PROXY-UPSTREAM'
  }
  if (c.chains.length === 0) return false
  return !c.chains.every((x) => {
    const u = x.toUpperCase()
    return u === 'DIRECT' || u === 'REJECT' || u === 'REJECT-DROP'
  })
}

type ConnSortKey = 'newest' | 'speed' | 'traffic' | 'duration'
type ConnStatusFilter = 'all' | 'proxied' | 'direct' | 'blocked' | 'udp'

function formatIpCidr(rawIp: string): { type: 'IP-CIDR' | 'IP-CIDR6'; payload: string } | null {
  const ip = rawIp.trim()
  if (!ip) return null
  if (/^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(ip)) {
    const parts = ip.split('.').map(Number)
    if (parts.every((n) => n >= 0 && n <= 255)) {
      return { type: 'IP-CIDR', payload: `${ip}/32` }
    }
    return null
  }
  if (/^[0-9a-fA-F:]+$/.test(ip) && ip.includes(':')) {
    const dblParts = ip.split('::')
    if (dblParts.length > 2) return null
    const left = dblParts[0] ? dblParts[0].split(':') : []
    const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : []
    const validHextet = (h: string) => /^[0-9a-fA-F]{1,4}$/.test(h)
    if (!left.every(validHextet) || !right.every(validHextet)) return null
    const total = left.length + right.length
    if (dblParts.length === 1 && total !== 8) return null
    if (dblParts.length === 2 && total >= 8) return null
    return { type: 'IP-CIDR6', payload: `${ip}/128` }
  }
  return null
}

function isValidQuickRuleDomain(rawHost: string): boolean {
  const host = rawHost.trim()
  if (!host || /\s/.test(host) || host.includes('(UDP)') || host.includes(':')) {
    return false
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return false
  }
  return host.includes('.')
}

function computeDurationSecs(startIso: string, nowMs: number): number {
  const normalized = startIso.replace(/(\.\d{3})\d+/, '$1')
  const parsed = Date.parse(normalized)
  if (!Number.isFinite(parsed)) return 0
  return Math.max(0, Math.floor((nowMs - parsed) / 1000))
}

function lookupProcessIcon(
  conn: ConnectionItem,
  processIcons: Record<string, string | null>,
  appRules: AppProxyRule[]
): string | null {
  const exe = conn.processPath.trim().replace(/\//g, '\\').toLowerCase()
  const proc = getConnProcessName(conn).toLowerCase()
  if (exe && processIcons[exe]) return processIcons[exe]
  if (proc && processIcons[proc]) return processIcons[proc]
  return matchAppIcon(conn, appRules)
}

function matchAppIcon(conn: ConnectionItem, appRules: AppProxyRule[]): string | null {
  const exe = conn.processPath.trim().toLowerCase()
  const proc = getConnProcessName(conn).toLowerCase()
  for (const rule of appRules) {
    if (!rule.iconDataUrl) continue
    const ruleExe = (rule.exePath || '').trim().toLowerCase()
    if (exe && ruleExe && ruleExe === exe) return rule.iconDataUrl
    if (proc && rule.matchValue.trim().toLowerCase() === proc) return rule.iconDataUrl
  }
  return null
}

export function ConnectionsPage() {
  const {
    settings,
    connections,
    proxies,
    chains,
    appRules,
    processIcons,
    resolveProcessIcon,
    refreshConnections,
    refreshRulesAndChains,
    refreshUserRules,
    pageFilterIntent,
    consumePageFilterIntent,
    navigateWithFilter,
    patchAdvanced,
    notify
  } = useAppStore()
  const docVisible = useDocumentVisible()
  const prevActiveRef = useRef(true)

  const adv = settings?.advanced ?? DEFAULT_ADVANCED_CUSTOMIZATION
  const visibleMetrics = useMemo(
    () => new Set(adv.connectionHeaderMetrics ?? DEFAULT_ADVANCED_CUSTOMIZATION.connectionHeaderMetrics),
    [adv.connectionHeaderMetrics]
  )
  const visibleFields = useMemo(
    () => new Set(adv.connectionVisibleFields ?? DEFAULT_ADVANCED_CUSTOMIZATION.connectionVisibleFields),
    [adv.connectionVisibleFields]
  )
  const layout = adv.connectionLayout ?? 'card'

  const [paused, setPaused] = useState(false)
  const [query, setQuery] = useState('')
  const [connTab, setConnTab] = useState<'active' | 'closed'>('active')
  const [monitorMode, setMonitorMode] = useState<'auto' | 'system' | 'core'>('auto')
  const [sysSnap, setSysSnap] = useState<SystemConnectionsSnapshot | null>(
    () => getCachedSystemConnections()
  )
  const [exitFilter, setExitFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<ConnStatusFilter>('all')
  const [sortKey, setSortKey] = useState<ConnSortKey>('newest')
  const [sortAsc, setSortAsc] = useState(false)
  const [groupMode, setGroupMode] = useState<'flat' | 'grouped'>('flat')

  useEffect(() => {
    if (pageFilterIntent?.page === 'connections') {
      const q = consumePageFilterIntent('connections')
      if (q !== null) {
        setQuery(q)
        setExitFilter('all')
        setStatusFilter('all')
        setConnTab('active')
      }
    }
  }, [pageFilterIntent, consumePageFilterIntent])
  const [autoKickOnRoute, setAutoKickOnRoute] = useState(true)
  const [showCustomPopover, setShowCustomPopover] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const sysReqRef = useRef(0)
  const mountedRef = useRef(true)
  const prevSourceKeyRef = useRef<string>('')
  const hasCoreConnsRef = useRef(connections.length > 0)
  hasCoreConnsRef.current = connections.length > 0

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [detailConn, setDetailConn] = useState<EnrichedConn | null>(null)
  const defaultQuickTarget = useMemo(() => {
    const sel = proxies.groups.find(
      (g) => !g.hidden && g.name !== 'GLOBAL' && g.groupType.toLowerCase() === 'selector'
    )
    return sel?.name || 'PROXY'
  }, [proxies.groups])
  const [quickRuleTarget, setQuickRuleTarget] = useState('PROXY')
  const [quickRuleMode, setQuickRuleMode] = useState<'DOMAIN-SUFFIX' | 'DOMAIN' | 'IP'>('DOMAIN-SUFFIX')

  const detailConnId = detailConn?.raw.id ?? null
  useEffect(() => {
    if (!detailConn) return
    setQuickRuleTarget(defaultQuickTarget)
    const domain = (detailConn.raw.host || detailConn.raw.sniffHost || '').trim()
    setQuickRuleMode(isValidQuickRuleDomain(domain) ? 'DOMAIN-SUFFIX' : 'IP')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailConnId])

  const [cascadeConn, setCascadeConn] = useState<ConnectionItem | null>(null)
  const [cascadeTarget, setCascadeTarget] = useState<RouteTarget>({ kind: 'direct' })
  const [cascadeKickOld, setCascadeKickOld] = useState(true)

  const prevSampleRef = useRef<{ tsMs: number; map: Map<string, { upload: number; download: number; item: ConnectionItem }> }>({
    tsMs: Date.now(),
    map: new Map()
  })
  const [speedMap, setSpeedMap] = useState<Map<string, { upBps: number; downBps: number }>>(new Map())
  const [closedList, setClosedList] = useState<EnrichedConn[]>([])
  const [nowMs, setNowMs] = useState(() => Date.now())

  const fetchSystemSnapshot = useMemo(
    () => async () => {
      const reqId = ++sysReqRef.current
      try {
        const snap = await api.getSystemConnections()
        if (sysReqRef.current === reqId) {
          setCachedSystemConnections(snap)
          if (mountedRef.current) {
            setSysSnap(snap)
          }
        }
      } catch {
        // Silent recovery on poll
      }
    },
    []
  )

  useEffect(() => {
    void Promise.all([refreshConnections(), refreshRulesAndChains()])
    if (monitorMode === 'system' || (monitorMode === 'auto' && !hasCoreConnsRef.current)) {
      void fetchSystemSnapshot()
    }
  }, [refreshConnections, refreshRulesAndChains, fetchSystemSnapshot, monitorMode])

  useEffect(() => {
    const active = !paused && docVisible
    const justResumed = !prevActiveRef.current && active
    prevActiveRef.current = active
    if (!active) return
    let inFlight = false
    const poll = () => {
      if (inFlight) return
      inFlight = true
      const tasks: Array<Promise<unknown>> = []
      if (monitorMode !== 'system') {
        tasks.push(refreshConnections().catch(() => undefined))
      }
      if (monitorMode === 'system' || (monitorMode === 'auto' && !hasCoreConnsRef.current)) {
        tasks.push(fetchSystemSnapshot())
      }
      void Promise.allSettled(tasks).finally(() => {
        inFlight = false
      })
    }
    if (justResumed) poll()
    const intervalMs = Math.max(1000, Math.min(10_000, adv.telemetryIntervalMs || 2200))
    const timer = setInterval(poll, intervalMs)
    return () => {
      clearInterval(timer)
    }
  }, [paused, docVisible, monitorMode, adv.telemetryIntervalMs, refreshConnections, fetchSystemSnapshot])

  const usingSystemMonitor =
    monitorMode === 'system' || (monitorMode === 'auto' && connections.length === 0)
  const activeSourceKey = usingSystemMonitor ? 'system' : 'core'

  const activeRawConnections = useMemo(() => {
    if (monitorMode === 'core') return connections
    if (monitorMode === 'system') return sysSnap?.connections ?? []
    if (connections.length > 0) return connections
    return sysSnap?.connections ?? connections
  }, [monitorMode, connections, sysSnap])

  const showDurationCol = visibleFields.has('duration')
  const hasActiveConns = activeRawConnections.length > 0
  useEffect(() => {
    if (paused || !docVisible || connTab !== 'active' || !hasActiveConns || !showDurationCol) {
      return
    }
    setNowMs(Date.now())
    const tickClock = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => clearInterval(tickClock)
  }, [paused, docVisible, connTab, hasActiveConns, showDurationCol])

  // Compute live per-connection upload/download rates and track newly closed connections
  useEffect(() => {
    const sampleTs = Date.now()
    setNowMs(sampleTs)
    const nextMap = new Map<string, { upload: number; download: number; item: ConnectionItem }>()
    for (const c of activeRawConnections) {
      nextMap.set(c.id, { upload: c.upload, download: c.download, item: c })
    }

    if (prevSourceKeyRef.current !== '' && prevSourceKeyRef.current !== activeSourceKey) {
      prevSourceKeyRef.current = activeSourceKey
      setSpeedMap(new Map())
      setExitFilter('all')
      prevSampleRef.current = { tsMs: sampleTs, map: nextMap }
      return
    }
    prevSourceKeyRef.current = activeSourceKey

    const prev = prevSampleRef.current
    const elapsedMs = sampleTs - prev.tsMs
    const bytesUnchanged =
      activeRawConnections.length === prev.map.size &&
      activeRawConnections.every((c) => {
        const old = prev.map.get(c.id)
        return old && old.upload === c.upload && old.download === c.download
      })
    if (prev.map.size > 0 && elapsedMs < 350 && bytesUnchanged) {
      return
    }
    const dtSecs = Math.max(0.5, elapsedMs / 1000)

    const nextSpeeds = new Map<string, { upBps: number; downBps: number }>()
    for (const c of activeRawConnections) {
      const old = prev.map.get(c.id)
      const upBps = old && c.upload >= old.upload ? Math.round((c.upload - old.upload) / dtSecs) : 0
      const downBps = old && c.download >= old.download ? Math.round((c.download - old.download) / dtSecs) : 0
      nextSpeeds.set(c.id, { upBps, downBps })
    }

    const disappeared: EnrichedConn[] = []
    const closedStamp = new Date(sampleTs).toISOString()
    for (const [oldId, oldEntry] of prev.map.entries()) {
      if (!nextMap.has(oldId)) {
        disappeared.push({
          raw: oldEntry.item,
          upBps: 0,
          downBps: 0,
          durationSecs: computeDurationSecs(oldEntry.item.start, sampleTs),
          isProxied: isConnProxied(oldEntry.item),
          isBlocked: isConnBlocked(oldEntry.item),
          closedAt: closedStamp
        })
      }
    }

    if (disappeared.length > 0) {
      setClosedList((prevClosed) => [...disappeared, ...prevClosed].slice(0, 200))
    }
    setSpeedMap(nextSpeeds)
    prevSampleRef.current = { tsMs: sampleTs, map: nextMap }
  }, [activeRawConnections, activeSourceKey])

  useEffect(() => {
    for (const c of activeRawConnections) {
      if (c.processPath) {
        resolveProcessIcon(c.processPath, getConnProcessName(c))
      }
    }
  }, [activeRawConnections, resolveProcessIcon])

  const enrichedActive = useMemo<EnrichedConn[]>(
    () =>
      activeRawConnections.map((raw) => {
        const sp = speedMap.get(raw.id)
        return {
          raw,
          upBps: sp?.upBps ?? 0,
          downBps: sp?.downBps ?? 0,
          durationSecs: computeDurationSecs(raw.start, nowMs),
          isProxied: isConnProxied(raw),
          isBlocked: isConnBlocked(raw)
        }
      }),
    [activeRawConnections, speedMap, nowMs]
  )

  const telemetrySummary = useMemo(() => {
    let natCount = 0
    let proxiedCount = 0
    let blockedCount = 0
    let totalUpBps = 0
    let totalDownBps = 0
    let totalUpload = 0
    let totalDownload = 0

    for (const item of enrichedActive) {
      const net = (item.raw.network || '').toLowerCase()
      if (net === 'udp') natCount += 1
      if (item.isBlocked) blockedCount += 1
      else if (item.isProxied) proxiedCount += 1
      totalUpBps += item.upBps
      totalDownBps += item.downBps
      totalUpload += item.raw.upload
      totalDownload += item.raw.download
    }

    const jobsCount = enrichedActive.length
    const directCount = Math.max(0, jobsCount - proxiedCount - blockedCount)
    const fallbackToNicCounters =
      usingSystemMonitor && Boolean(sysSnap) && !sysSnap?.estatsAvailable
    return {
      relayPort: settings?.mixedPort ?? 0,
      natCount,
      jobsCount,
      proxiedCount,
      blockedCount,
      directCount,
      usingNicAggregate: fallbackToNicCounters,
      totalUpBps: fallbackToNicCounters ? (sysSnap?.nicUpBps ?? 0) : totalUpBps,
      totalDownBps: fallbackToNicCounters ? (sysSnap?.nicDownBps ?? 0) : totalDownBps,
      totalUpload: fallbackToNicCounters ? (sysSnap?.nicSessionUpload ?? 0) : totalUpload,
      totalDownload: fallbackToNicCounters ? (sysSnap?.nicSessionDownload ?? 0) : totalDownload
    }
  }, [enrichedActive, settings?.mixedPort, usingSystemMonitor, sysSnap])

  const liveDetailConn = useMemo<EnrichedConn | null>(() => {
    if (!detailConn) return null
    return (
      enrichedActive.find((x) => x.raw.id === detailConn.raw.id) ??
      closedList.find((x) => x.raw.id === detailConn.raw.id) ??
      detailConn
    )
  }, [detailConn, enrichedActive, closedList])

  const sourceList = connTab === 'active' ? enrichedActive : closedList

  const exitFilterOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of sourceList) {
      const exitLabel =
        item.raw.chains.find((ch) => ch.toUpperCase() !== 'DIRECT') ||
        item.raw.interfaceName ||
        'DIRECT'
      counts.set(exitLabel, (counts.get(exitLabel) ?? 0) + 1)
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])
  }, [sourceList])

  useEffect(() => {
    if (exitFilter !== 'all' && !exitFilterOptions.some(([label]) => label === exitFilter)) {
      setExitFilter('all')
    }
  }, [exitFilter, exitFilterOptions])

  const closableConnections = useMemo(
    () => activeRawConnections.filter((c) => !c.id.startsWith('sys-')),
    [activeRawConnections]
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = sourceList.filter((item) => {
      const c = item.raw
      if (exitFilter !== 'all') {
        const exitLabel =
          c.chains.find((ch) => ch.toUpperCase() !== 'DIRECT') || c.interfaceName || 'DIRECT'
        if (exitLabel !== exitFilter) return false
      }
      if (statusFilter === 'proxied' && (!item.isProxied || item.isBlocked)) return false
      if (statusFilter === 'direct' && (item.isProxied || item.isBlocked)) return false
      if (statusFilter === 'blocked' && !item.isBlocked) return false
      if (statusFilter === 'udp' && c.network.toLowerCase() !== 'udp') return false
      if (!q) return true
      return [
        c.host,
        c.sniffHost,
        c.destinationIp,
        c.destinationPort,
        c.sourceIp,
        c.sourcePort,
        c.inboundName,
        c.interfaceName,
        c.dnsMode,
        c.connType,
        c.process,
        c.processPath,
        c.rule,
        c.rulePayload,
        ...c.chains
      ]
        .filter(Boolean)
        .some((v) => v!.toLowerCase().includes(q))
    })
    if (sortKey === 'newest') {
      return sortAsc ? [...list].reverse() : list
    }
    const dir = sortAsc ? 1 : -1
    return [...list].sort((a, b) => {
      if (sortKey === 'speed') {
        return ((a.upBps + a.downBps) - (b.upBps + b.downBps)) * dir
      }
      if (sortKey === 'traffic') {
        return ((a.raw.upload + a.raw.download) - (b.raw.upload + b.raw.download)) * dir
      }
      return (a.durationSecs - b.durationSecs) * dir
    })
  }, [sourceList, query, exitFilter, statusFilter, sortKey, sortAsc])

  const toggleSort = (key: ConnSortKey) => {
    if (sortKey === key) setSortAsc((v) => !v)
    else {
      setSortKey(key)
      setSortAsc(false)
    }
  }

  const groupedByProcess = useMemo(() => {
    const map = new Map<string, { procName: string; procPath: string; items: EnrichedConn[]; upBps: number; downBps: number; upload: number; download: number }>()
    for (const item of filtered) {
      const procName = getConnProcessName(item.raw) || '未知进程'
      const key = `${procName.toLowerCase()}::${item.raw.processPath.trim().toLowerCase()}`
      const existing = map.get(key)
      if (existing) {
        existing.items.push(item)
        existing.upBps += item.upBps
        existing.downBps += item.downBps
        existing.upload += item.raw.upload
        existing.download += item.raw.download
      } else {
        map.set(key, {
          procName,
          procPath: item.raw.processPath.trim(),
          items: [item],
          upBps: item.upBps,
          downBps: item.downBps,
          upload: item.raw.upload,
          download: item.raw.download
        })
      }
    }
    const groups = Array.from(map.entries()).map(([key, val]) => ({ key, ...val }))
    if (sortKey === 'speed') {
      const dir = sortAsc ? 1 : -1
      groups.sort((a, b) => ((a.upBps + a.downBps) - (b.upBps + b.downBps)) * dir)
    } else if (sortKey === 'traffic') {
      const dir = sortAsc ? 1 : -1
      groups.sort((a, b) => ((a.upload + a.download) - (b.upload + b.download)) * dir)
    } else if (sortKey === 'duration') {
      const dir = sortAsc ? 1 : -1
      const maxDur = (items: EnrichedConn[]) =>
        items.reduce((m, x) => (x.durationSecs > m ? x.durationSecs : m), 0)
      groups.sort((a, b) => (maxDur(a.items) - maxDur(b.items)) * dir)
    }
    return groups
  }, [filtered, sortKey, sortAsc])

  const toggleMetric = async (id: string) => {
    const next = new Set(visibleMetrics)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    await patchAdvanced({ connectionHeaderMetrics: Array.from(next) })
  }

  const toggleField = async (id: string) => {
    const next = new Set(visibleFields)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    await patchAdvanced({ connectionVisibleFields: Array.from(next) })
  }

  const resetDisplayPrefs = async () => {
    await patchAdvanced({
      connectionHeaderMetrics: [...DEFAULT_ADVANCED_CUSTOMIZATION.connectionHeaderMetrics],
      connectionVisibleFields: [...DEFAULT_ADVANCED_CUSTOMIZATION.connectionVisibleFields],
      connectionLayout: 'card'
    })
    notify('ok', '已恢复实时连接默认字段与排版')
  }

  const applyAppRouteForConnection = async (
    conn: ConnectionItem,
    target: RouteTarget,
    kickExisting: boolean,
    okPrefix: string
  ) => {
    const procName = getConnProcessName(conn)
    if (!procName) {
      notify('err', '该连接缺少进程标识，无法创建应用分流规则')
      return
    }

    const cleanExePath = conn.processPath.trim() || null
    const existing = findReusableAppRule(appRules, procName, cleanExePath)
    const rule: AppProxyRule = existing
      ? {
          ...existing,
          enabled: true,
          matchKind: existing.exePath || cleanExePath ? existing.matchKind : 'processName',
          matchValue: existing.matchValue || procName,
          exePath: existing.exePath || cleanExePath,
          killSwitch: target.kind === 'direct' ? false : existing.killSwitch,
          target
        }
      : {
          id: buildDeterministicAppRuleId(procName, cleanExePath),
          name: procName.replace(/\.exe$/i, ''),
          enabled: true,
          matchKind: cleanExePath ? 'exePath' : 'processName',
          matchValue: procName,
          exePath: cleanExePath,
          iconDataUrl: null,
          includeChildren: true,
          cmdlinePattern: null,
          killSwitch: false,
          allowQuic: true,
          bypassTailscale: false,
          bypassLanDirect: false,
          category: 'other',
          target,
          verifiedHits: 0,
          lastExitIp: null
        }

    try {
      await api.saveAppRule(rule)
      invalidateRulesRuntimeCache()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      let kickText = ''
      if (kickExisting) {
        const res = await api.closeProcessConnections(procName, cleanExePath)
        kickText = `，已踢断 ${res.closed}/${res.matched} 条旧连接`
      }
      await Promise.all([refreshRulesAndChains(), refreshConnections()])
      notify('ok', `${okPrefix} ${procName} → ${formatRouteTargetSummary(target, chains)}${kickText}`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const openCascadeModal = (conn: ConnectionItem) => {
    const procName = getConnProcessName(conn)
    const cleanExePath = conn.processPath.trim() || null
    const existing = procName ? findReusableAppRule(appRules, procName, cleanExePath) : null
    const fallbackTarget: RouteTarget = conn.id.startsWith('sys-')
      ? { kind: 'direct' }
      : resolveRouteTargetFromChains(conn.chains, proxies, chains)
    const initialTarget = existing?.target ?? fallbackTarget
    setCascadeConn(conn)
    setCascadeTarget(initialTarget)
    setCascadeKickOld(autoKickOnRoute)
  }

  const handleClose = async (id: string) => {
    if (id.startsWith('sys-')) {
      notify('info', '系统网卡级只读观测，不会中断外部软件连接')
      return
    }
    try {
      await api.closeConnection(id)
      await refreshConnections()
      notify('ok', '连接已断开')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleCloseAll = async () => {
    if (closableConnections.length === 0) return
    try {
      const results = await Promise.allSettled(
        closableConnections.map((c) => api.closeConnection(c.id))
      )
      await refreshConnections()
      const closed = results.filter((r) => r.status === 'fulfilled').length
      notify('ok', `已断开 ${closed}/${closableConnections.length} 条连接`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleAddQuickDomainRule = async () => {
    const activeDetail = liveDetailConn
    if (!activeDetail || activeDetail.raw.id.startsWith('sys-')) return
    const domain = (activeDetail.raw.host || activeDetail.raw.sniffHost || '').trim()
    const hasDomain = isValidQuickRuleDomain(domain)
    const ipInfo = formatIpCidr(activeDetail.raw.destinationIp || '')
    const effectiveMode: 'DOMAIN-SUFFIX' | 'DOMAIN' | 'IP' =
      quickRuleMode === 'IP' && ipInfo
        ? 'IP'
        : quickRuleMode !== 'IP' && hasDomain
          ? quickRuleMode
          : hasDomain
            ? 'DOMAIN-SUFFIX'
            : 'IP'
    let ruleType: UserRuleOverride['ruleType']
    let payload: string
    let noResolve = false
    if (effectiveMode === 'IP') {
      if (!ipInfo) {
        notify('err', '当前连接没有可提取的有效目标 IP')
        return
      }
      ruleType = ipInfo.type
      payload = ipInfo.payload
      noResolve = true
    } else {
      if (!hasDomain) {
        notify('err', '当前连接没有可提取的有效域名 / SNI')
        return
      }
      ruleType = effectiveMode
      payload = domain
    }
    const rule: UserRuleOverride = {
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ruleType,
      payload,
      target: quickRuleTarget,
      noResolve,
      enabled: true,
      comment: `来自实时连接 (${getConnProcessName(activeDetail.raw) || '未知进程'})`
    }
    try {
      await api.saveUserRule(rule)
      invalidateRulesRuntimeCache()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      await refreshUserRules()
      notify('ok', `已添加规则：${ruleType},${payload},${quickRuleTarget}${noResolve ? ',no-resolve' : ''}`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const renderConnectionCard = (item: EnrichedConn) => {
    const c = item.raw
    const procName = getConnProcessName(c)
    const matchedRule = procName
      ? findReusableAppRule(appRules, procName, c.processPath.trim() || null)
      : null
    const isSysRow = c.id.startsWith('sys-')
    const pinTarget: RouteTarget = isSysRow
      ? { kind: 'direct' }
      : resolveRouteTargetFromChains(c.chains, proxies, chains)
    const canPin = !isSysRow && (pinTarget.kind === 'proxyNode' || pinTarget.kind === 'chainedProxy')
    const iconUrl = visibleFields.has('icon')
      ? lookupProcessIcon(c, processIcons, appRules)
      : null
    const hostLabel = c.host || c.sniffHost || c.destinationIp || '-'
    const sniLabel = c.sniffHost && c.sniffHost !== c.host ? c.sniffHost : c.host

    return (
      <div
        key={`${c.id}-${item.closedAt ?? 'live'}`}
        style={{ contentVisibility: 'auto', containIntrinsicSize: '84px' }}
        onDoubleClick={() => setDetailConn(item)}
        className="px-4 py-3 flex flex-wrap items-start justify-between gap-3 hover:bg-[var(--surface-2)]/65 transition-colors"
      >
        <div className="min-w-0 flex-1 flex items-start gap-3">
          {visibleFields.has('icon') && (
            <div className="w-8 h-8 rounded-[9px] shrink-0 mt-0.5 border border-[var(--line)] bg-[var(--surface-2)] flex items-center justify-center overflow-hidden">
              {iconUrl ? (
                <img src={iconUrl} alt="" className="w-5 h-5 object-contain" />
              ) : (
                <span className="text-[11px] font-semibold text-[var(--brand-text)]">
                  {(procName || '?').slice(0, 2).toUpperCase()}
                </span>
              )}
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold px-2 py-0.5 rounded bg-[var(--surface-2)] text-[var(--ink)]">
                {c.process || '未知进程'}
              </span>
              <span className="text-sm font-medium text-[var(--ink)] truncate max-w-[360px]" title={`${hostLabel}:${c.destinationPort}`}>
                {hostLabel}:{c.destinationPort}
              </span>
              {visibleFields.has('protocol') && (
                <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] uppercase font-medium">
                  {c.network}{c.connType ? ` · ${c.connType}` : ''}
                </span>
              )}
              {item.isBlocked && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--red-bg)] text-[var(--red-ink)] font-medium">
                  已拦截
                </span>
              )}
              {matchedRule && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded font-medium num ${
                    matchedRule.enabled
                      ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                      : 'bg-[var(--surface-2)] text-[var(--muted)]'
                  }`}
                >
                  {matchedRule.enabled ? '已配规则：' : '规则已停用：'}
                  {formatRouteTargetSummary(matchedRule.target, chains)}
                  {matchedRule.verifiedHits > 0 ? ` · 命中 ${matchedRule.verifiedHits}` : ''}
                </span>
              )}
              {item.closedAt && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--muted)]">
                  已结束
                </span>
              )}
            </div>

            <div className="text-[11px] text-[var(--muted)] mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
              {visibleFields.has('rule') && (
                <span>
                  规则: {c.rule}
                  {c.rulePayload ? ` (${c.rulePayload})` : ''}
                </span>
              )}
              {visibleFields.has('chain') && (
                <span className="text-[var(--ink-2)]">
                  链路: {c.chains.join(' → ') || 'DIRECT'}
                </span>
              )}
              {visibleFields.has('source') && (c.sourceIp || c.inboundIp) && (
                <span className="font-mono">
                  来源: {c.sourceIp || c.inboundIp}
                  {c.sourcePort ? `:${c.sourcePort}` : ''}
                </span>
              )}
              {visibleFields.has('destination') && (c.destinationIp || c.destinationPort) && (
                <span className="font-mono">
                  接收: {c.destinationIp || '-'}:{c.destinationPort}
                </span>
              )}
              {visibleFields.has('interface') && (c.interfaceName || c.inboundName) && (
                <span>
                  网卡/入站: {c.interfaceName || c.inboundName}
                </span>
              )}
              {visibleFields.has('dns') && c.dnsMode && (
                <span>DNS: {c.dnsMode}</span>
              )}
              {visibleFields.has('sni') && sniLabel && (
                <span className="font-mono truncate max-w-[200px]">SNI: {sniLabel}</span>
              )}
              {visibleFields.has('traffic') && (
                <>
                  <span className="flex items-center gap-0.5 num text-[var(--ink-2)]">
                    <ArrowUpRight className="w-3 h-3" /> {formatBytes(c.upload)}
                  </span>
                  <span className="flex items-center gap-0.5 num text-[var(--ink-2)]">
                    <ArrowDownLeft className="w-3 h-3" /> {formatBytes(c.download)}
                  </span>
                </>
              )}
              {visibleFields.has('speed') && !item.closedAt && (
                <span className="num text-[var(--brand-text)]">
                  ↑ {formatSpeed(item.upBps)} · ↓ {formatSpeed(item.downBps)}
                </span>
              )}
              {visibleFields.has('duration') && (
                <span className="num">时长 {formatUptime(item.durationSecs)}</span>
              )}
            </div>

            {visibleFields.has('process') && c.processPath && (
              <div className="text-[11px] text-[var(--muted)]/85 font-mono truncate mt-0.5">
                {c.processPath}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setDetailConn(item)}
            className="sx-btn-sm text-xs"
            title="查看连接全字段详情与一键域名加规则"
          >
            <Info className="w-3 h-3" /> 详情
          </button>
          {canPin && procName && (
            <button
              type="button"
              onClick={() => void applyAppRouteForConnection(c, pinTarget, autoKickOnRoute, '已锁定')}
              title={`将该应用固定到 ${formatRouteTargetSummary(pinTarget, chains)}`}
              className="sx-btn-sm text-xs hover:text-[var(--brand-text)] hover:border-[var(--brand)]"
            >
              <Lock className="w-3 h-3" /> 锁定当前节点
            </button>
          )}
          <button
            type="button"
            disabled={!procName}
            onClick={() => void applyAppRouteForConnection(c, { kind: 'direct' }, autoKickOnRoute, '已设为直连')}
            className="sx-btn-sm text-xs hover:text-[var(--green-ink)] hover:border-[var(--green-ink)]"
          >
            <Shield className="w-3 h-3" /> 直连此应用
          </button>
          <button
            type="button"
            disabled={!procName}
            onClick={() => openCascadeModal(c)}
            className="sx-btn-sm text-xs border-[var(--brand)]/40 bg-[var(--brand-soft)] text-[var(--brand-text)] hover:border-[var(--brand)]"
          >
            <Link2 className="w-3 h-3" /> 级联指定
          </button>
          {!item.closedAt && (
            <button
              type="button"
              disabled={c.id.startsWith('sys-')}
              title={c.id.startsWith('sys-') ? '系统网卡级只读观测，不会中断外部软件连接' : '断开此连接'}
              onClick={() => void handleClose(c.id)}
              className="sx-btn-sm text-xs text-[var(--red-ink)] hover:bg-[var(--red-bg)]"
            >
              断开
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-[calc(100vh-var(--topbar-h)-2.5rem)] min-h-[360px] gap-3">
      <div className="sx-card p-3.5 space-y-3 relative shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 flex-1 min-w-[220px]">
            <input
              type="text"
              data-page-search="true"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="过滤域名 / IP / 来源 / 网卡 / 进程 / 规则..."
              className="sx-input max-w-md text-sm"
            />
            {query && (
              <button
                type="button"
                aria-label="清空连接过滤"
                onClick={() => setQuery('')}
                className="sx-btn-sm px-2 text-[var(--muted)] hover:text-[var(--ink)]"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Monitor Source Toggle */}
            <SegmentedTabs<'auto' | 'system' | 'core'>
              size="xs"
              role="group"
              ariaLabel="连接监控来源"
              value={monitorMode}
              onChange={(m) => {
                setMonitorMode(m)
                setExitFilter('all')
              }}
              options={[
                { value: 'auto', label: '智能全机监控' },
                { value: 'system', label: '全机网卡套接字' },
                { value: 'core', label: '托管内核' }
              ]}
            />

            {/* Active vs Closed Segmented Toggle */}
            <SegmentedTabs<'active' | 'closed'>
              size="xs"
              role="group"
              ariaLabel="连接状态筛选"
              value={connTab}
              onChange={setConnTab}
              options={[
                { value: 'active', label: `活动 (${enrichedActive.length})` },
                { value: 'closed', label: `已关闭 (${closedList.length})` }
              ]}
            />

            {/* Flat vs Grouped Toggle */}
            <SegmentedTabs<'flat' | 'grouped'>
              size="xs"
              role="group"
              ariaLabel="连接分组方式"
              value={groupMode}
              onChange={setGroupMode}
              options={[
                { value: 'flat', label: '平铺', icon: ListFilter },
                { value: 'grouped', label: '按进程分组', icon: Layers }
              ]}
            />

            {/* Card vs Table Layout Toggle */}
            <SegmentedTabs<'card' | 'table'>
              size="xs"
              role="group"
              ariaLabel="连接展示排版"
              value={layout}
              onChange={(next) => void patchAdvanced({ connectionLayout: next })}
              options={[
                { value: 'card', label: '卡片', icon: LayoutGrid, ariaLabel: '卡片视图' },
                { value: 'table', label: '表格', icon: Table2, ariaLabel: '表格视图' }
              ]}
            />

            <button
              type="button"
              onClick={() => setShowCustomPopover((v) => !v)}
              className={`px-2.5 py-1.5 text-xs rounded-[9px] border flex items-center gap-1 sx-pressable ${
                showCustomPopover
                  ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium'
                  : 'border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--line-strong)]'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" /> 自定义显示
            </button>

            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-[9px] border border-[var(--line)] bg-[var(--surface-2)] text-xs text-[var(--ink-2)]">
              <ToggleSwitch
                checked={autoKickOnRoute}
                onChange={setAutoKickOnRoute}
                ariaLabel="一键分流自动踢断旧连接"
              />
              <span>自动踢断</span>
            </div>

            <button
              type="button"
              data-testid="connections-export-csv-btn"
              disabled={filtered.length === 0}
              onClick={() => {
                const csv = formatConnectionsCsv(
                  filtered.map((item) => ({
                    host: item.raw.host || item.raw.sniffHost || item.raw.destinationIp,
                    process: getConnProcessName(item.raw),
                    ip: item.raw.destinationIp,
                    port: item.raw.destinationPort,
                    network: item.raw.network,
                    rule: item.raw.rule,
                    chain: item.raw.chains.join(' -> '),
                    uploadBytes: item.raw.upload,
                    downloadBytes: item.raw.download,
                    durationSecs: Math.round(item.durationSecs)
                  }))
                )
                const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
                const url = URL.createObjectURL(blob)
                const a = document.createElement('a')
                try {
                  a.href = url
                  a.download = `prismline-connections-${Date.now()}.csv`
                  document.body.appendChild(a)
                  a.click()
                } finally {
                  if (a.parentNode) a.parentNode.removeChild(a)
                  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
                }
                notify('ok', `已导出 ${filtered.length} 条连接记录（已防 CSV 公式注入）`)
              }}
              className="px-3 py-1.5 text-xs rounded-[9px] border border-[var(--line)] hover:border-[var(--line-strong)] flex items-center gap-1 disabled:opacity-40 sx-pressable"
            >
              <Download className="w-3.5 h-3.5" /> 导出 CSV
            </button>
            <button
              type="button"
              data-testid="connections-pause-btn"
              aria-pressed={paused}
              onClick={() => setPaused((p) => !p)}
              className={`px-3 py-1.5 text-xs rounded-[9px] border flex items-center gap-1 sx-pressable ${
                paused
                  ? 'border-[var(--brand-line)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : 'border-[var(--line)] hover:border-[var(--line-strong)]'
              }`}
            >
              {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              暂停采样
            </button>
            {paused && (
              <span
                data-testid="connections-paused-badge"
                className="text-[11px] px-2 py-0.5 rounded bg-[var(--amber-bg)] text-[var(--amber-ink)] font-medium"
              >
                已暂停采样
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                if (monitorMode !== 'system') void refreshConnections()
                if (usingSystemMonitor) void fetchSystemSnapshot()
              }}
              className="px-3 py-1.5 text-xs rounded-[9px] border border-[var(--line)] hover:border-[var(--line-strong)] flex items-center gap-1 sx-pressable"
            >
              <RefreshCw className="w-3.5 h-3.5" /> 刷新
            </button>
            <button
              type="button"
              onClick={() => void handleCloseAll()}
              disabled={closableConnections.length === 0}
              className="px-3 py-1.5 text-xs rounded-[9px] bg-[var(--red-bg)] text-[var(--red-ink)] border border-[var(--red-ink)]/20 flex items-center gap-1 disabled:opacity-40 sx-pressable"
            >
              <Unplug className="w-3.5 h-3.5" /> 全部断开
            </button>
          </div>
        </div>

        {(usingSystemMonitor || exitFilterOptions.length > 1) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {usingSystemMonitor && (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium">
                网卡直连监控
                {sysSnap?.externalProxyPort
                  ? ` · 检测到外部代理 :${sysSnap.externalProxyPort} (${sysSnap.externalProxyProcess || '外部代理'})`
                  : ''}
                {sysSnap?.adapters && sysSnap.adapters.length > 0
                  ? ` · ${sysSnap.adapters.join(' / ')}`
                  : ''}
              </span>
            )}
            <button
              type="button"
              onClick={() => setExitFilter('all')}
              className={`px-2 py-0.5 rounded-full border cursor-pointer ${
                exitFilter === 'all'
                  ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-[var(--brand)]'
                  : 'bg-[var(--surface-2)] text-[var(--ink-2)] border-[var(--line)]'
              }`}
            >
              全部出口 ({sourceList.length})
            </button>
            {exitFilterOptions.slice(0, 8).map(([label, count]) => (
              <button
                key={label}
                type="button"
                onClick={() => setExitFilter(exitFilter === label ? 'all' : label)}
                className={`px-2 py-0.5 rounded-full border cursor-pointer ${
                  exitFilter === label
                    ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-[var(--brand)]'
                    : 'bg-[var(--surface-2)] text-[var(--ink-2)] border-[var(--line)]'
                }`}
              >
                {label} ({count})
              </button>
            ))}
          </div>
        )}

        {/* Antlane Telemetry Metrics Strip */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--line)] text-xs num">
          {visibleMetrics.has('relay') && (
            <span className="px-2 py-0.5 rounded-[7px] border border-[var(--line)] bg-[var(--surface-2)] font-mono text-[var(--ink-2)]">
              Relay :{telemetrySummary.relayPort}
            </span>
          )}
          {visibleMetrics.has('nat') && (
            <button
              type="button"
              aria-pressed={statusFilter === 'udp'}
              onClick={() => setStatusFilter((cur) => (cur === 'udp' ? 'all' : 'udp'))}
              className={`px-2 py-0.5 rounded-[7px] border font-mono cursor-pointer ${
                statusFilter === 'udp'
                  ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand-text)] font-semibold'
                  : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)]'
              }`}
              title="点击仅看 UDP 连接"
            >
              NAT={telemetrySummary.natCount}
            </button>
          )}
          {visibleMetrics.has('jobs') && (
            <span className="px-2 py-0.5 rounded-[7px] border border-[var(--line)] bg-[var(--surface-2)] font-mono text-[var(--ink-2)]">
              Jobs={telemetrySummary.jobsCount}
            </span>
          )}
          {visibleMetrics.has('proxied') && (
            <button
              type="button"
              aria-pressed={statusFilter === 'proxied'}
              onClick={() => setStatusFilter((cur) => (cur === 'proxied' ? 'all' : 'proxied'))}
              className={`px-2 py-0.5 rounded-[7px] bg-[var(--brand-soft)] text-[var(--brand-text)] font-mono font-medium border cursor-pointer ${
                statusFilter === 'proxied' ? 'border-[var(--brand)] ring-1 ring-[var(--brand)]/40' : 'border-transparent'
              }`}
              title="点击仅看代理连接"
            >
              Proxied={telemetrySummary.proxiedCount}
            </button>
          )}
          {visibleMetrics.has('blocked') && (
            <button
              type="button"
              aria-pressed={statusFilter === 'blocked'}
              onClick={() => setStatusFilter((cur) => (cur === 'blocked' ? 'all' : 'blocked'))}
              className={`px-2 py-0.5 rounded-[7px] bg-[var(--red-bg)] text-[var(--red-ink)] font-mono font-medium border cursor-pointer ${
                statusFilter === 'blocked' ? 'border-[var(--red)] ring-1 ring-[var(--red)]/40' : 'border-transparent'
              }`}
              title="点击仅看已拦截连接"
            >
              Blocked={telemetrySummary.blockedCount}
            </button>
          )}
          {visibleMetrics.has('active') && (
            <>
              <button
                type="button"
                aria-pressed={statusFilter === 'direct'}
                onClick={() => setStatusFilter((cur) => (cur === 'direct' ? 'all' : 'direct'))}
                className={
                  statusFilter === 'direct'
                    ? 'px-2 py-0.5 rounded-[7px] border border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand-text)] font-mono font-medium cursor-pointer'
                    : 'px-2 py-0.5 rounded-[7px] border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] font-mono cursor-pointer'
                }
                title="点击仅看直连连接"
              >
                Direct={telemetrySummary.directCount}
              </button>
              <span className="px-2 py-0.5 rounded-[7px] bg-[var(--surface-2)] text-[var(--muted)]">
                直连 {telemetrySummary.directCount} · 代理 {telemetrySummary.proxiedCount}
              </span>
            </>
          )}
          <div className="inline-flex items-center">
            <SegmentedTabs<ConnSortKey>
              size="xs"
              role="group"
              ariaLabel="连接排序"
              value={sortKey}
              onChange={(v) => {
                setSortKey(v)
                setSortAsc(false)
              }}
              options={[
                { value: 'newest', label: '最新' },
                { value: 'speed', label: '速率' },
                { value: 'traffic', label: '流量' },
                { value: 'duration', label: '时长' }
              ]}
            />
          </div>
          {visibleMetrics.has('speed') && (
            <span className="px-2 py-0.5 rounded-[7px] bg-[var(--green-bg)] text-[var(--green-ink)] font-medium">
              {telemetrySummary.usingNicAggregate ? '物理网卡 ' : ''}↑ {formatSpeed(telemetrySummary.totalUpBps)} · ↓ {formatSpeed(telemetrySummary.totalDownBps)}
            </span>
          )}
          {visibleMetrics.has('total') && (
            <span className="px-2 py-0.5 rounded-[7px] bg-[var(--surface-2)] text-[var(--ink-2)] ml-auto">
              {telemetrySummary.usingNicAggregate ? '物理网卡累计 ' : '累计 '}↑ {formatBytes(telemetrySummary.totalUpload)} · ↓ {formatBytes(telemetrySummary.totalDownload)}
            </span>
          )}
        </div>

        {/* Custom Display Popover (Zero Native Form Controls) */}
        {showCustomPopover && (
          <div className="sx-card-subtle p-4 space-y-3 border border-[var(--brand)]/40">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-[var(--ink)] flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-[var(--brand)]" /> 自定义实时连接顶栏与卡片字段
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void resetDisplayPrefs()}
                  className="sx-btn sx-btn-sm text-[11px]"
                >
                  恢复默认
                </button>
                <button
                  type="button"
                  onClick={() => setShowCustomPopover(false)}
                  className="sx-btn sx-btn-sm sx-btn-primary text-[11px]"
                >
                  完成
                </button>
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--muted)] mb-1.5">顶栏遥测指标（点击显隐）</div>
              <div className="flex flex-wrap gap-1.5">
                {HEADER_METRIC_DEFS.map((m) => {
                  const active = visibleMetrics.has(m.id)
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => void toggleMetric(m.id)}
                      className={`px-2.5 py-1 text-[11px] rounded-full border transition-colors ${
                        active
                          ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-[var(--brand)] font-medium'
                          : 'bg-[var(--surface)] text-[var(--ink-2)] border-[var(--line)]'
                      }`}
                    >
                      {m.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-[var(--muted)] mb-1.5">连接卡片 / 列表展示字段（13 维自由组合）</div>
              <div className="flex flex-wrap gap-1.5">
                {FIELD_DEFS.map((f) => {
                  const active = visibleFields.has(f.id)
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => void toggleField(f.id)}
                      className={`px-2.5 py-1 text-[11px] rounded-full border transition-colors ${
                        active
                          ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] border-[var(--brand)] font-medium'
                          : 'bg-[var(--surface)] text-[var(--muted)] border-[var(--line)]'
                      }`}
                    >
                      {f.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Main Connections Viewport (Zero Virtuoso - Native Scroll + contentVisibility) */}
      <div className="sx-card overflow-hidden flex-1 min-h-0 flex flex-col">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-[var(--muted)]">
            {connTab === 'closed' ? '暂无已关闭的历史连接记录' : '当前无匹配的实时连接（启动内核或放开过滤条件后自动刷新）'}
          </div>
        ) : groupMode === 'grouped' ? (
          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--line)]">
            {groupedByProcess.map((grp) => {
              const isCollapsed = collapsedGroups.has(grp.key)
              return (
                <div key={grp.key}>
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedGroups((prev) => {
                        const next = new Set(prev)
                        if (next.has(grp.key)) next.delete(grp.key)
                        else next.add(grp.key)
                        return next
                      })
                    }
                    className="w-full px-4 py-2.5 bg-[var(--surface-2)]/70 hover:bg-[var(--surface-2)] flex flex-wrap items-center justify-between gap-2 text-left"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {isCollapsed ? (
                        <ChevronRight className="w-4 h-4 text-[var(--muted)]" />
                      ) : (
                        <ChevronDown className="w-4 h-4 text-[var(--muted)]" />
                      )}
                      <span className="text-sm font-semibold text-[var(--ink)]">{grp.procName}</span>
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--brand-soft)] text-[var(--brand-text)] num font-medium">
                        {grp.items.length} 条
                      </span>
                      {grp.procPath && (
                        <span className="text-[11px] text-[var(--muted)] font-mono truncate max-w-[320px]">
                          {grp.procPath}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-xs num text-[var(--ink-2)]">
                      <span>↑ {formatSpeed(grp.upBps)} · ↓ {formatSpeed(grp.downBps)}</span>
                      <span className="text-[var(--muted)]">
                        累计 ↑{formatBytes(grp.upload)} ↓{formatBytes(grp.download)}
                      </span>
                    </div>
                  </button>
                  {!isCollapsed && (
                    <div className="divide-y divide-[var(--line)]">
                      {grp.items.map(renderConnectionCard)}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : layout === 'table' ? (
          <div className="flex-1 min-h-0 overflow-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-[var(--surface-2-solid)] border-b border-[var(--line)] text-[var(--muted)] z-10">
                <tr>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">进程</th>
                  {visibleFields.has('sni') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">域名 / 目标</th>}
                  {visibleFields.has('source') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">来源</th>}
                  {visibleFields.has('destination') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">接收地址</th>}
                  {visibleFields.has('interface') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">网卡</th>}
                  {visibleFields.has('protocol') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">协议</th>}
                  {visibleFields.has('chain') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">代理链路</th>}
                  {visibleFields.has('rule') && <th className="py-2.5 px-3 font-medium whitespace-nowrap">规则</th>}
                  {visibleFields.has('speed') && (
                    <th
                      className="py-2.5 px-3 font-medium whitespace-nowrap"
                      aria-sort={sortKey === 'speed' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort('speed')}
                        className="bg-transparent border-0 p-0 text-inherit cursor-pointer hover:text-[var(--ink)]"
                      >
                        速率 {sortKey === 'speed' ? (sortAsc ? '↑' : '↓') : ''}
                      </button>
                    </th>
                  )}
                  {visibleFields.has('traffic') && (
                    <th
                      className="py-2.5 px-3 font-medium whitespace-nowrap"
                      aria-sort={sortKey === 'traffic' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort('traffic')}
                        className="bg-transparent border-0 p-0 text-inherit cursor-pointer hover:text-[var(--ink)]"
                      >
                        用量 {sortKey === 'traffic' ? (sortAsc ? '↑' : '↓') : ''}
                      </button>
                    </th>
                  )}
                  {visibleFields.has('duration') && (
                    <th
                      className="py-2.5 px-3 font-medium whitespace-nowrap"
                      aria-sort={sortKey === 'duration' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort('duration')}
                        className="bg-transparent border-0 p-0 text-inherit cursor-pointer hover:text-[var(--ink)]"
                      >
                        时长 {sortKey === 'duration' ? (sortAsc ? '↑' : '↓') : ''}
                      </button>
                    </th>
                  )}
                  <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {filtered.map((item) => {
                  const c = item.raw
                  const procName = getConnProcessName(c)
                  const rowIcon = lookupProcessIcon(c, processIcons, appRules)
                  const isSysRow = c.id.startsWith('sys-')
                  const pinTarget: RouteTarget = isSysRow
                    ? { kind: 'direct' }
                    : resolveRouteTargetFromChains(c.chains, proxies, chains)
                  const canPin = !isSysRow && (pinTarget.kind === 'proxyNode' || pinTarget.kind === 'chainedProxy')
                  return (
                    <tr
                      key={`${c.id}-${item.closedAt ?? 'live'}`}
                      onDoubleClick={() => setDetailConn(item)}
                      className="hover:bg-[var(--surface-2)]/60"
                    >
                      <td className="py-2 px-3 font-medium text-[var(--ink)] whitespace-nowrap">
                        <span className="inline-flex items-center gap-2 max-w-[180px]">
                          {visibleFields.has('icon') &&
                            (rowIcon ? (
                              <img src={rowIcon} alt="" className="w-4 h-4 rounded object-contain shrink-0" />
                            ) : (
                              <span className="w-4 h-4 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] text-[9px] font-semibold inline-flex items-center justify-center shrink-0">
                                {(procName || '?').slice(0, 1).toUpperCase()}
                              </span>
                            ))}
                          <span className="truncate" title={c.processPath || c.process || '未知'}>
                            {c.process || '未知'}
                          </span>
                        </span>
                      </td>
                      {visibleFields.has('sni') && (
                        <td
                          className="py-2 px-3 font-mono max-w-[200px] truncate whitespace-nowrap"
                          title={`${c.host || c.sniffHost || c.destinationIp}:${c.destinationPort}`}
                        >
                          {c.host || c.sniffHost || c.destinationIp}:{c.destinationPort}
                        </td>
                      )}
                      {visibleFields.has('source') && (
                        <td className="py-2 px-3 font-mono text-[var(--muted)] whitespace-nowrap">
                          {c.sourceIp || c.inboundIp || '-'}:{c.sourcePort || c.inboundPort || '-'}
                        </td>
                      )}
                      {visibleFields.has('destination') && (
                        <td
                          className="py-2 px-3 font-mono text-[var(--muted)] max-w-[180px] truncate whitespace-nowrap"
                          title={`${c.destinationIp || '-'}:${c.destinationPort}`}
                        >
                          {c.destinationIp || '-'}:{c.destinationPort}
                        </td>
                      )}
                      {visibleFields.has('interface') && (
                        <td
                          className="py-2 px-3 text-[var(--muted)] max-w-[140px] truncate whitespace-nowrap"
                          title={c.interfaceName || c.inboundName || '-'}
                        >
                          {c.interfaceName || c.inboundName || '-'}
                        </td>
                      )}
                      {visibleFields.has('protocol') && (
                        <td className="py-2 px-3 uppercase text-[var(--brand-text)] whitespace-nowrap">
                          {c.network}
                        </td>
                      )}
                      {visibleFields.has('chain') && (
                        <td
                          className="py-2 px-3 max-w-[200px] truncate whitespace-nowrap"
                          title={c.chains.join(' → ') || 'DIRECT'}
                        >
                          {c.chains.join(' → ') || 'DIRECT'}
                        </td>
                      )}
                      {visibleFields.has('rule') && (
                        <td className="py-2 px-3 text-[var(--muted)] whitespace-nowrap">{c.rule}</td>
                      )}
                      {visibleFields.has('speed') && (
                        <td className="py-2 px-3 num text-[var(--brand-text)] whitespace-nowrap">
                          ↑{formatSpeed(item.upBps)} ↓{formatSpeed(item.downBps)}
                        </td>
                      )}
                      {visibleFields.has('traffic') && (
                        <td className="py-2 px-3 num whitespace-nowrap">
                          ↑{formatBytes(c.upload)} ↓{formatBytes(c.download)}
                        </td>
                      )}
                      {visibleFields.has('duration') && (
                        <td className="py-2 px-3 num text-[var(--muted)] whitespace-nowrap">
                          {formatUptime(item.durationSecs)}
                        </td>
                      )}
                      <td className="py-2 px-3 text-right whitespace-nowrap space-x-1">
                        <button
                          type="button"
                          onClick={() => setDetailConn(item)}
                          className="px-2 py-0.5 rounded border border-[var(--line)] hover:border-[var(--brand)]"
                        >
                          详情
                        </button>
                        {canPin && procName && (
                          <button
                            type="button"
                            onClick={() => void applyAppRouteForConnection(c, pinTarget, autoKickOnRoute, '已锁定')}
                            className="px-2 py-0.5 rounded border border-[var(--line)]"
                          >
                            锁定当前节点
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={!procName}
                          onClick={() => openCascadeModal(c)}
                          className="px-2 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] disabled:opacity-40"
                        >
                          级联指定
                        </button>
                        {!item.closedAt && (
                          <button
                            type="button"
                            disabled={c.id.startsWith('sys-')}
                            title={c.id.startsWith('sys-') ? '系统网卡级只读观测，不会中断外部软件连接' : '断开此连接'}
                            onClick={() => void handleClose(c.id)}
                            className="px-2 py-0.5 rounded text-[var(--red-ink)] hover:bg-[var(--red-bg)] disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            断开
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--line)]">
            {filtered.map(renderConnectionCard)}
          </div>
        )}
      </div>

      {/* Connection Full Metadata Detail Modal + 1-Click Domain Rule */}
      <Modal
        open={Boolean(liveDetailConn)}
        onClose={() => setDetailConn(null)}
        title="连接全字段详情与规则快速覆写"
        widthClass="max-w-2xl"
        footer={
          <button
            type="button"
            onClick={() => setDetailConn(null)}
            className="px-4 py-1.5 text-sm rounded-[9px] bg-[var(--brand)] text-[var(--brand-ink)]"
          >
            关闭
          </button>
        }
      >
        {liveDetailConn && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
              {[
                ['连接 ID', liveDetailConn.raw.id],
                ['进程名称', `${liveDetailConn.raw.process || '未知'}${liveDetailConn.raw.uid != null ? ` (UID ${liveDetailConn.raw.uid})` : ''}`],
                ['进程路径', liveDetailConn.raw.processPath || '-'],
                ['目标域名 / Host', liveDetailConn.raw.host || '-'],
                ['嗅探 SNI', liveDetailConn.raw.sniffHost || '-'],
                ['来源地址', `${liveDetailConn.raw.sourceIp || '-'}:${liveDetailConn.raw.sourcePort || '-'}`],
                ['接收地址', `${liveDetailConn.raw.destinationIp || '-'}:${liveDetailConn.raw.destinationPort || '-'}`],
                ['入站监听', `${liveDetailConn.raw.inboundName || '-'} (${liveDetailConn.raw.inboundIp || '-'}:${liveDetailConn.raw.inboundPort || '-'})`],
                ['出站网卡', liveDetailConn.raw.interfaceName || '-'],
                ['协议 / 入站类型', `${liveDetailConn.raw.network} / ${liveDetailConn.raw.connType || '-'}`],
                ['DNS 模式', liveDetailConn.raw.dnsMode || 'normal'],
                ['特殊出站', liveDetailConn.raw.specialProxy || '-'],
                ['命中规则', `${liveDetailConn.raw.rule}${liveDetailConn.raw.rulePayload ? ` (${liveDetailConn.raw.rulePayload})` : ''}`],
                ['完整代理链', liveDetailConn.raw.chains.join(' → ') || 'DIRECT'],
                ['流量使用', `↑ ${formatBytes(liveDetailConn.raw.upload)} · ↓ ${formatBytes(liveDetailConn.raw.download)}`],
                ['持续时间', `${formatUptime(liveDetailConn.durationSecs)} (${liveDetailConn.raw.start || '-'})`]
              ].map(([k, v]) => {
                const copyable =
                  (k === '目标域名 / Host' || k === '接收地址' || k === '进程路径') &&
                  v &&
                  v !== '-' &&
                  v !== '-:-'
                const copyValue =
                  k === '接收地址' ? liveDetailConn.raw.destinationIp || '' : v
                const copyLabel = k === '接收地址' ? '接收 IP' : k
                return (
                  <div key={k} className="sx-card-subtle p-2.5 flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] text-[var(--muted)]">{k}</div>
                      <div className="font-mono text-[var(--ink)] break-all mt-0.5">{v}</div>
                    </div>
                    {copyable && copyValue && (
                      <button
                        type="button"
                        aria-label={`复制${copyLabel}`}
                        title={`复制${copyLabel}`}
                        onClick={() => {
                          void copyTextWithFallback(copyValue).then((ok) => {
                            notify(ok ? 'ok' : 'err', ok ? `已复制${copyLabel}` : '复制失败，请手动选中复制')
                          })
                        }}
                        className="sx-btn w-7 h-7 min-h-0 p-0 inline-flex items-center justify-center shrink-0 text-[var(--muted)] hover:text-[var(--ink)]"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {getConnProcessName(liveDetailConn.raw) && (
                <button
                  type="button"
                  onClick={() => {
                    const proc = getConnProcessName(liveDetailConn.raw)
                    setDetailConn(null)
                    navigateWithFilter('apps', proc)
                  }}
                  className="sx-btn text-xs"
                >
                  定位应用分流
                </button>
              )}
              {(liveDetailConn.raw.rulePayload || liveDetailConn.raw.rule) && (
                <button
                  type="button"
                  onClick={() => {
                    const rq = liveDetailConn.raw.rulePayload || liveDetailConn.raw.rule
                    setDetailConn(null)
                    navigateWithFilter('rules', rq)
                  }}
                  className="sx-btn text-xs"
                >
                  定位分流规则
                </button>
              )}
            </div>

            {!liveDetailConn.raw.id.startsWith('sys-') &&
              (() => {
                const domain = (liveDetailConn.raw.host || liveDetailConn.raw.sniffHost || '').trim()
                const hasDomain = isValidQuickRuleDomain(domain)
                const ipInfo = formatIpCidr(liveDetailConn.raw.destinationIp || '')
                if (!hasDomain && !ipInfo) return null
                const ruleOpts: Array<{ value: 'DOMAIN-SUFFIX' | 'DOMAIN' | 'IP'; label: string }> = []
                if (hasDomain) {
                  ruleOpts.push({ value: 'DOMAIN-SUFFIX', label: '域名后缀' })
                  ruleOpts.push({ value: 'DOMAIN', label: '完整域名' })
                }
                if (ipInfo) {
                  ruleOpts.push({ value: 'IP', label: ipInfo.type })
                }
                const effectiveMode = ruleOpts.some((o) => o.value === quickRuleMode)
                  ? quickRuleMode
                  : ruleOpts[0].value
                const previewText =
                  effectiveMode === 'IP' && ipInfo
                    ? `${ipInfo.type},${ipInfo.payload},no-resolve`
                    : `${effectiveMode},${domain}`
                return (
                  <div className="sx-card-subtle p-3 space-y-2.5 border border-[var(--brand)]/35">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-semibold text-[var(--ink)] flex items-center gap-1.5">
                        <Globe className="w-3.5 h-3.5 text-[var(--brand)]" /> 一键添加持久化分流规则
                      </div>
                      <SegmentedTabs<'DOMAIN-SUFFIX' | 'DOMAIN' | 'IP'>
                        size="xs"
                        role="group"
                        ariaLabel="快速规则类型"
                        value={effectiveMode}
                        onChange={setQuickRuleMode}
                        options={ruleOpts}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface)] border border-[var(--line)] break-all max-w-full">
                        {previewText}
                      </span>
                      <div className="w-48">
                        <OutboundTargetPicker
                          value={quickRuleTarget}
                          proxies={proxies}
                          chains={chains}
                          ariaLabel="快速规则出口"
                          onChange={setQuickRuleTarget}
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleAddQuickDomainRule()}
                        className="ml-auto px-3 py-1.5 text-xs rounded-[8px] bg-[var(--brand)] text-[var(--brand-ink)] inline-flex items-center gap-1 cursor-pointer border-0"
                      >
                        <Plus className="w-3 h-3" /> 添加并热重载
                      </button>
                    </div>
                  </div>
                )
              })()}
          </div>
        )}
      </Modal>

      {/* Cascade Route Modal (Preserving Exact Vitest Test IDs and Copy) */}
      <Modal
        open={Boolean(cascadeConn)}
        onClose={() => setCascadeConn(null)}
        title="级联指定应用出口"
        widthClass="max-w-xl"
        footer={
          <>
            <button
              type="button"
              onClick={() => setCascadeConn(null)}
              className="sx-btn"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                if (!cascadeConn) return
                const targetConn = cascadeConn
                setCascadeConn(null)
                void applyAppRouteForConnection(targetConn, cascadeTarget, cascadeKickOld, '已级联指定')
              }}
              className="sx-btn sx-btn-primary"
            >
              <Route className="w-3.5 h-3.5" />{' '}
              {cascadeKickOld ? '保存规则并踢断旧连接' : '仅保存分流规则'}
            </button>
          </>
        }
      >
        {cascadeConn && (
          <div className="space-y-4">
            <div className="sx-card-subtle p-3 text-xs space-y-1">
              <div className="font-semibold text-[var(--ink)]">{getConnProcessName(cascadeConn) || '未知进程'}</div>
              <div className="text-[var(--muted)] font-mono break-all">
                {cascadeConn.processPath || `${cascadeConn.host || cascadeConn.destinationIp}:${cascadeConn.destinationPort}`}
              </div>
              <div className="text-[var(--ink-2)]">
                当前链路：{cascadeConn.chains.join(' → ') || 'DIRECT'}
              </div>
            </div>

            <CascadeRoutePicker
              value={cascadeTarget}
              onChange={setCascadeTarget}
              proxies={proxies}
              chains={chains}
            />

            <div className="flex items-center gap-2 text-xs text-[var(--ink)] cursor-pointer select-none">
              <ToggleSwitch
                checked={cascadeKickOld}
                onChange={setCascadeKickOld}
                ariaLabel="保存后立即踢断该进程的已有活跃连接"
              />
              <span>保存后立即踢断该进程的已有活跃连接，使新线路立即生效</span>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
