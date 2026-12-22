import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Check,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Globe,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Square,
  Zap
} from 'lucide-react'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { FlagIcon, FlagText } from '../components/FlagIcon'
import { IpPureInspector } from '../components/IpPureInspector'
import { ModuleCustomizerPopover } from '../components/ModuleCustomizerPopover'
import { OnboardingModal } from '../components/OnboardingModal'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ServiceBrandIcon } from '../components/ServiceBrandIcon'
import { ServiceProbeCustomizerModal } from '../components/ServiceProbeCustomizerModal'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { api } from '../services/api'
import { buildEgressProbeSignature } from '../services/exitMatrixCache'
import {
  getCachedEgressReport,
  getCachedTelemetry,
  invalidateEgressCache,
  resetRuntimeWarmCacheForTests,
  setCachedTelemetry,
  warmEgressProbe,
  type ProbeRoutePref
} from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import {
  formatMemoryMb,
  formatQuotaGigabytes,
  formatSpeed,
  formatUptime
} from '../utils/format'
import { copyTextWithFallback } from '../utils/clipboard'
import { openExternalUrl } from '../utils/openExternalUrl'
import { orderQuickSwitchGroups, pickPrimaryProxyGroup } from '../utils/proxyGroups'
import {
  BUILTIN_SERVICE_PROBES,
  DEFAULT_ADVANCED_CUSTOMIZATION,
  normalizeAdvancedCustomization,
  type AiServiceCheck,
  type EgressAiProbeReport,
  type LiveTelemetrySnapshot,
  type TelemetrySpeedPoint,
  type TrafficBucketWindow
} from '../types/sparklex'

const DASHBOARD_WIDGET_DEFS = [
  { id: 'route_entry', label: '路由与入口' },
  { id: 'core_guard', label: '内核与防护' },
  { id: 'live_status', label: '实时状态与速率图' },
  { id: 'egress_ai', label: '出口与 AI 探测' },
  { id: 'proxy_quick_switch', label: '代理组速览' },
  { id: 'quick_metrics', label: '快捷计数卡片' }
] as const

const DASHBOARD_SUBFIELD_DEFS = [
  { id: 'route_mode', label: '路由 · 代理模式' },
  { id: 'route_group_node', label: '路由 · 策略组与节点直选' },
  { id: 'route_profile', label: '路由 · 当前订阅信息' },
  { id: 'route_mixed_port', label: '路由 · 系统代理与端口' },
  { id: 'guard_engine', label: '防护 · 进程分流持久锁' },
  { id: 'guard_ipv6', label: '防护 · IPv6 阻断' },
  { id: 'guard_dns', label: '防护 · DNS 代理模式' },
  { id: 'egress_ip_geo', label: '出口 · IP 与归属地' },
  { id: 'egress_risk_tags', label: '出口 · 风险与属性标签' },
  { id: 'egress_purity_map', label: '出口 · 纯净度与地图坐标' },
  { id: 'egress_ai_badges', label: '出口 · AI 解锁徽章' }
] as const

export { formatMemoryMb, formatQuotaGigabytes, formatSpeed, formatUptime }

const SPARKLINE_POINTS = 30
const SPARKLINE_MIN_SCALE = 16 * 1024 // 16 KB/s floor so idle ripples remain proportionate
const BUILTIN_PROXY_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'GLOBAL'
])

const DEFAULT_AI_CHECKS: AiServiceCheck[] = [
  { service: 'chatgpt', label: 'ChatGPT', status: 'unknown', regionInferred: true },
  { service: 'claude', label: 'Claude', status: 'unknown', regionInferred: true },
  { service: 'gemini', label: 'Gemini', status: 'unknown', regionInferred: false }
]

export function resetEgressProbeCacheForTests(): void {
  resetRuntimeWarmCacheForTests()
}

export function maskIpAddress(ip: string): string {
  if (!ip) return '未检测'
  if (ip.includes(':')) {
    const parts = ip.split(':')
    return `${parts.slice(0, 2).join(':')}:*:*:*`
  }
  const parts = ip.split('.')
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.*.*`
  }
  return '*.*.*.*'
}

export function countryCodeToFlag(code?: string | null): string {
  if (!code || code.length !== 2) return '🌐'
  const upper = code.toUpperCase()
  const c1 = upper.charCodeAt(0)
  const c2 = upper.charCodeAt(1)
  if (c1 < 65 || c1 > 90 || c2 < 65 || c2 > 90) return '🌐'
  return String.fromCodePoint(127397 + c1, 127397 + c2)
}

function clampY(y: number, minY: number, maxY: number): number {
  return Math.max(minY, Math.min(maxY, y))
}

type LiveTimeWindow = '30s' | '5m' | '1h' | 'today'

function buildDashboardTrafficWindows(range: '1h' | 'today'): TrafficBucketWindow[] {
  const now = new Date()
  const curHourEpoch = Math.floor(now.getTime() / 3_600_000)
  if (range === '1h') {
    return [curHourEpoch - 1, curHourEpoch].map((h) => {
      const d = new Date(h * 3_600_000)
      return {
        startHourEpoch: h,
        endHourEpoch: h + 1,
        label: `${String(d.getHours()).padStart(2, '0')}:00`
      }
    })
  }
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
  const startHourEpoch = Math.floor(startOfDay.getTime() / 3_600_000)
  const count = Math.max(1, Math.min(24, curHourEpoch - startHourEpoch + 1))
  return Array.from({ length: count }, (_, idx) => {
    const h = startHourEpoch + idx
    return {
      startHourEpoch: h,
      endHourEpoch: h + 1,
      label: `${String(idx).padStart(2, '0')}:00`
    }
  })
}

export function buildCatmullRomPaths(
  rawValues: number[],
  width: number,
  height: number,
  maxVal: number,
  padTop = 8,
  padBottom = 4,
  pointCap = SPARKLINE_POINTS
): { linePath: string; areaPath: string } {
  const cap = Math.max(2, pointCap)
  const safeVals =
    rawValues.length >= cap
      ? rawValues.slice(-cap)
      : [...Array(cap - rawValues.length).fill(0), ...rawValues]

  const minY = padTop
  const maxY = height - padBottom
  const plotH = Math.max(1, maxY - minY)
  const safeMax = Math.max(SPARKLINE_MIN_SCALE, maxVal)

  const pts = safeVals.map((val, idx) => {
    const x = (idx / Math.max(1, safeVals.length - 1)) * width
    const ratio = Math.max(0, Math.min(1, val / safeMax))
    const y = clampY(maxY - ratio * plotH, minY, maxY)
    return { x, y }
  })

  if (pts.length === 0) return { linePath: '', areaPath: '' }
  if (pts.length === 1) {
    return {
      linePath: `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`,
      areaPath: `M ${pts[0].x.toFixed(2)} ${maxY} L ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)} L ${pts[0].x.toFixed(2)} ${maxY} Z`
    }
  }

  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[Math.min(pts.length - 1, i + 2)]

    const cp1x = p1.x + (p2.x - p0.x) / 6
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6, minY, maxY)
    const cp2x = p2.x - (p3.x - p1.x) / 6
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6, minY, maxY)

    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`
  }

  const last = pts[pts.length - 1]
  const areaPath = `${d} L ${last.x.toFixed(2)} ${maxY.toFixed(2)} L ${pts[0].x.toFixed(2)} ${maxY.toFixed(2)} Z`
  return { linePath: d, areaPath }
}

function RealtimeSparkline({
  points,
  pointCap = SPARKLINE_POINTS
}: {
  points: TelemetrySpeedPoint[]
  pointCap?: number
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const width = 440
  const height = 188

  const { downVals, upVals, maxVal, downCurve, upCurve } = useMemo(() => {
    const d = points.map((p) => p.downBps)
    const u = points.map((p) => p.upBps)
    const m = Math.max(SPARKLINE_MIN_SCALE, ...d, ...u) * 1.15
    return {
      downVals: d,
      upVals: u,
      maxVal: m,
      downCurve: buildCatmullRomPaths(d, width, height, m, 8, 4, pointCap),
      upCurve: buildCatmullRomPaths(u, width, height, m, 8, 4, pointCap)
    }
  }, [points, pointCap])
  void downVals
  void upVals
  void maxVal

  return (
    <div data-testid="overview-live-chart" className="flex-1 min-h-[188px] flex flex-col rounded-xl border bg-[var(--surface-2)]/65 px-2.5 py-2 overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="w-full flex-1 min-h-[172px] block"
        aria-label="实时速率走势图"
      >
        <defs>
          <linearGradient id={`grad-down-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.02" />
          </linearGradient>
          <linearGradient id={`grad-up-${uid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--amber)" stopOpacity="0.24" />
            <stop offset="100%" stopColor="var(--amber)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {[0.25, 0.5, 0.75].map((ratio) => {
          const y = 8 + (height - 12) * ratio
          return (
            <line
              key={ratio}
              x1={0}
              y1={y}
              x2={width}
              y2={y}
              stroke="var(--line)"
              strokeDasharray="3 3"
            />
          )
        })}

        {downCurve.areaPath && <path d={downCurve.areaPath} fill={`url(#grad-down-${uid})`} />}
        {upCurve.areaPath && <path d={upCurve.areaPath} fill={`url(#grad-up-${uid})`} />}
        {downCurve.linePath && (
          <path
            d={downCurve.linePath}
            fill="none"
            stroke="var(--brand)"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        )}
        {upCurve.linePath && (
          <path
            d={upCurve.linePath}
            fill="none"
            stroke="var(--amber)"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        )}
      </svg>
    </div>
  )
}

function aiChipTone(check: AiServiceCheck) {
  if (check.status === 'available') {
    return {
      box: 'bg-[var(--green-bg)] border-[var(--green)]/35 text-[var(--green-ink)]',
      icon: '✓'
    }
  }
  if (check.status === 'restricted') {
    return {
      box: 'bg-[var(--red-bg)] border-[var(--red)]/35 text-[var(--red-ink)]',
      icon: '✗'
    }
  }
  return {
    box: 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--muted)]',
    icon: '?'
  }
}

export function formatAiRegionLabel(check: AiServiceCheck): string {
  if (check.countryCode) return check.countryCode
  if (check.status === 'available') return '可用'
  if (check.status === 'restricted') return '受限'
  if (check.status === 'error') return '异常'
  return '未知'
}

export function DashboardPage() {
  const {
    settings,
    settingsSaving,
    profiles,
    proxies,
    chains,
    appRules,
    userRules,
    coreStatus,
    layoutEditMode,
    setPage,
    navigateToSettingsTab,
    setCoreStatus,
    selectProxyNode,
    patchSettings,
    patchAdvanced,
    refreshCore,
    refreshProxies,
    notify
  } = useAppStore()

  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )
  const widgetOrder = adv.dashboardWidgets
  const widgetSet = useMemo(() => new Set(widgetOrder), [widgetOrder])
  const subfieldSet = useMemo(() => new Set(adv.dashboardSubfields), [adv.dashboardSubfields])

  const dashReorder = usePointerReorder<string>({
    groupId: 'dashboard-widgets',
    items: widgetOrder,
    disabled: false,
    holdMs: layoutEditMode ? 0 : 240,
    slopPx: 6,
    onReorder: (next) => {
      const visibleOnly = next.filter((id) => widgetSet.has(id))
      void patchAdvanced({ dashboardWidgets: visibleOnly }).catch(() => undefined)
    }
  })
  const renderedWidgetOrder = dashReorder.previewOrder ?? widgetOrder

  const showEgressAi = widgetSet.has('egress_ai')

  const routeSignature = useMemo(
    () =>
      buildEgressProbeSignature({
        coreStatus,
        settings,
        profiles,
        proxies,
        chains,
        userRules
      }),
    [coreStatus, settings, profiles, proxies, chains, userRules]
  )
  const [probeCustomizerOpen, setProbeCustomizerOpen] = useState(false)
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const [telemetry, setTelemetry] = useState<LiveTelemetrySnapshot | null>(() =>
    getCachedTelemetry()
  )
  const initialCoreRunning =
    (getCachedTelemetry()?.running ?? coreStatus?.running ?? false)
  const [telemetrySource, setTelemetrySource] = useState<string>(() =>
    initialCoreRunning ? 'proxy' : 'all_physical'
  )
  const [telemetryWindow, setTelemetryWindow] = useState<LiveTimeWindow>('30s')
  const [rangePoints, setRangePoints] = useState<TelemetrySpeedPoint[]>([])
  const [coreBusy, setCoreBusy] = useState(false)
  const [probePref, setProbePref] = useState<ProbeRoutePref>('auto')
  const [selectedQuickGroup, setSelectedQuickGroup] = useState<string>(
    () => adv.dashboardQuickGroup
  )
  useEffect(() => {
    setSelectedQuickGroup(adv.dashboardQuickGroup)
  }, [adv.dashboardQuickGroup])
  const [pingingNode, setPingingNode] = useState<string | null>(null)
  const [maskIp, setMaskIp] = useState(false)
  const [copiedIp, setCopiedIp] = useState(false)
  const [egressReport, setEgressReport] = useState<EgressAiProbeReport | null>(() =>
    getCachedEgressReport('auto', routeSignature)
  )
  const [egressReportPref, setEgressReportPref] = useState<ProbeRoutePref | null>(() =>
    getCachedEgressReport('auto', routeSignature) ? 'auto' : null
  )
  const [egressReportSig, setEgressReportSig] = useState<string | null>(() =>
    getCachedEgressReport('auto', routeSignature) ? routeSignature : null
  )
  const [probingEgress, setProbingEgress] = useState(false)
  const probeReqRef = useRef(0)
  const telemetryReqRef = useRef(0)
  const rangeReqRef = useRef(0)
  const prevTelemetryRunningRef = useRef<boolean | null>(null)
  const prevSourceCoreRunningRef = useRef<boolean>(initialCoreRunning)
  const coreBusyRef = useRef(false)
  const mountedRef = useRef(true)
  const docVisible = useDocumentVisible()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Live telemetry polling governed by advanced.telemetryIntervalMs and document visibility
  useEffect(() => {
    if (!docVisible) return
    let active = true
    let inFlight = false
    const poll = async () => {
      if (coreBusyRef.current || inFlight) return
      inFlight = true
      const reqId = ++telemetryReqRef.current
      try {
        const snap = await api.getLiveTelemetry()
        if (active && !coreBusyRef.current && telemetryReqRef.current === reqId) {
          setCachedTelemetry(snap)
          setTelemetry(snap)
          prevTelemetryRunningRef.current = snap.running
          const storeRunning = useAppStore.getState().coreStatus?.running ?? false
          if (snap.running !== storeRunning) {
            void refreshCore().catch(() => undefined)
          }
        }
      } catch {
        // Silent poll recovery
      } finally {
        inFlight = false
      }
    }
    void poll()
    const interval = Math.max(500, Math.min(10_000, adv.telemetryIntervalMs || 1000))
    const id = window.setInterval(() => {
      void poll()
    }, interval)
    return () => {
      active = false
      telemetryReqRef.current += 1
      window.clearInterval(id)
    }
  }, [adv.telemetryIntervalMs, docVisible, refreshCore])

  const runEgressProbe = useCallback(
    async (pref: ProbeRoutePref, force = false) => {
      const cached = !force ? getCachedEgressReport(pref, routeSignature) : null
      if (cached) {
        probeReqRef.current += 1
        setProbingEgress(false)
        setEgressReport(cached)
        setEgressReportPref(pref)
        setEgressReportSig(routeSignature)
        return
      }
      const reqId = ++probeReqRef.current
      setProbingEgress(true)
      try {
        const report = await warmEgressProbe(pref, routeSignature, force, true)
        if (probeReqRef.current !== reqId || !report) return
        setEgressReport(report)
        setEgressReportPref(pref)
        setEgressReportSig(routeSignature)
      } catch (e) {
        if (probeReqRef.current === reqId) {
          notify('err', `出口与 AI 探测失败：${String(e)}`)
        }
      } finally {
        if (probeReqRef.current === reqId) {
          setProbingEgress(false)
        }
      }
    },
    [notify, routeSignature]
  )

  useEffect(() => {
    if (!showEgressAi || settingsSaving) return
    void runEgressProbe(probePref, false)
    return () => {
      probeReqRef.current += 1
    }
  }, [runEgressProbe, probePref, showEgressAi, settingsSaving])

  const globalGroup = useMemo(() => {
    if (settings?.proxyMode !== 'global') return null
    const g = proxies.nodes['GLOBAL']
    if (!g || g.all.length === 0) return null
    return {
      name: 'GLOBAL',
      groupType: 'Selector',
      now: g.now || g.all[0] || 'DIRECT',
      all: g.all,
      icon: null,
      hidden: false
    }
  }, [settings?.proxyMode, proxies.nodes])

  const selectorGroups = useMemo(() => {
    const base = proxies.groups.filter(
      (g) => !g.hidden && g.name !== 'GLOBAL' && g.groupType.toLowerCase() === 'selector'
    )
    return globalGroup ? [globalGroup, ...base] : base
  }, [proxies.groups, globalGroup])

  const activeProfile = useMemo(
    () => profiles.profiles.find((p) => p.id === profiles.activeId) ?? null,
    [profiles]
  )

  const cancelInFlightEgressProbe = useCallback(() => {
    probeReqRef.current += 1
    if (mountedRef.current) setProbingEgress(false)
  }, [])

  const primarySelector = useMemo(
    () =>
      pickPrimaryProxyGroup(
        proxies.groups,
        proxies.nodes,
        adv.dashboardQuickGroup,
        globalGroup
      ),
    [proxies.groups, proxies.nodes, adv.dashboardQuickGroup, globalGroup]
  )

  const selectableGroups = useMemo(() => {
    const ordered = orderQuickSwitchGroups(
      selectorGroups.filter((g) => g.name !== 'GLOBAL'),
      proxies.nodes
    )
    if (ordered.length > 0) {
      return globalGroup ? [globalGroup, ...ordered] : ordered
    }
    const fallback = orderQuickSwitchGroups(
      proxies.groups.filter((g) => !g.hidden && g.name !== 'GLOBAL'),
      proxies.nodes
    )
    return globalGroup ? [globalGroup, ...fallback] : fallback
  }, [selectorGroups, proxies.groups, proxies.nodes, globalGroup])

  const activeQuickGroupObj = useMemo(
    () =>
      selectableGroups.find((g) => g.name === selectedQuickGroup) ??
      globalGroup ??
      primarySelector,
    [globalGroup, selectableGroups, selectedQuickGroup, primarySelector]
  )

  const displayActiveNode = activeQuickGroupObj?.now || primarySelector?.now || ''

  const handleSelectQuickGroup = useCallback(
    (nextGroup: string) => {
      setSelectedQuickGroup(nextGroup)
      void patchAdvanced({ dashboardQuickGroup: nextGroup }).catch(() => undefined)
    },
    [patchAdvanced]
  )

  const quickGroupOptions = useMemo<CSelectOption[]>(
    () =>
      selectableGroups.map((g) => ({
        value: g.name,
        label: g.name,
        badge: `${g.all.length}`
      })),
    [selectableGroups]
  )

  const buildNodeOptions = useCallback(
    (nodeNames: string[]): CSelectOption[] =>
      nodeNames.map((n) => {
        const d = proxies.nodes[n]
        const badge =
          d?.delay && d.delay > 0 ? `${d.delay}ms` : d?.delay === 0 ? '超时' : d?.proxyType || undefined
        return { value: n, label: n, badge }
      }),
    [proxies.nodes]
  )

  const handleQuickSelectNode = async (
    groupName: string,
    nodeName: string,
    persistQuickGroup = false
  ) => {
    try {
      const ok = await selectProxyNode(groupName, nodeName, { persistQuickGroup })
      if (!mountedRef.current || !ok) return
      if (persistQuickGroup && selectedQuickGroup !== groupName) {
        setSelectedQuickGroup(groupName)
      }
      cancelInFlightEgressProbe()
      notify('ok', `${groupName} 已切换至 ${nodeName}`)
    } catch {
      // selectProxyNode already surfaces error toast and rolls back state
    }
  }

  const handlePingNode = async (nodeName: string) => {
    if (!nodeName) return
    setPingingNode(nodeName)
    try {
      const ms = await api.testProxyDelay(nodeName)
      await refreshProxies().catch(() => undefined)
      notify(ms > 0 ? 'ok' : 'info', ms > 0 ? `${nodeName} 延迟 ${ms} ms` : `${nodeName} 测速超时`)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setPingingNode(null)
    }
  }

  const totalProxyNodes = useMemo(
    () =>
      Object.values(proxies.nodes).filter(
        (node) => node.all.length === 0 && !BUILTIN_PROXY_NAMES.has(node.name.toUpperCase())
      ).length,
    [proxies.nodes]
  )

  const enabledAppRulesCount = appRules.filter((r) => r.enabled).length
  const totalRulesCount =
    (activeProfile?.ruleCount ?? 0) +
    enabledAppRulesCount +
    userRules.filter((r) => r.enabled).length
  const isCoreRunning = coreBusy
    ? (coreStatus?.running ?? telemetry?.running ?? false)
    : (telemetry?.running ?? coreStatus?.running ?? false)

  // Automatically follow core state transitions: proxy when running, all_physical when stopped
  useEffect(() => {
    if (prevSourceCoreRunningRef.current !== isCoreRunning) {
      prevSourceCoreRunningRef.current = isCoreRunning
      setTelemetrySource(isCoreRunning ? 'proxy' : 'all_physical')
    }
  }, [isCoreRunning])

  // Auto-fallback if a manually selected single NIC disappears (unplugged/renamed)
  useEffect(() => {
    if (!telemetrySource.startsWith('nic:')) return
    const nics = telemetry?.nics ?? []
    if (nics.length === 0) return
    const alias = telemetrySource.slice(4)
    if (!nics.some((n) => n.alias === alias)) {
      setTelemetrySource(isCoreRunning ? 'proxy' : 'all_physical')
    }
  }, [telemetry?.nics, telemetrySource, isCoreRunning])

  const telemetrySourceOptions = useMemo<CSelectOption[]>(() => {
    const opts: CSelectOption[] = [
      { value: 'proxy', label: '代理内核流量', badge: isCoreRunning ? '运行' : '停' },
      { value: 'all_physical', label: '全部物理网卡' },
      { value: 'all_nics', label: '全部网卡（含虚拟）' }
    ]
    for (const nic of telemetry?.nics ?? []) {
      opts.push({
        value: `nic:${nic.alias}`,
        label: nic.alias,
        badge: nic.isPhysical ? '物理' : '虚拟'
      })
    }
    return opts
  }, [isCoreRunning, telemetry?.nics])

  const liveSourceData = useMemo(() => {
    const nics = telemetry?.nics ?? []
    if (telemetrySource === 'proxy') {
      return {
        isProxy: true,
        points: telemetry?.history ?? [],
        minutePoints: telemetry?.minuteHistory ?? [],
        upBps: telemetry?.upBps ?? 0,
        downBps: telemetry?.downBps ?? 0,
        connLabel: '已代理连接',
        connCount: telemetry?.proxiedConnections ?? 0
      }
    }
    if (telemetrySource === 'all_nics') {
      const mergeAligned = (pick: (n: (typeof nics)[number]) => TelemetrySpeedPoint[]) => {
        const lists = nics.map(pick)
        const maxLen = lists.reduce((m, l) => Math.max(m, l.length), 0)
        return Array.from({ length: maxLen }, (_, idx) => {
          let up = 0
          let down = 0
          let ts = 0
          for (const l of lists) {
            const offset = l.length - maxLen + idx
            if (offset >= 0 && l[offset]) {
              up += l[offset].upBps
              down += l[offset].downBps
              ts = Math.max(ts, l[offset].tsMs)
            }
          }
          return { tsMs: ts, upBps: up, downBps: down }
        })
      }
      return {
        isProxy: false,
        points: mergeAligned((n) => n.history),
        minutePoints: mergeAligned((n) => n.minuteHistory ?? []),
        upBps: nics.reduce((s, n) => s + n.upBps, 0),
        downBps: nics.reduce((s, n) => s + n.downBps, 0),
        connLabel: '本机活跃连接',
        connCount: telemetry?.sysActiveConnections ?? 0
      }
    }
    if (telemetrySource.startsWith('nic:')) {
      const alias = telemetrySource.slice(4)
      const found = nics.find((n) => n.alias === alias)
      if (found) {
        return {
          isProxy: false,
          points: found.history,
          minutePoints: found.minuteHistory ?? [],
          upBps: found.upBps,
          downBps: found.downBps,
          connLabel: '本机活跃连接',
          connCount: telemetry?.sysActiveConnections ?? 0
        }
      }
    }
    return {
      isProxy: false,
      points: telemetry?.sysHistory ?? [],
      minutePoints: telemetry?.sysMinuteHistory ?? [],
      upBps: telemetry?.sysUpBps ?? 0,
      downBps: telemetry?.sysDownBps ?? 0,
      connLabel: '本机活跃连接',
      connCount: telemetry?.sysActiveConnections ?? 0
    }
  }, [telemetry, telemetrySource])

  const useLiveMinute1h =
    telemetryWindow === '1h' && liveSourceData.minutePoints.length >= 2

  useEffect(() => {
    if (telemetryWindow !== 'today' && !(telemetryWindow === '1h' && !useLiveMinute1h)) {
      return
    }
    const reqId = ++rangeReqRef.current
    const windows = buildDashboardTrafficWindows(telemetryWindow)
    const isProxy = telemetrySource === 'proxy'
    const nicParam =
      telemetrySource === 'all_physical'
        ? 'all_physical'
        : telemetrySource === 'all_nics'
          ? 'all_nics'
          : telemetrySource.startsWith('nic:')
            ? telemetrySource.slice(4)
            : 'all_physical'
    void api
      .getTrafficStats(windows, isProxy ? 'proxy' : 'nic', nicParam)
      .then((report) => {
        if (!mountedRef.current || rangeReqRef.current !== reqId) return
        const nowMs = Date.now()
        const curHourEpoch = Math.floor(nowMs / 3_600_000)
        setRangePoints(
          report.buckets.map((b) => {
            const divisor =
              b.startHourEpoch === curHourEpoch
                ? Math.max(60, Math.floor((nowMs - b.startHourEpoch * 3_600_000) / 1000))
                : 3600
            return {
              tsMs: b.startHourEpoch * 3_600_000,
              upBps: Math.round(b.uploadBytes / divisor),
              downBps: Math.round(b.downloadBytes / divisor)
            }
          })
        )
      })
      .catch(() => {
        if (mountedRef.current && rangeReqRef.current === reqId) {
          setRangePoints([])
        }
      })
    return () => {
      rangeReqRef.current += 1
    }
  }, [telemetryWindow, telemetrySource, useLiveMinute1h])

  const activeChartPoints =
    telemetryWindow === '1h'
      ? useLiveMinute1h
        ? liveSourceData.minutePoints.slice(-60)
        : rangePoints
      : telemetryWindow === 'today'
        ? rangePoints
        : telemetryWindow === '30s'
          ? liveSourceData.points.slice(-30)
          : liveSourceData.points.slice(-300)
  const activePointCap =
    telemetryWindow === '1h'
      ? Math.max(2, Math.min(60, activeChartPoints.length))
      : telemetryWindow === 'today'
        ? Math.max(2, activeChartPoints.length)
        : telemetryWindow === '30s'
          ? 30
          : Math.max(30, Math.min(300, activeChartPoints.length))
  const activeEgressReport =
    egressReport && egressReportPref === probePref && egressReportSig === routeSignature
      ? egressReport
      : null

  const handleToggleCore = async () => {
    if (coreBusyRef.current) return
    coreBusyRef.current = true
    setCoreBusy(true)
    try {
      const wasRunning = isCoreRunning
      const nextStatus = wasRunning ? await api.stopCore() : await api.startCore()
      setCoreStatus(nextStatus)
      if (mountedRef.current) {
        setTelemetry((prev) => {
          if (!prev) return prev
          const patched: LiveTelemetrySnapshot = {
            ...prev,
            running: nextStatus.running,
            uptimeSecs: nextStatus.running ? prev.uptimeSecs : 0
          }
          setCachedTelemetry(patched)
          return patched
        })
      }
      prevTelemetryRunningRef.current = nextStatus.running
      notify(wasRunning ? 'info' : 'ok', wasRunning ? '已停止托管内核' : '内核启动成功')
      invalidateEgressCache(['auto', 'proxy'])
      cancelInFlightEgressProbe()
      await refreshCore()
      try {
        const snapReqId = ++telemetryReqRef.current
        const snap = await api.getLiveTelemetry()
        if (mountedRef.current && telemetryReqRef.current === snapReqId) {
          prevTelemetryRunningRef.current = snap.running
          setCachedTelemetry(snap)
          setTelemetry(snap)
          if (snap.running !== (useAppStore.getState().coreStatus?.running ?? false)) {
            void refreshCore().catch(() => undefined)
          }
        }
      } catch {
        // Do not emit an error toast after core toggle already succeeded
      }
    } catch (e) {
      void refreshCore().catch(() => undefined)
      notify('err', String(e))
    } finally {
      coreBusyRef.current = false
      if (mountedRef.current) setCoreBusy(false)
    }
  }

  const handleSwitchMode = async (mode: 'rule' | 'global' | 'direct') => {
    try {
      await patchSettings({ proxyMode: mode })
      if (mode === 'global') {
        setSelectedQuickGroup('GLOBAL')
      }
      invalidateEgressCache(['auto', 'proxy'])
      cancelInFlightEgressProbe()
      await refreshProxies()
    } catch (e) {
      notify('err', String(e))
    }
  }

  const openMihomoReleases = useCallback(() => {
    openExternalUrl('https://github.com/MetaCubeX/mihomo/releases')
  }, [])

  const copiedIpTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (copiedIpTimerRef.current !== null) window.clearTimeout(copiedIpTimerRef.current)
  }, [])

  const handleCopyIp = async () => {
    const ip = activeEgressReport?.ip
    if (!ip) return
    const ok = await copyTextWithFallback(ip)
    if (ok) {
      if (!mountedRef.current) return
      setCopiedIp(true)
      if (copiedIpTimerRef.current !== null) window.clearTimeout(copiedIpTimerRef.current)
      copiedIpTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedIp(false)
      }, 1600)
    } else {
      notify('info', `出口 IP：${ip}`)
    }
  }

  if (!settings) {
    return (
      <div className="sx-card p-6 text-sm text-[var(--muted)]">正在载入概览面板...</div>
    )
  }

  if (renderedWidgetOrder.length === 0) {
    return (
      <div className="sx-card p-8 text-center space-y-3">
        <p className="text-sm font-medium text-[var(--ink)]">当前概览组件已全部隐藏</p>
        <p className="text-xs text-[var(--muted)]">
          可在「设置 → 界面与模块定制 → 页面模块显示开关」中随时开启需要的卡片。
        </p>
        <button
          type="button"
          className="sx-btn sx-btn-primary"
          onClick={() => navigateToSettingsTab('customization')}
        >
          <Sliders className="w-3.5 h-3.5" />
          前往自定义设置
        </button>
      </div>
    )
  }

  const profileTotalBytes = activeProfile?.totalBytes ?? 0
  const profileUsedBytes =
    (activeProfile?.uploadBytes ?? 0) + (activeProfile?.downloadBytes ?? 0)
  const quotaRemainBytes =
    profileTotalBytes > 0 ? Math.max(0, profileTotalBytes - profileUsedBytes) : 0

  const riskBadge = (() => {
    const score = activeEgressReport?.riskScore
    if (score === null || score === undefined) {
      return {
        label: '风控未知',
        cls: 'bg-[var(--surface-2)] text-[var(--muted)] border-[var(--line)]'
      }
    }
    if (score <= 25) {
      return {
        label: `低风险 · ${score}`,
        cls: 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30'
      }
    }
    if (score <= 60) {
      return {
        label: `中风险 · ${score}`,
        cls: 'bg-[var(--amber-bg)] text-[var(--amber-ink)] border-[var(--amber)]/35'
      }
    }
    return {
      label: `高风险 · ${score}`,
      cls: 'bg-[var(--red-bg)] text-[var(--red-ink)] border-[var(--red)]/35'
    }
  })()

  const networkTypeLabel =
    activeEgressReport?.networkType === 'residential'
      ? '住宅'
      : activeEgressReport?.networkType === 'datacenter'
        ? '机房'
        : activeEgressReport?.networkType === 'mobile'
          ? '移动'
          : '未知类型'

  const gridColsClass =
    renderedWidgetOrder.length >= 2 ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'

  const renderWidget = (id: string) => {
    const dragProps = dashReorder.bindDragSource(id)
    const dragCls =
      dashReorder.draggingId === id
        ? 'cursor-grabbing'
        : layoutEditMode
          ? 'ring-1 ring-dashed ring-[var(--brand)]/50 cursor-grab'
          : 'cursor-default'

    if (id === 'route_entry') {
      return (
        <section key={id} {...dragProps} className={`sx-card p-4 h-full flex flex-col justify-between gap-3 ${dragCls}`} data-testid="widget-route-entry">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="w-8 h-8 rounded-xl bg-[var(--brand-soft)] text-[var(--brand)] flex items-center justify-center">
                      <Globe className="w-4 h-4" />
                    </span>
                    <h2 className="text-sm font-semibold text-[var(--ink)]">路由与入口</h2>
                  </div>
                  <button
                    type="button"
                    data-reorder-ignore="true"
                    className="text-[11px] text-[var(--brand-text)] bg-transparent border-0 cursor-pointer hover:underline"
                    onClick={() => setPage('proxies')}
                  >
                    全部代理组 →
                  </button>
                </div>

                <div className="flex-1 flex flex-col justify-between gap-2" data-reorder-ignore="true">
                  {subfieldSet.has('route_mode') && (
                    <div className="rounded-xl border bg-[var(--surface-2)]/70 px-3.5 py-2 flex items-center justify-between gap-3">
                      <span className="text-xs font-medium text-[var(--ink-2)]">代理模式</span>
                      <SegmentedTabs<'rule' | 'global' | 'direct'>
                        size="xs"
                        role="group"
                        ariaLabel="代理模式"
                        value={settings.proxyMode}
                        onChange={(m) => void handleSwitchMode(m)}
                        options={[
                          { value: 'rule', label: '规则' },
                          { value: 'global', label: '全局' },
                          { value: 'direct', label: '直连' }
                        ]}
                      />
                    </div>
                  )}

                  {subfieldSet.has('route_group_node') && activeQuickGroupObj && (
                    <div className="rounded-xl border bg-[var(--surface-2)]/70 p-2.5 space-y-2">
                      <div className="flex items-center justify-between text-[11px] text-[var(--muted)] px-0.5">
                        <span>快速切换策略组与节点</span>
                        {(() => {
                          const delay = activeQuickGroupObj.now
                            ? proxies.nodes[activeQuickGroupObj.now]?.delay
                            : null
                          if (delay === 0) {
                            return <span className="font-mono text-[var(--red-ink)] num">超时</span>
                          }
                          if (delay && delay > 0) {
                            const cls =
                              delay <= 150
                                ? 'text-[var(--green-ink)]'
                                : delay <= 250
                                  ? 'text-[var(--amber-ink)]'
                                  : 'text-[var(--red-ink)]'
                            return <span className={`font-mono num ${cls}`}>{delay} ms</span>
                          }
                          return null
                        })()}
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="w-[38%] min-w-[104px] max-w-[148px] shrink-0">
                          <CSelect
                            value={activeQuickGroupObj.name}
                            options={quickGroupOptions}
                            ariaLabel="概览策略组"
                            testId="overview-group-select"
                            onChange={handleSelectQuickGroup}
                          />
                        </div>
                        <div className="flex-1 min-w-0">
                          <CSelect
                            value={activeQuickGroupObj.now}
                            options={buildNodeOptions(activeQuickGroupObj.all)}
                            searchable
                            ariaLabel="概览出站节点"
                            testId="overview-node-select"
                            onChange={(nextNode) =>
                              void handleQuickSelectNode(activeQuickGroupObj.name, nextNode, true)
                            }
                          />
                        </div>
                        <button
                          type="button"
                          disabled={!activeQuickGroupObj.now || pingingNode !== null}
                          onClick={() => void handlePingNode(activeQuickGroupObj.now)}
                          className="sx-btn px-2.5 shrink-0"
                          aria-label="测速当前节点"
                          title="测速当前节点"
                        >
                          <Zap className={`w-3.5 h-3.5 ${pingingNode === activeQuickGroupObj.now ? 'animate-pulse text-[var(--brand-text)]' : ''}`} />
                        </button>
                      </div>
                    </div>
                  )}

                  {subfieldSet.has('route_profile') && (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setPage('profiles')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setPage('profiles')
                        }
                      }}
                      className="rounded-xl border bg-[var(--surface-2)]/70 hover:bg-[var(--surface-2)] px-3.5 py-2.5 flex items-start justify-between gap-3 cursor-pointer transition-colors"
                    >
                      <span className="text-xs font-medium text-[var(--ink-2)] shrink-0 pt-0.5">
                        当前配置
                      </span>
                      <div className="flex flex-col items-end gap-1 text-xs min-w-0 flex-1 text-right">
                        <div className="flex items-center justify-end gap-1.5 min-w-0 max-w-full">
                          <span
                            className="font-medium text-[var(--ink)] max-w-[160px] truncate"
                            title={activeProfile?.name ?? '未激活订阅'}
                          >
                            <FlagText text={activeProfile?.name ?? '未激活订阅'} inferMissingFlag size="xs" />
                          </span>
                          {activeProfile && profileTotalBytes > 0 && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-[var(--green-bg)] text-[var(--green-ink)] font-mono num text-[10px] shrink-0">
                              剩余 {formatQuotaGigabytes(quotaRemainBytes)} /{' '}
                              {formatQuotaGigabytes(profileTotalBytes)}
                            </span>
                          )}
                        </div>
                        {displayActiveNode && (
                          <span
                            data-testid="overview-active-node-name"
                            className="text-[var(--brand-text)] font-medium break-words max-w-full leading-snug"
                          >
                            <FlagText text={displayActiveNode} inferMissingFlag size="xs" />
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {subfieldSet.has('route_mixed_port') && (
                    <div className="rounded-xl border bg-[var(--surface-2)]/70 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-medium text-[var(--ink-2)]">
                          系统代理 / Mixed ({settings.mixedPort})
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2.5 min-w-0 max-w-full">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] text-[var(--muted)]">TUN</span>
                          <ToggleSwitch
                            checked={settings.tunEnabled}
                            ariaLabel="TUN 虚拟网卡开关"
                            onChange={(next) => {
                              void patchSettings({ tunEnabled: next }).catch(() => undefined)
                            }}
                          />
                        </div>
                        <SegmentedTabs<'off' | 'manual' | 'pac'>
                          size="xs"
                          role="group"
                          ariaLabel="系统代理模式"
                          testId="dashboard-sysproxy-mode"
                          value={
                            !settings.systemProxyEnabled
                              ? 'off'
                              : settings.systemProxyMode === 'pac'
                                ? 'pac'
                                : 'manual'
                          }
                          onChange={(mode) => {
                            void patchSettings({
                              systemProxyMode: mode,
                              systemProxyEnabled: mode !== 'off'
                            }).catch(() => undefined)
                          }}
                          options={[
                            { value: 'off', label: '关闭' },
                            { value: 'manual', label: '手动' },
                            { value: 'pac', label: 'PAC' }
                          ]}
                        />
                      </div>
                    </div>
                  )}
                </div>
        </section>
      )
    }

    if (id === 'proxy_quick_switch') {
      const topGroups = orderQuickSwitchGroups(selectorGroups, proxies.nodes).slice(0, 4)
      return (
        <section key={id} {...dragProps} className={`sx-card p-4 h-full flex flex-col justify-between gap-3 ${dragCls}`} data-testid="widget-proxy-quick-switch">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-xl bg-[var(--brand-soft)] text-[var(--brand)] flex items-center justify-center">
                <Server className="w-4 h-4" />
              </span>
              <h2 className="text-sm font-semibold text-[var(--ink)]">代理组速览</h2>
            </div>
            <button
              type="button"
              data-reorder-ignore="true"
              className="text-[11px] text-[var(--brand-text)] bg-transparent border-0 cursor-pointer hover:underline"
              onClick={() => setPage('chains')}
            >
              链式代理 →
            </button>
          </div>
          {topGroups.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-xs text-[var(--muted)] py-4 text-center">导入订阅后即可在此一键切换代理组</div>
          ) : (
            <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-2.5 content-stretch" data-reorder-ignore="true">
              {topGroups.map((g) => {
                const nowDelay = proxies.nodes[g.now]?.delay
                return (
                  <div key={g.name} className="sx-card-subtle p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-semibold text-[var(--ink)] truncate">{g.name}</span>
                      <span
                        className={`text-[10px] font-mono num shrink-0 ${
                          nowDelay === 0
                            ? 'text-[var(--red-ink)]'
                            : nowDelay && nowDelay > 250
                              ? 'text-[var(--red-ink)]'
                              : nowDelay && nowDelay > 150
                                ? 'text-[var(--amber-ink)]'
                                : nowDelay && nowDelay > 0
                                  ? 'text-[var(--green-ink)]'
                                  : 'text-[var(--muted)]'
                        }`}
                      >
                        {nowDelay === 0
                          ? '超时'
                          : nowDelay && nowDelay > 0
                            ? `${nowDelay}ms`
                            : `${g.all.length}项`}
                      </span>
                    </div>
                    <CSelect
                      value={g.now}
                      options={buildNodeOptions(g.all)}
                      searchable
                      ariaLabel={`切换 ${g.name} 节点`}
                      onChange={(next) => void handleQuickSelectNode(g.name, next)}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )
    }

    if (id === 'live_status') {
      const activeNicCount = (telemetry?.nics ?? []).filter((n) => n.connected).length
      return (
        <section key={id} {...dragProps} className={`sx-card p-4 h-full flex flex-col gap-2.5 ${dragCls}`} data-testid="widget-live-status">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 shrink-0">
              <span className="w-8 h-8 rounded-xl bg-[var(--secondary-soft)] text-[var(--secondary)] flex items-center justify-center shrink-0">
                <Activity className="w-4 h-4" />
              </span>
              <h2 className="text-sm font-semibold text-[var(--ink)] whitespace-nowrap">实时状态</h2>
            </div>
            <span
              data-testid="live-status-mode-badge"
              className={`inline-flex items-center leading-none text-[11px] font-medium px-2.5 py-1 rounded-full whitespace-nowrap ${
                isCoreRunning
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  : 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
              }`}
            >
              {isCoreRunning
                ? `运行 ${formatUptime(telemetry?.uptimeSecs ?? 0)}`
                : '系统网卡直采'}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2" data-reorder-ignore="true">
            <div className="min-w-[144px] flex-1 max-w-[200px]">
              <CSelect
                value={telemetrySource}
                options={telemetrySourceOptions}
                ariaLabel="实时速率来源"
                testId="live-status-source-select"
                onChange={setTelemetrySource}
              />
            </div>
            <SegmentedTabs<LiveTimeWindow>
              size="xs"
              ariaLabel="速率时间窗口"
              value={telemetryWindow}
              onChange={setTelemetryWindow}
              options={[
                { value: '30s', label: '30秒' },
                { value: '5m', label: '5分钟' },
                { value: '1h', label: '1小时' },
                { value: 'today', label: '今天' }
              ]}
            />
          </div>

          {/* Slim horizontal KPI strip leaving maximum height for the live chart */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-[var(--surface-2)]/65 px-2.5 py-1.5 text-[11px] tabular-nums" data-reorder-ignore="true">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setPage('connections')}
                className="inline-flex items-center gap-1 bg-transparent border-0 p-0 cursor-pointer hover:underline"
              >
                <span className="text-[var(--muted)]">{liveSourceData.connLabel}</span>
                <span className="font-bold text-[var(--brand-text)] font-mono" data-testid="live-status-conn-count">
                  {liveSourceData.connCount}
                </span>
              </button>
              <span className="text-[var(--line-strong)]">|</span>
              <button
                type="button"
                onClick={() => setPage('apps')}
                className="inline-flex items-center gap-1 bg-transparent border-0 p-0 cursor-pointer hover:underline"
              >
                <span className="text-[var(--muted)]">追踪应用</span>
                <span className="font-bold text-[var(--secondary-text)] font-mono">
                  {enabledAppRulesCount}
                </span>
              </button>
            </div>
            <div className="flex items-center gap-2 font-mono">
              <span className="text-[var(--amber-ink)]">
                ↑ {formatSpeed(liveSourceData.upBps)}
              </span>
              <span className="text-[var(--muted)]">·</span>
              <span className="text-[var(--brand-text)]">
                ↓ {formatSpeed(liveSourceData.downBps)}
              </span>
            </div>
          </div>

          <div className="flex-1 flex flex-col min-h-[188px]">
            <RealtimeSparkline points={activeChartPoints} pointCap={activePointCap} />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-[var(--muted)]" data-reorder-ignore="true">
            <span className="font-mono">
              {liveSourceData.isProxy
                ? `内核内存 ${formatMemoryMb(telemetry?.memoryBytes ?? 0)}`
                : `活跃网卡 ${activeNicCount} 块`}
            </span>
            <button
              type="button"
              className="text-[var(--brand-text)] bg-transparent border-0 cursor-pointer hover:underline text-[11px]"
              onClick={() => setPage('traffic')}
            >
              流量统计 →
            </button>
          </div>
        </section>
      )
    }

    if (id === 'core_guard') {
      return (
        <section key={id} {...dragProps} className={`sx-card p-4 h-full flex flex-col justify-between gap-3 ${dragCls}`} data-testid="widget-core-guard">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-xl bg-[var(--green-bg)] text-[var(--green-ink)] flex items-center justify-center">
                <ShieldCheck className="w-4 h-4" />
              </span>
              <h2 className="text-sm font-semibold text-[var(--ink)]">内核与防护</h2>
            </div>

            <div className="flex items-center gap-2" data-reorder-ignore="true">
              <span
                className={`inline-flex items-center gap-1.5 leading-none text-[11px] font-medium px-2.5 py-1 rounded-full ${
                  isCoreRunning
                    ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                    : 'bg-[var(--surface-2)] text-[var(--muted)]'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isCoreRunning ? 'bg-[var(--green)]' : 'bg-[var(--muted)]'
                  }`}
                />
                {isCoreRunning ? '运行中' : '已停止'}
              </span>
              <button
                type="button"
                className={`sx-btn sx-pressable py-1 px-2.5 text-xs ${
                  isCoreRunning ? '' : 'sx-btn-primary'
                }`}
                onClick={() => void handleToggleCore()}
                disabled={coreBusy}
              >
                {isCoreRunning ? (
                  <>
                    <Square className="w-3 h-3" /> 停止
                  </>
                ) : (
                  <>
                    <Play className="w-3 h-3" /> 启动
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="flex-1 flex flex-col justify-start gap-2" data-reorder-ignore="true">
            {subfieldSet.has('guard_engine') && (
              <div
                role="button"
                tabIndex={0}
                onClick={() => setPage('apps')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setPage('apps')
                  }
                }}
                className="min-h-[42px] rounded-xl border bg-[var(--surface-2)]/70 hover:bg-[var(--surface-2)] px-3.5 py-2.5 flex items-center justify-between cursor-pointer transition-colors"
              >
                <span className="text-xs font-medium text-[var(--ink-2)]">
                  进程分流持久锁
                </span>
                <span className="inline-flex items-center leading-none text-xs font-mono font-semibold px-2.5 py-1 rounded-lg bg-[var(--surface)] border text-[var(--ink)]">
                  {enabledAppRulesCount}
                </span>
              </div>
            )}

            {subfieldSet.has('guard_ipv6') && (
              <div className="min-h-[42px] rounded-xl border bg-[var(--surface-2)]/70 px-3.5 py-2.5 flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--ink-2)]">IPv6 泄漏阻断</span>
                <button
                  type="button"
                  onClick={() =>
                    void patchAdvanced({ ipv6: !adv.ipv6 }).catch(() => undefined)
                  }
                  className={`inline-flex items-center leading-none text-xs font-medium px-2.5 py-1 rounded-lg border cursor-pointer transition-colors ${
                    !adv.ipv6
                      ? 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30'
                      : 'bg-[var(--amber-bg)] text-[var(--amber-ink)] border-[var(--amber)]/30'
                  }`}
                >
                  {!adv.ipv6 ? '已开启' : '已放行'}
                </button>
              </div>
            )}

            {subfieldSet.has('guard_dns') && (
              <div className="min-h-[42px] rounded-xl border bg-[var(--surface-2)]/70 px-3.5 py-2.5 flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--ink-2)]">DNS 代理模式</span>
                <button
                  type="button"
                  onClick={() =>
                    void patchSettings({
                      dnsEnhancedMode:
                        settings.dnsEnhancedMode === 'fake-ip' ? 'redir-host' : 'fake-ip'
                    }).catch(() => undefined)
                  }
                  className={`inline-flex items-center leading-none text-xs font-medium px-2.5 py-1 rounded-lg border cursor-pointer transition-colors ${
                    settings.dnsEnhancedMode === 'fake-ip'
                      ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] border-[var(--brand)]/25'
                      : 'bg-[var(--surface)] text-[var(--muted)] border-[var(--line)]'
                  }`}
                >
                  {settings.dnsEnhancedMode === 'fake-ip' ? 'Fake-IP' : 'Redir-Host'}
                </button>
              </div>
            )}

            <div className="min-h-[42px] rounded-xl border bg-[var(--surface-2)]/50 px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
              <span className="text-[var(--ink-2)] font-medium shrink-0">内核与控制端口</span>
              <span className="font-mono num text-[var(--muted)] truncate">
                {isCoreRunning
                  ? `${coreStatus?.version ? `v${coreStatus.version.replace(/^v/i, '')} · ` : ''}${coreStatus?.pid ? `PID ${coreStatus.pid} · ` : ''}:${settings.controllerPort}`
                  : `待命 · Mixed :${settings.mixedPort}`}
              </span>
            </div>
          </div>

          {coreStatus?.lastError && (
            <div role="alert" className="rounded-xl border border-[var(--red)]/30 bg-[var(--red-bg)] px-3 py-2 flex items-center justify-between gap-2 text-xs text-[var(--red-ink)]" data-reorder-ignore="true">
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{coreStatus.lastError}</span>
              </span>
              <button
                type="button"
                className="shrink-0 underline bg-transparent border-0 text-inherit cursor-pointer font-medium"
                onClick={() => setPage('logs')}
              >
                查看日志
              </button>
            </div>
          )}
        </section>
      )
    }

    if (id === 'egress_ai') {
      const showIpGeo = subfieldSet.has('egress_ip_geo')
      const showRiskTags = subfieldSet.has('egress_risk_tags')
      const showPurityMap = subfieldSet.has('egress_purity_map')
      const showAiBadges = subfieldSet.has('egress_ai_badges')
      return (
        <section key={id} {...dragProps} className={`sx-card p-4 h-full flex flex-col justify-between gap-3 ${dragCls}`} data-testid="widget-egress-ai">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 shrink-0">
              <span className="w-8 h-8 rounded-xl bg-[var(--green-bg)] text-[var(--green-ink)] flex items-center justify-center shrink-0">
                <Globe className="w-4 h-4" />
              </span>
              <h2 className="text-sm font-semibold text-[var(--ink)] whitespace-nowrap">出口与 AI 探测</h2>
            </div>

            <div className="flex items-center gap-1.5 shrink-0" data-reorder-ignore="true">
              <SegmentedTabs<ProbeRoutePref>
                size="xs"
                role="group"
                ariaLabel="探测链路"
                value={probePref}
                onChange={setProbePref}
                options={[
                  { value: 'auto', label: '自动' },
                  { value: 'proxy', label: '代理' },
                  { value: 'direct', label: '直连' }
                ]}
              />
              <button
                type="button"
                className="sx-btn-sm text-[11px]"
                aria-label="自定义检测目标"
                title="自定义检测目标"
                data-testid="dashboard-custom-probes-btn"
                onClick={() => setProbeCustomizerOpen(true)}
              >
                <Plus className="w-3.5 h-3.5" />
                <span className="hidden xl:inline whitespace-nowrap">自定义检测</span>
              </button>
              <button
                type="button"
                className="sx-btn-sm px-2"
                aria-label={maskIp ? '显示出口 IP' : '隐藏出口 IP'}
                title={maskIp ? '显示出口 IP' : '隐藏出口 IP'}
                onClick={() => setMaskIp((v) => !v)}
              >
                {maskIp ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                className="sx-btn-sm px-2"
                aria-label="重新探测出口与 AI"
                title="重新探测出口与 AI"
                disabled={probingEgress}
                onClick={() => void runEgressProbe(probePref, true)}
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${probingEgress ? 'animate-spin' : ''}`}
                />
              </button>
            </div>
          </div>

          {activeEgressReport?.routeLabel && (
            <div className="flex items-center gap-2 text-[11px]">
              <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium">
                探测通道：{activeEgressReport.routeLabel}
              </span>
              <span className="text-[var(--muted)] font-mono truncate">
                {activeEgressReport.provider}
              </span>
            </div>
          )}

          {(showIpGeo || showRiskTags || showPurityMap) && (
            <div className="flex-1 flex flex-col min-h-0" data-reorder-ignore="true">
              {showPurityMap && (activeEgressReport?.ip || (probingEgress && !showIpGeo && !showRiskTags)) ? (
                <IpPureInspector
                  data={activeEgressReport}
                  loading={probingEgress}
                  mask={maskIp}
                  showTable={showIpGeo || showRiskTags}
                  showIpGeo={showIpGeo}
                  showRiskTags={showRiskTags}
                  showPurityBar={showPurityMap}
                  showMap={showPurityMap}
                  showExternalLink
                  copiedIp={copiedIp}
                  onCopyIp={() => void handleCopyIp()}
                  ipTestId="egress-ip-text"
                />
              ) : (showIpGeo || showRiskTags) ? (
                <div className="flex items-start justify-between gap-3">
                  {showIpGeo ? (
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <span
                          className="text-xl font-bold tracking-tight text-[var(--ink)] tabular-nums"
                          data-testid="egress-ip-text"
                        >
                          {probingEgress && !activeEgressReport
                            ? '探测中...'
                            : activeEgressReport?.ip
                              ? maskIp
                                ? maskIpAddress(activeEgressReport.ip)
                                : activeEgressReport.ip
                              : '暂无出口信息'}
                        </span>
                        {activeEgressReport?.ip && (
                          <button
                            type="button"
                            className="p-1 rounded-md hover:bg-[var(--soft)] text-[var(--muted)] border-0 bg-transparent cursor-pointer"
                            aria-label="复制出口 IP"
                            onClick={() => void handleCopyIp()}
                          >
                            {copiedIp ? (
                              <Check className="w-3.5 h-3.5 text-[var(--green)]" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 text-xs text-[var(--ink-2)]">
                        <FlagIcon code={activeEgressReport?.countryCode} size="sm" />
                        <span className="truncate">
                          {[
                            activeEgressReport?.country,
                            activeEgressReport?.city ?? activeEgressReport?.region
                          ]
                            .filter(Boolean)
                            .join(' · ') || '等待检测归属地'}
                        </span>
                      </div>

                      <div className="text-[11px] font-mono text-[var(--muted)] truncate">
                        {[activeEgressReport?.asn, activeEgressReport?.org ?? activeEgressReport?.isp]
                          .filter(Boolean)
                          .join(' ') ||
                          `探针来源：${activeEgressReport?.provider ?? 'ippure / ipquery'}`}
                      </div>
                    </div>
                  ) : (
                    <div />
                  )}

                  {showRiskTags && (
                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                      <span
                        className={`inline-flex items-center leading-none text-[11px] font-medium px-2.5 py-1 rounded-full border ${riskBadge.cls}`}
                      >
                        ● {riskBadge.label}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className="inline-flex items-center leading-none text-[11px] px-2 py-1 rounded-md border bg-[var(--surface-2)] text-[var(--ink-2)]">
                          {networkTypeLabel}
                        </span>
                        {activeEgressReport?.isNative !== null &&
                          activeEgressReport?.isNative !== undefined && (
                            <span
                              className={`inline-flex items-center leading-none text-[11px] px-2 py-1 rounded-md border ${
                                activeEgressReport.isNative
                                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30'
                                  : 'bg-[var(--amber-bg)] text-[var(--amber-ink)] border-[var(--amber)]/35'
                              }`}
                            >
                              {activeEgressReport.isNative ? '原生' : '广播'}
                            </span>
                          )}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          )}

          {!activeEgressReport?.ip &&
            activeEgressReport?.errors &&
            activeEgressReport.errors.length > 0 && (
              <div className="text-[11px] text-[var(--amber-ink)] bg-[var(--amber-bg)] border border-[var(--amber)]/25 rounded-lg px-2.5 py-1.5 truncate">
                {activeEgressReport.errors[0]}
              </div>
            )}

          {showAiBadges && (() => {
            const fallbackAiItems: AiServiceCheck[] = (() => {
              const builtinMap = new Map(BUILTIN_SERVICE_PROBES.map((b) => [b.id, b]))
              const customMap = new Map(adv.customServiceProbes.map((c) => [c.id, c]))
              const built = adv.dashboardProbeIds
                .map<AiServiceCheck | null>((id) => {
                  const b = builtinMap.get(id)
                  if (b) {
                    return {
                      service: b.id,
                      label: b.label,
                      status: 'unknown',
                      regionInferred: b.id !== 'gemini'
                    }
                  }
                  const c = customMap.get(id)
                  if (c) {
                    return {
                      service: c.id,
                      label: c.name,
                      status: 'unknown',
                      regionInferred: false,
                      iconUrl: c.iconUrl ?? null
                    }
                  }
                  return null
                })
                .filter((x): x is AiServiceCheck => x !== null)
              return built.length > 0 ? built : DEFAULT_AI_CHECKS
            })()
            const aiItems =
              activeEgressReport?.aiChecks && activeEgressReport.aiChecks.length > 0
                ? activeEgressReport.aiChecks
                : fallbackAiItems
            const gridColsCls =
              aiItems.length <= 1
                ? 'grid-cols-1'
                : aiItems.length === 2
                  ? 'grid-cols-2'
                  : aiItems.length === 3
                    ? 'grid-cols-2 @[390px]:grid-cols-3'
                    : aiItems.length === 4
                      ? 'grid-cols-2 @[540px]:grid-cols-4'
                      : 'grid-cols-2 @[400px]:grid-cols-3 @[540px]:grid-cols-4'
            return (
              <div className="@container w-full pt-0.5" data-reorder-ignore="true">
                <div
                  className={`grid gap-2 ${gridColsCls}`}
                  data-testid="dashboard-ai-pills-grid"
                  data-probe-count={aiItems.length}
                >
                  {aiItems.map((item) => {
                    const tone = aiChipTone(item)
                    const regionLabel = formatAiRegionLabel(item)
                    return (
                      <div
                        key={item.service}
                        title={`${item.label}：${item.status}${item.regionInferred ? ' (cdn-cgi 区域推断)' : ' (页面实测)'}${item.detail ? ` · ${item.detail}` : ''}`}
                        className={`rounded-xl border px-2.5 py-2 flex items-center justify-between gap-1.5 text-xs font-medium min-w-0 ${tone.box}`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          <ServiceBrandIcon
                            serviceId={item.service}
                            label={item.label}
                            iconUrl={item.iconUrl}
                            size="xs"
                          />
                          <span className="truncate">{item.label}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[11px] inline-flex items-center gap-1">
                          <span>{tone.icon}</span>
                          {item.countryCode && <FlagIcon code={item.countryCode} size="xs" />}
                          <span>{regionLabel}</span>
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })()}
        </section>
      )
    }

    if (id === 'quick_metrics') {
      return (
        <div key={id} {...dragProps} className={`h-full grid grid-cols-3 gap-3 items-stretch rounded-2xl ${dragCls}`} data-testid="widget-quick-metrics">
          <div className="sx-card h-full p-3.5 flex flex-col justify-center gap-3">
            <div className="flex items-center justify-between">
              <span className="w-7 h-7 rounded-lg bg-[var(--brand-soft)] text-[var(--brand-text)] flex items-center justify-center">
                <Server className="w-3.5 h-3.5" />
              </span>
              <button
                type="button"
                data-reorder-ignore="true"
                className="w-6 h-6 rounded-full border bg-[var(--surface-2)] hover:bg-[var(--soft)] flex items-center justify-center text-[var(--muted)] cursor-pointer"
                aria-label="前往代理节点"
                onClick={() => setPage('proxies')}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
            <div>
              <div className="text-xl font-bold text-[var(--ink)] tabular-nums">
                {totalProxyNodes}
              </div>
              <div className="text-[11px] text-[var(--muted)]">代理</div>
            </div>
          </div>

          <div className="sx-card h-full p-3.5 flex flex-col justify-center gap-3">
            <div className="flex items-center justify-between">
              <span className="w-7 h-7 rounded-lg bg-[var(--secondary-soft)] text-[var(--secondary-text)] flex items-center justify-center">
                <Layers className="w-3.5 h-3.5" />
              </span>
              <button
                type="button"
                data-reorder-ignore="true"
                className="w-6 h-6 rounded-full border bg-[var(--surface-2)] hover:bg-[var(--soft)] flex items-center justify-center text-[var(--muted)] cursor-pointer"
                aria-label="前往分流规则"
                onClick={() => setPage('rules')}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
            <div>
              <div className="text-xl font-bold text-[var(--ink)] tabular-nums">
                {totalRulesCount}
              </div>
              <div className="text-[11px] text-[var(--muted)]">规则</div>
            </div>
          </div>

          <div className="sx-card h-full p-3.5 flex flex-col justify-center gap-3">
            <div className="flex items-center justify-between">
              <span className="w-7 h-7 rounded-lg bg-[var(--amber-bg)] text-[var(--amber-ink)] flex items-center justify-center">
                <FileText className="w-3.5 h-3.5" />
              </span>
              <button
                type="button"
                data-reorder-ignore="true"
                className="w-6 h-6 rounded-full border bg-[var(--surface-2)] hover:bg-[var(--soft)] flex items-center justify-center text-[var(--muted)] cursor-pointer"
                aria-label="前往订阅配置"
                onClick={() => setPage('profiles')}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
            <div>
              <div className="text-xl font-bold text-[var(--ink)] tabular-nums">
                {profiles.profiles.length}
              </div>
              <div className="text-[11px] text-[var(--muted)]">配置</div>
            </div>
          </div>
        </div>
      )
    }

    return null
  }

  const showOnboardingBanner =
    !adv.onboardingDismissed && (!coreStatus?.mihomoPath || profiles.profiles.length === 0)

  return (
    <div className="space-y-4">
      {showOnboardingBanner && (
        <div
          className="sx-card p-3.5 flex flex-wrap items-center justify-between gap-3 border-[var(--brand)]/40 bg-[var(--brand-soft)]/45"
          data-testid="onboarding-banner"
        >
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-semibold text-[var(--ink)]">
              首次使用向导：
              {!coreStatus?.mihomoPath && profiles.profiles.length === 0
                ? '尚未配置 Mihomo 内核与订阅'
                : !coreStatus?.mihomoPath
                  ? '尚未检测到 Mihomo 内核'
                  : '尚未导入首个订阅配置'}
            </div>
            <div className="text-[11px] text-[var(--ink-2)]">
              SparkleX 默认使用独立隔离端口（{settings.mixedPort} / {settings.controllerPort}），不会接管系统代理或现有代理客户端。
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              className="sx-btn sx-btn-primary text-xs"
              data-testid="onboarding-open-btn"
              onClick={() => setOnboardingOpen(true)}
            >
              查看引导
            </button>
            <button
              type="button"
              className="sx-btn text-xs"
              data-testid="onboarding-go-core-btn"
              onClick={() =>
                !coreStatus?.mihomoPath ? navigateToSettingsTab('proxy_core') : setPage('profiles')
              }
            >
              {!coreStatus?.mihomoPath ? '前往配置内核' : '前往导入订阅'}
            </button>
            <button
              type="button"
              className="sx-btn text-xs"
              data-testid="onboarding-banner-dismiss"
              onClick={() => {
                void patchAdvanced({ onboardingDismissed: true }).catch(() => undefined)
              }}
            >
              不再提示
            </button>
          </div>
        </div>
      )}

      {/* Compact Overview Toolbar for Modular Show/Hide & Card Field Customization */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--muted)]">
          {layoutEditMode ? '拖拽卡片即可自由调整位置，点击右侧按钮控制显示项' : '长按卡片空白处可拖拽排序 · 实时状态 · 策略组快切 · 智能出口探测'}
        </span>
        <div className="flex items-center gap-2">
          <ModuleCustomizerPopover
            buttonLabel="卡片内字段"
            title="概览卡片内字段显隐"
            items={DASHBOARD_SUBFIELD_DEFS}
            orderedIds={adv.dashboardSubfields}
            visibleIds={adv.dashboardSubfields}
            allowReorder={false}
            onChangeVisible={(next) => {
              void patchAdvanced({ dashboardSubfields: next }).catch(() => undefined)
            }}
            onReset={() => {
              void patchAdvanced({
                dashboardSubfields: [...DEFAULT_ADVANCED_CUSTOMIZATION.dashboardSubfields]
              }).catch(() => undefined)
            }}
            testId="dashboard-subfields-customizer"
          />
          <ModuleCustomizerPopover
            buttonLabel="概览模块"
            title="概览卡片显示与排序"
            items={DASHBOARD_WIDGET_DEFS}
            orderedIds={widgetOrder}
            visibleIds={widgetOrder}
            onChangeVisible={(next) => {
              void patchAdvanced({ dashboardWidgets: next }).catch(() => undefined)
            }}
            onChangeOrder={(next) => {
              const visibleOnly = next.filter((id) => widgetSet.has(id))
              void patchAdvanced({ dashboardWidgets: visibleOnly }).catch(() => undefined)
            }}
            onReset={() => {
              void patchAdvanced({
                dashboardWidgets: [...DEFAULT_ADVANCED_CUSTOMIZATION.dashboardWidgets]
              }).catch(() => undefined)
            }}
            testId="dashboard-widgets-customizer"
          />
        </div>
      </div>

      <div className={`grid ${gridColsClass} gap-4 items-stretch`}>
        {renderedWidgetOrder.map((w) => renderWidget(w))}
      </div>

      <ServiceProbeCustomizerModal
        open={probeCustomizerOpen}
        scope="dashboard"
        onClose={() => setProbeCustomizerOpen(false)}
      />

      <OnboardingModal
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        onDismissPermanently={() => {
          setOnboardingOpen(false)
          void patchAdvanced({ onboardingDismissed: true }).catch(() => undefined)
        }}
        hasCoreBinary={Boolean(coreStatus?.mihomoPath)}
        hasProfiles={profiles.profiles.length > 0}
        profileCount={profiles.profiles.length}
        mixedPort={settings.mixedPort}
        controllerPort={settings.controllerPort}
        onGoSettingsCore={() => navigateToSettingsTab('proxy_core')}
        onGoProfiles={() => setPage('profiles')}
        onOpenMihomoReleases={openMihomoReleases}
      />
    </div>
  )
}
