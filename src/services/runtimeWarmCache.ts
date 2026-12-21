import { api } from './api'
import { useAppStore } from '../store/useAppStore'
import type {
  EgressAiProbeReport,
  InstalledAppInfo,
  LinkAggregationSnapshot,
  LiveTelemetrySnapshot,
  NodeMonitorSnapshot,
  OverlayMeshSnapshot,
  ParsedRuleRow,
  ProxyPoolConfig,
  RepairSnapshotMeta,
  RuleProviderView,
  RunningProcessInfo,
  SixLayerAuditReport,
  SystemConnectionsSnapshot,
  TrafficBucketWindow,
  TrafficStatsReport,
  UwpLoopbackApp,
  WinDivertStatus
} from '../types/sparklex'

export interface CachedRulesRuntime {
  profileKey: string
  parsedRules: ParsedRuleRow[]
  providers: RuleProviderView[]
  ts: number
}

const PAGE_SCAN_TTL_MS = 60_000
const PAGE_LIVE_TTL_MS = 15_000

let cachedAppPicker: {
  installedApps: InstalledAppInfo[]
  runningProcs: RunningProcessInfo[]
  ts: number
} | null = null
let appPickerSeq = 0
let appPickerInFlight: Promise<void> | null = null

const trafficStatsCache = new Map<string, { data: TrafficStatsReport; ts: number; dayStamp: string }>()
let trafficWarmSeq = 0
let trafficWarmInFlight: Promise<void> | null = null

function getLocalDayStamp(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

let cachedRulesRuntime: CachedRulesRuntime | null = null
let rulesWarmSeq = 0
let rulesWarmInFlight: { key: string; promise: Promise<void> } | null = null

let cachedSystemConnections: { data: SystemConnectionsSnapshot; ts: number } | null = null
let sysConnSeq = 0
let sysConnInFlight: Promise<void> | null = null

let cachedProxyPool: { data: ProxyPoolConfig; ts: number } | null = null
let proxyPoolSeq = 0
let proxyPoolInFlight: Promise<void> | null = null

let cachedNodeMonitor: { data: NodeMonitorSnapshot; ts: number } | null = null
let nodeMonitorSeq = 0
let nodeMonitorInFlight: Promise<void> | null = null

let cachedLinkAggregation: { data: LinkAggregationSnapshot; ts: number } | null = null
let linkAggSeq = 0
let linkAggInFlight: Promise<void> | null = null

let cachedOverlayMesh: { data: OverlayMeshSnapshot; ts: number } | null = null
let overlayMeshSeq = 0
let overlayMeshInFlight: Promise<void> | null = null

let cachedLogsSnapshot: { coreLines: string[]; appLines: string[]; ts: number } | null = null
let logsWarmSeq = 0
let logsWarmInFlight: Promise<void> | null = null

function buildTodayTrafficWindows(nowDate = new Date()): TrafficBucketWindow[] {
  const startDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0)
  const startHour = Math.floor(startDate.getTime() / 3_600_000)
  return Array.from({ length: 24 }, (_, h) => ({
    startHourEpoch: startHour + h,
    endHourEpoch: startHour + h + 1,
    label: `${String(h).padStart(2, '0')}:00`
  }))
}

export function getCachedAppPicker() {
  return cachedAppPicker
}

export function setCachedAppPicker(
  installedApps: InstalledAppInfo[],
  runningProcs: RunningProcessInfo[]
): void {
  appPickerSeq += 1
  appPickerInFlight = null
  cachedAppPicker = { installedApps, runningProcs, ts: Date.now() }
}

export async function warmAppPicker(force = false): Promise<void> {
  if (!force) {
    if (cachedAppPicker && Date.now() - cachedAppPicker.ts < PAGE_SCAN_TTL_MS) return
    if (appPickerInFlight) return appPickerInFlight
  }
  const reqId = ++appPickerSeq
  const task = (async () => {
    try {
      const [appsRes, procsRes] = await Promise.allSettled([
        api.scanInstalledApps(),
        api.scanRunningProcesses()
      ])
      if (reqId !== appPickerSeq) return
      const apps = appsRes.status === 'fulfilled' ? appsRes.value : cachedAppPicker?.installedApps
      const procs = procsRes.status === 'fulfilled' ? procsRes.value : cachedAppPicker?.runningProcs
      if (apps !== undefined || procs !== undefined) {
        cachedAppPicker = {
          installedApps: apps ?? [],
          runningProcs: procs ?? [],
          ts: Date.now()
        }
      }
    } finally {
      if (reqId === appPickerSeq) appPickerInFlight = null
    }
  })()
  appPickerInFlight = task
  return task
}

export function getCachedTrafficStats(key: string): TrafficStatsReport | null {
  const entry = trafficStatsCache.get(key)
  if (!entry) return null
  if (key.startsWith('today|') && entry.dayStamp !== getLocalDayStamp()) {
    trafficStatsCache.delete(key)
    return null
  }
  return entry.data
}

export function setCachedTrafficStats(key: string, data: TrafficStatsReport): void {
  trafficWarmSeq += 1
  trafficWarmInFlight = null
  trafficStatsCache.set(key, { data, ts: Date.now(), dayStamp: getLocalDayStamp() })
}

export function clearTrafficStatsCache(): void {
  trafficWarmSeq += 1
  trafficWarmInFlight = null
  trafficStatsCache.clear()
}

export async function warmDefaultTrafficStats(force = false): Promise<void> {
  const key = 'today|nic|all_physical'
  const dayStamp = getLocalDayStamp()
  if (!force) {
    const existing = trafficStatsCache.get(key)
    if (existing && existing.dayStamp === dayStamp && Date.now() - existing.ts < PAGE_LIVE_TTL_MS) {
      return
    }
    if (trafficWarmInFlight) return trafficWarmInFlight
  }
  const reqId = ++trafficWarmSeq
  const task = (async () => {
    try {
      const data = await api.getTrafficStats(buildTodayTrafficWindows(), 'nic')
      if (reqId === trafficWarmSeq) {
        trafficStatsCache.set(key, { data, ts: Date.now(), dayStamp })
      }
    } catch {
      // background warm fails silently
    } finally {
      if (reqId === trafficWarmSeq) trafficWarmInFlight = null
    }
  })()
  trafficWarmInFlight = task
  return task
}

export function invalidateRulesRuntimeCache(): void {
  rulesWarmSeq += 1
  rulesWarmInFlight = null
  cachedRulesRuntime = null
}

export function invalidateBaselineAuditCache(): void {
  auditSeq += 1
  auditInFlight = null
  auditLastAttemptAt = 0
  sharedAudit = {
    ...sharedAudit,
    warmedAt: 0,
    error: null
  }
  emitAudit(sharedAudit)
}

export function clearCachedTelemetry(): void {
  telemetrySeq += 1
  telemetryInFlight = null
  telemetryLastAttemptAt = 0
  cachedTelemetry = null
}

export function getCachedRulesRuntime(activeProfileId: string | null | undefined): CachedRulesRuntime | null {
  const profileKey = activeProfileId ?? 'runtime'
  if (!cachedRulesRuntime || cachedRulesRuntime.profileKey !== profileKey) return null
  return cachedRulesRuntime
}

export function setCachedRulesRuntime(
  activeProfileId: string | null | undefined,
  patch: Partial<Pick<CachedRulesRuntime, 'parsedRules' | 'providers'>>
): void {
  rulesWarmSeq += 1
  rulesWarmInFlight = null
  const profileKey = activeProfileId ?? 'runtime'
  const prev = cachedRulesRuntime && cachedRulesRuntime.profileKey === profileKey
    ? cachedRulesRuntime
    : { profileKey, parsedRules: [], providers: [], ts: 0 }
  cachedRulesRuntime = {
    profileKey,
    parsedRules: patch.parsedRules ?? prev.parsedRules,
    providers: patch.providers ?? prev.providers,
    ts: Date.now()
  }
}

export async function warmRulesRuntime(
  activeProfileId: string | null | undefined,
  force = false
): Promise<void> {
  const profileKey = activeProfileId ?? 'runtime'
  if (!force) {
    if (
      cachedRulesRuntime &&
      cachedRulesRuntime.profileKey === profileKey &&
      Date.now() - cachedRulesRuntime.ts < PAGE_SCAN_TTL_MS
    ) {
      return
    }
    if (rulesWarmInFlight && rulesWarmInFlight.key === profileKey) {
      return rulesWarmInFlight.promise
    }
  }
  const reqId = ++rulesWarmSeq
  const promise = (async () => {
    try {
      const [rulesRes, providersRes] = await Promise.allSettled([
        api.getParsedRules(),
        api.getRuleProviders()
      ])
      if (reqId !== rulesWarmSeq) return
      const prev =
        cachedRulesRuntime && cachedRulesRuntime.profileKey === profileKey
          ? cachedRulesRuntime
          : null
      const parsedRules = rulesRes.status === 'fulfilled' ? rulesRes.value : prev?.parsedRules
      const providers = providersRes.status === 'fulfilled' ? providersRes.value : prev?.providers
      if (parsedRules !== undefined || providers !== undefined) {
        cachedRulesRuntime = {
          profileKey,
          parsedRules: parsedRules ?? [],
          providers: providers ?? [],
          ts: Date.now()
        }
      }
    } finally {
      if (reqId === rulesWarmSeq) rulesWarmInFlight = null
    }
  })()
  rulesWarmInFlight = { key: profileKey, promise }
  return promise
}

export function getCachedSystemConnections(): SystemConnectionsSnapshot | null {
  return cachedSystemConnections?.data ?? null
}

export function setCachedSystemConnections(snap: SystemConnectionsSnapshot): void {
  sysConnSeq += 1
  sysConnInFlight = null
  cachedSystemConnections = { data: snap, ts: Date.now() }
}

export async function warmSystemConnections(force = false): Promise<void> {
  if (!force) {
    if (cachedSystemConnections && Date.now() - cachedSystemConnections.ts < PAGE_LIVE_TTL_MS) return
    if (sysConnInFlight) return sysConnInFlight
  }
  const reqId = ++sysConnSeq
  const task = (async () => {
    try {
      const snap = await api.getSystemConnections()
      if (reqId === sysConnSeq) {
        cachedSystemConnections = { data: snap, ts: Date.now() }
      }
    } catch {
      // background warm fails silently
    } finally {
      if (reqId === sysConnSeq) sysConnInFlight = null
    }
  })()
  sysConnInFlight = task
  return task
}

export function getCachedProxyPool(): ProxyPoolConfig | null {
  return cachedProxyPool?.data ?? null
}

export function setCachedProxyPool(cfg: ProxyPoolConfig): void {
  proxyPoolSeq += 1
  proxyPoolInFlight = null
  cachedProxyPool = { data: cfg, ts: Date.now() }
}

export async function warmProxyPool(force = false): Promise<void> {
  if (!force) {
    if (cachedProxyPool && Date.now() - cachedProxyPool.ts < PAGE_SCAN_TTL_MS) return
    if (proxyPoolInFlight) return proxyPoolInFlight
  }
  const reqId = ++proxyPoolSeq
  const task = (async () => {
    try {
      const cfg = await api.getProxyPool()
      if (reqId === proxyPoolSeq) {
        cachedProxyPool = { data: cfg, ts: Date.now() }
      }
    } catch {
      // background warm fails silently
    } finally {
      if (reqId === proxyPoolSeq) proxyPoolInFlight = null
    }
  })()
  proxyPoolInFlight = task
  return task
}

export function getCachedLogsSnapshot(): { coreLines: string[]; appLines: string[] } | null {
  return cachedLogsSnapshot
    ? { coreLines: cachedLogsSnapshot.coreLines, appLines: cachedLogsSnapshot.appLines }
    : null
}

export function setCachedLogsSnapshot(patch: {
  coreLines?: string[]
  appLines?: string[]
}): void {
  logsWarmSeq += 1
  logsWarmInFlight = null
  cachedLogsSnapshot = {
    coreLines: patch.coreLines ?? cachedLogsSnapshot?.coreLines ?? [],
    appLines: patch.appLines ?? cachedLogsSnapshot?.appLines ?? [],
    ts: Date.now()
  }
}

export async function warmLogsSnapshot(force = false): Promise<void> {
  if (!force) {
    if (cachedLogsSnapshot && Date.now() - cachedLogsSnapshot.ts < PAGE_LIVE_TTL_MS) return
    if (logsWarmInFlight) return logsWarmInFlight
  }
  const reqId = ++logsWarmSeq
  const task = (async () => {
    try {
      const [coreRes, appRes] = await Promise.allSettled([api.getCoreLogs(), api.getAppLogs()])
      if (reqId !== logsWarmSeq) return
      const coreLines = coreRes.status === 'fulfilled' ? coreRes.value : cachedLogsSnapshot?.coreLines
      const appLines = appRes.status === 'fulfilled' ? appRes.value : cachedLogsSnapshot?.appLines
      if (coreLines !== undefined || appLines !== undefined) {
        cachedLogsSnapshot = {
          coreLines: coreLines ?? [],
          appLines: appLines ?? [],
          ts: Date.now()
        }
      }
    } finally {
      if (reqId === logsWarmSeq) logsWarmInFlight = null
    }
  })()
  logsWarmInFlight = task
  return task
}

export function resetPageWarmCaches(): void {
  appPickerSeq += 1
  appPickerInFlight = null
  cachedAppPicker = null
  trafficWarmSeq += 1
  trafficWarmInFlight = null
  trafficStatsCache.clear()
  rulesWarmSeq += 1
  rulesWarmInFlight = null
  cachedRulesRuntime = null
  sysConnSeq += 1
  sysConnInFlight = null
  cachedSystemConnections = null
  proxyPoolSeq += 1
  proxyPoolInFlight = null
  cachedProxyPool = null
  nodeMonitorSeq += 1
  nodeMonitorInFlight = null
  cachedNodeMonitor = null
  linkAggSeq += 1
  linkAggInFlight = null
  cachedLinkAggregation = null
  overlayMeshSeq += 1
  overlayMeshInFlight = null
  cachedOverlayMesh = null
  logsWarmSeq += 1
  logsWarmInFlight = null
  cachedLogsSnapshot = null
}

export function getCachedNodeMonitor(): NodeMonitorSnapshot | null {
  return cachedNodeMonitor?.data ?? null
}

export function setCachedNodeMonitor(snap: NodeMonitorSnapshot): void {
  nodeMonitorSeq += 1
  nodeMonitorInFlight = null
  cachedNodeMonitor = { data: snap, ts: Date.now() }
}

export async function warmNodeMonitor(force = false): Promise<void> {
  if (!force) {
    if (cachedNodeMonitor && Date.now() - cachedNodeMonitor.ts < PAGE_LIVE_TTL_MS) return
    if (nodeMonitorInFlight) return nodeMonitorInFlight
  }
  const reqId = ++nodeMonitorSeq
  const task = (async () => {
    try {
      const snap = await api.getNodeMonitorSnapshot()
      if (reqId === nodeMonitorSeq) {
        cachedNodeMonitor = { data: snap, ts: Date.now() }
      }
    } catch {
      // background warm fails silently
    } finally {
      if (reqId === nodeMonitorSeq) nodeMonitorInFlight = null
    }
  })()
  nodeMonitorInFlight = task
  return task
}

export function getCachedLinkAggregation(): LinkAggregationSnapshot | null {
  return cachedLinkAggregation?.data ?? null
}

export function setCachedLinkAggregation(snap: LinkAggregationSnapshot): void {
  linkAggSeq += 1
  linkAggInFlight = null
  cachedLinkAggregation = { data: snap, ts: Date.now() }
}

export async function warmLinkAggregation(force = false): Promise<void> {
  if (!force) {
    if (cachedLinkAggregation && Date.now() - cachedLinkAggregation.ts < PAGE_LIVE_TTL_MS) return
    if (linkAggInFlight) return linkAggInFlight
  }
  const reqId = ++linkAggSeq
  const task = (async () => {
    try {
      const snap = await api.getLinkAggregationSnapshot()
      if (reqId === linkAggSeq) {
        cachedLinkAggregation = { data: snap, ts: Date.now() }
      }
    } catch {
      // background warm fails silently
    } finally {
      if (reqId === linkAggSeq) linkAggInFlight = null
    }
  })()
  linkAggInFlight = task
  return task
}

export function getCachedOverlayMesh(): OverlayMeshSnapshot | null {
  return cachedOverlayMesh?.data ?? null
}

export function setCachedOverlayMesh(snap: OverlayMeshSnapshot): void {
  overlayMeshSeq += 1
  overlayMeshInFlight = null
  cachedOverlayMesh = { data: snap, ts: Date.now() }
}

export async function warmOverlayMesh(force = false): Promise<void> {
  if (!force) {
    if (cachedOverlayMesh && Date.now() - cachedOverlayMesh.ts < PAGE_LIVE_TTL_MS) return
    if (overlayMeshInFlight) return overlayMeshInFlight
  }
  const reqId = ++overlayMeshSeq
  const task = (async () => {
    try {
      const snap = await api.getOverlayMeshSnapshot()
      if (reqId === overlayMeshSeq) {
        cachedOverlayMesh = { data: snap, ts: Date.now() }
      }
    } catch {
      // background warm fails silently
    } finally {
      if (reqId === overlayMeshSeq) overlayMeshInFlight = null
    }
  })()
  overlayMeshInFlight = task
  return task
}

export type ProbeRoutePref = 'auto' | 'proxy' | 'direct'

export interface BaselineAuditSnapshot {
  audit: SixLayerAuditReport | null
  snapshots: RepairSnapshotMeta[]
  winDivert: WinDivertStatus | null
  uwpApps: UwpLoopbackApp[]
  uwpLoaded: boolean
  loading: boolean
  uwpLoading: boolean
  warmedAt: number
  uwpWarmedAt: number
  error: string | null
}

const AUDIT_TTL_MS = 60_000
const EGRESS_TTL_MS = 60_000
const ERROR_COOLDOWN_MS = 15_000

const auditListeners = new Set<(snap: BaselineAuditSnapshot) => void>()

let sharedAudit: BaselineAuditSnapshot = {
  audit: null,
  snapshots: [],
  winDivert: null,
  uwpApps: [],
  uwpLoaded: false,
  loading: false,
  uwpLoading: false,
  warmedAt: 0,
  uwpWarmedAt: 0,
  error: null
}

let auditSeq = 0
let auditInFlight: Promise<BaselineAuditSnapshot> | null = null
let auditLastAttemptAt = 0

let uwpSeq = 0
let uwpInFlight: Promise<UwpLoopbackApp[]> | null = null
let uwpLastAttemptAt = 0

let telemetrySeq = 0
let cachedTelemetry: { ts: number; data: LiveTelemetrySnapshot } | null = null
let telemetryInFlight: Promise<LiveTelemetrySnapshot | null> | null = null
let telemetryLastAttemptAt = 0

interface EgressCacheEntry {
  ts: number
  routeSignature: string
  data: EgressAiProbeReport
}

interface EgressInFlightEntry {
  sig: string
  promise: Promise<EgressAiProbeReport | null>
}

const egressCache: Record<ProbeRoutePref, EgressCacheEntry | undefined> = {
  auto: undefined,
  proxy: undefined,
  direct: undefined
}

const egressSeq: Record<ProbeRoutePref, number> = {
  auto: 0,
  proxy: 0,
  direct: 0
}

const egressInFlight: Record<ProbeRoutePref, EgressInFlightEntry | null> = {
  auto: null,
  proxy: null,
  direct: null
}

const egressLastAttempt: Record<ProbeRoutePref, { sig: string; ts: number } | undefined> = {
  auto: undefined,
  proxy: undefined,
  direct: undefined
}

function emitAudit(next: BaselineAuditSnapshot): void {
  sharedAudit = next
  for (const listener of auditListeners) {
    listener(next)
  }
}

export function getBaselineAuditSnapshot(): BaselineAuditSnapshot {
  return sharedAudit
}

export function subscribeBaselineAudit(
  listener: (snap: BaselineAuditSnapshot) => void
): () => void {
  auditListeners.add(listener)
  listener(sharedAudit)
  return () => {
    auditListeners.delete(listener)
  }
}

export async function warmBaselineAudit(force = false): Promise<BaselineAuditSnapshot> {
  const now = Date.now()
  if (!force) {
    if (sharedAudit.warmedAt > 0 && now - sharedAudit.warmedAt < AUDIT_TTL_MS) {
      return sharedAudit
    }
    if (auditInFlight) {
      return auditInFlight
    }
    if (sharedAudit.error && now - auditLastAttemptAt < ERROR_COOLDOWN_MS) {
      return sharedAudit
    }
  }

  const reqId = ++auditSeq
  auditLastAttemptAt = now
  emitAudit({
    ...sharedAudit,
    loading: true,
    error: force ? null : sharedAudit.error
  })

  const task = (async (): Promise<BaselineAuditSnapshot> => {
    try {
      const [audit, snapshots, winDivert] = await Promise.all([
        api.runSixLayerAudit(),
        api.listRepairSnapshots(),
        api.getWinDivertStatus()
      ])
      if (reqId !== auditSeq) {
        return sharedAudit
      }
      useAppStore.setState({ auditReport: audit, winDivert })
      const next: BaselineAuditSnapshot = {
        ...sharedAudit,
        audit,
        snapshots,
        winDivert,
        loading: false,
        warmedAt: Date.now(),
        error: null
      }
      emitAudit(next)
      return next
    } catch (e) {
      if (reqId !== auditSeq) {
        return sharedAudit
      }
      const next: BaselineAuditSnapshot = {
        ...sharedAudit,
        loading: false,
        error: String(e)
      }
      emitAudit(next)
      return next
    } finally {
      if (reqId === auditSeq) {
        auditInFlight = null
      }
    }
  })()

  auditInFlight = task
  return task
}

export async function warmUwpLoopbackApps(force = false): Promise<UwpLoopbackApp[]> {
  const now = Date.now()
  if (!force) {
    if (sharedAudit.uwpLoaded && sharedAudit.uwpWarmedAt > 0 && now - sharedAudit.uwpWarmedAt < AUDIT_TTL_MS) {
      return sharedAudit.uwpApps
    }
    if (uwpInFlight) {
      return uwpInFlight
    }
    if (uwpLastAttemptAt > 0 && now - uwpLastAttemptAt < ERROR_COOLDOWN_MS) {
      return sharedAudit.uwpApps
    }
  }

  const reqId = ++uwpSeq
  uwpLastAttemptAt = now
  emitAudit({ ...sharedAudit, uwpLoading: true })

  const task = (async (): Promise<UwpLoopbackApp[]> => {
    try {
      const list = await api.listUwpLoopback()
      if (reqId !== uwpSeq) {
        return sharedAudit.uwpApps
      }
      emitAudit({
        ...sharedAudit,
        uwpApps: list,
        uwpLoaded: true,
        uwpLoading: false,
        uwpWarmedAt: Date.now()
      })
      return list
    } catch (e) {
      if (reqId !== uwpSeq) {
        return sharedAudit.uwpApps
      }
      emitAudit({ ...sharedAudit, uwpLoading: false })
      if (force) {
        throw e
      }
      return sharedAudit.uwpApps
    } finally {
      if (reqId === uwpSeq) {
        uwpInFlight = null
      }
    }
  })()

  uwpInFlight = task
  return task
}

export function getCachedTelemetry(): LiveTelemetrySnapshot | null {
  return cachedTelemetry?.data ?? null
}

export function setCachedTelemetry(snap: LiveTelemetrySnapshot): void {
  telemetrySeq += 1
  telemetryInFlight = null
  cachedTelemetry = { ts: Date.now(), data: snap }
}

export async function warmLiveTelemetry(force = false): Promise<LiveTelemetrySnapshot | null> {
  const now = Date.now()
  if (!force) {
    if (cachedTelemetry && now - cachedTelemetry.ts < 5_000) {
      return cachedTelemetry.data
    }
    if (telemetryInFlight) {
      return telemetryInFlight
    }
    if (telemetryLastAttemptAt > 0 && now - telemetryLastAttemptAt < ERROR_COOLDOWN_MS) {
      return cachedTelemetry?.data ?? null
    }
  }

  const reqId = ++telemetrySeq
  telemetryLastAttemptAt = now
  const task = (async (): Promise<LiveTelemetrySnapshot | null> => {
    try {
      const snap = await api.getLiveTelemetry()
      if (reqId !== telemetrySeq) {
        return cachedTelemetry?.data ?? null
      }
      cachedTelemetry = { ts: Date.now(), data: snap }
      return snap
    } catch {
      return cachedTelemetry?.data ?? null
    } finally {
      if (reqId === telemetrySeq) {
        telemetryInFlight = null
      }
    }
  })()

  telemetryInFlight = task
  return task
}

export function getCachedEgressReport(
  pref: ProbeRoutePref,
  routeSignature: string
): EgressAiProbeReport | null {
  const entry = egressCache[pref]
  if (!entry) return null
  if (entry.routeSignature !== routeSignature) return null
  if (!entry.data.ip) return null
  if (Date.now() - entry.ts >= EGRESS_TTL_MS) return null
  return entry.data
}

export function setCachedEgressReport(
  pref: ProbeRoutePref,
  routeSignature: string,
  report: EgressAiProbeReport
): void {
  if (!report.ip) return
  egressCache[pref] = {
    ts: Date.now(),
    routeSignature,
    data: report
  }
}

export function invalidateEgressCache(prefs?: ProbeRoutePref[]): void {
  const list: ProbeRoutePref[] = prefs ?? ['auto', 'proxy', 'direct']
  for (const pref of list) {
    egressCache[pref] = undefined
    egressLastAttempt[pref] = undefined
    egressSeq[pref] += 1
    egressInFlight[pref] = null
  }
}

export async function warmEgressProbe(
  pref: ProbeRoutePref,
  routeSignature: string,
  force = false,
  throwOnError = force
): Promise<EgressAiProbeReport | null> {
  if (!force) {
    const cached = getCachedEgressReport(pref, routeSignature)
    if (cached) return cached
    const inFlight = egressInFlight[pref]
    if (inFlight && inFlight.sig === routeSignature) {
      return inFlight.promise
    }
    const last = egressLastAttempt[pref]
    if (
      !throwOnError &&
      last &&
      last.sig === routeSignature &&
      Date.now() - last.ts < ERROR_COOLDOWN_MS
    ) {
      return null
    }
  }

  const reqId = ++egressSeq[pref]
  egressLastAttempt[pref] = { sig: routeSignature, ts: Date.now() }

  const promise = (async (): Promise<EgressAiProbeReport | null> => {
    try {
      const viaProxy = pref !== 'direct'
      const report = await api.probeEgressAndAi(viaProxy, pref)
      if (reqId !== egressSeq[pref]) return null
      if (report.ip) {
        setCachedEgressReport(pref, routeSignature, report)
      }
      return report
    } catch (e) {
      if (reqId !== egressSeq[pref]) return null
      if (throwOnError) throw e
      return null
    } finally {
      if (reqId === egressSeq[pref]) {
        egressInFlight[pref] = null
      }
    }
  })()

  egressInFlight[pref] = { sig: routeSignature, promise }
  return promise
}

export function resetRuntimeWarmCacheForTests(): void {
  resetPageWarmCaches()
  auditSeq += 1
  auditInFlight = null
  auditLastAttemptAt = 0
  uwpSeq += 1
  uwpInFlight = null
  uwpLastAttemptAt = 0
  telemetrySeq += 1
  cachedTelemetry = null
  telemetryInFlight = null
  telemetryLastAttemptAt = 0
  sharedAudit = {
    audit: null,
    snapshots: [],
    winDivert: null,
    uwpApps: [],
    uwpLoaded: false,
    loading: false,
    uwpLoading: false,
    warmedAt: 0,
    uwpWarmedAt: 0,
    error: null
  }
  for (const pref of ['auto', 'proxy', 'direct'] as const) {
    egressCache[pref] = undefined
    egressSeq[pref] += 1
    egressInFlight[pref] = null
    egressLastAttempt[pref] = undefined
  }
  for (const listener of auditListeners) {
    listener(sharedAudit)
  }
}
