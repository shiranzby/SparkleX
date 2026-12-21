import { api } from './api'
import type {
  AppSettings,
  ChainedProxyRule,
  ConnectivityTargetResult,
  CoreStatus,
  ExitIpInfo,
  ProfileStore,
  ProxiesSnapshot,
  UserRuleOverride
} from '../types/sparklex'

export interface ExitMatrixSnapshot {
  signature: string
  exitProxy: ExitIpInfo | null
  exitDirect: ExitIpInfo | null
  matrixProxy: ConnectivityTargetResult[]
  matrixDirect: ConnectivityTargetResult[]
  probing: boolean
  trigger: 'auto' | 'manual' | null
  updatedAtMs: number
  error: string | null
  cancelled?: boolean
}

let exitMatrixReqSeq = 0
const exitMatrixListeners = new Set<(snap: ExitMatrixSnapshot) => void>()

let sharedExitMatrix: ExitMatrixSnapshot = {
  signature: '',
  exitProxy: null,
  exitDirect: null,
  matrixProxy: [],
  matrixDirect: [],
  probing: false,
  trigger: null,
  updatedAtMs: 0,
  error: null
}

function emitExitMatrix(next: ExitMatrixSnapshot): void {
  sharedExitMatrix = next
  for (const listener of exitMatrixListeners) {
    listener(next)
  }
}

export function getExitMatrixSnapshot(): ExitMatrixSnapshot {
  return sharedExitMatrix
}

export function subscribeExitMatrix(listener: (snap: ExitMatrixSnapshot) => void): () => void {
  exitMatrixListeners.add(listener)
  listener(sharedExitMatrix)
  return () => {
    exitMatrixListeners.delete(listener)
  }
}

function customProbeSig(settings: AppSettings | null) {
  return (settings?.advanced?.customServiceProbes ?? []).map((p) => [
    p.id,
    p.name,
    p.url,
    p.iconUrl ?? ''
  ])
}

function buildRoutingSignatureBase(params: {
  coreStatus: CoreStatus | null
  settings: AppSettings | null
  profiles: ProfileStore
  proxies: ProxiesSnapshot
  chains?: ChainedProxyRule[]
  userRules?: UserRuleOverride[]
}) {
  const { coreStatus, settings, profiles, proxies, chains, userRules } = params
  const selectorPairs: Array<[string, string]> = (proxies.groups ?? [])
    .filter((g) => {
      const t = g.groupType.toLowerCase()
      return t === 'selector' || t === 'urltest' || t === 'fallback'
    })
    .map((g) => [g.name, g.now] as [string, string])
    .sort((a, b) => a[0].localeCompare(b[0]))
  const activeProfile = (profiles.profiles ?? []).find((p) => p.id === profiles.activeId)
  const globalNow = settings?.proxyMode === 'global' ? (proxies.nodes?.['GLOBAL']?.now ?? '') : ''
  const enabledChains = chains
    ? chains
        .filter((c) => c.enabled)
        .map((c) => [c.id, c.name, c.landingNode, c.dialerProxy])
        .sort((a, b) => a[0].localeCompare(b[0]))
    : null
  const enabledUserRules = userRules
    ? userRules
        .filter((r) => r.enabled)
        .map((r) => [r.id, r.ruleType, r.payload, r.target, Boolean(r.noResolve)] as [string, string, string, string, boolean])
        .sort((a, b) => a[0].localeCompare(b[0]))
    : null
  return {
    core: Boolean(coreStatus?.running),
    mode: settings?.proxyMode ?? 'rule',
    port: settings?.mixedPort ?? 17890,
    sys: Boolean(settings?.systemProxyEnabled),
    tun: Boolean(settings?.tunEnabled),
    dns: settings?.dnsEnhancedMode ?? 'redir-host',
    ipv6: Boolean(settings?.advanced?.ipv6),
    prof: profiles.activeId ?? '',
    profAt: activeProfile?.updatedAt ?? '',
    groups: selectorPairs,
    globalNow,
    chains: enabledChains,
    userRules: enabledUserRules
  }
}

/** Builds a collision-free, order-stable signature covering core/mode/port/profile/selector/probe state. */
export function buildExitMatrixSignature(params: {
  coreStatus: CoreStatus | null
  settings: AppSettings | null
  profiles: ProfileStore
  proxies: ProxiesSnapshot
  chains?: ChainedProxyRule[]
  userRules?: UserRuleOverride[]
}): string {
  const { settings } = params
  return JSON.stringify({
    ...buildRoutingSignatureBase(params),
    toolboxProbes: settings?.advanced?.toolboxProbeIds ?? null,
    customProbes: customProbeSig(settings)
  })
}

export function buildEgressProbeSignature(params: {
  coreStatus: CoreStatus | null
  settings: AppSettings | null
  profiles: ProfileStore
  proxies: ProxiesSnapshot
  chains?: ChainedProxyRule[]
  userRules?: UserRuleOverride[]
}): string {
  const { settings } = params
  return JSON.stringify({
    ...buildRoutingSignatureBase(params),
    dashboardProbes: settings?.advanced?.dashboardProbeIds ?? null,
    customProbes: customProbeSig(settings)
  })
}

export function invalidateExitMatrixCache(): void {
  exitMatrixReqSeq += 1
  emitExitMatrix({
    signature: '',
    exitProxy: null,
    exitDirect: null,
    matrixProxy: [],
    matrixDirect: [],
    probing: false,
    trigger: null,
    updatedAtMs: 0,
    error: null
  })
}

export function resetToolboxMatrixCacheForTests(): void {
  exitMatrixReqSeq += 1
  sharedExitMatrix = {
    signature: '',
    exitProxy: null,
    exitDirect: null,
    matrixProxy: [],
    matrixDirect: [],
    probing: false,
    trigger: null,
    updatedAtMs: 0,
    error: null
  }
}

export async function warmToolboxExitMatrix(
  signature: string,
  force = false
): Promise<ExitMatrixSnapshot> {
  if (
    !force &&
    sharedExitMatrix.signature === signature &&
    (sharedExitMatrix.probing ||
      sharedExitMatrix.matrixProxy.length > 0 ||
      sharedExitMatrix.exitProxy !== null ||
      sharedExitMatrix.error !== null)
  ) {
    return sharedExitMatrix
  }

  const sameSignature = sharedExitMatrix.signature === signature
  const reqId = ++exitMatrixReqSeq
  emitExitMatrix({
    signature,
    exitProxy: sameSignature ? sharedExitMatrix.exitProxy : null,
    exitDirect: sameSignature ? sharedExitMatrix.exitDirect : null,
    matrixProxy: sameSignature ? sharedExitMatrix.matrixProxy : [],
    matrixDirect: sameSignature ? sharedExitMatrix.matrixDirect : [],
    probing: true,
    trigger: force ? 'manual' : 'auto',
    updatedAtMs: sameSignature ? sharedExitMatrix.updatedAtMs : 0,
    error: null
  })

  try {
    const [ep, ed, mp, md] = await Promise.all([
      api.checkExitIp(true),
      api.checkExitIp(false),
      api.runConnectivityMatrix(true),
      api.runConnectivityMatrix(false)
    ])
    if (reqId !== exitMatrixReqSeq) {
      return { ...sharedExitMatrix, cancelled: true }
    }
    const done: ExitMatrixSnapshot = {
      signature,
      exitProxy: ep,
      exitDirect: ed,
      matrixProxy: mp,
      matrixDirect: md,
      probing: false,
      trigger: null,
      updatedAtMs: Date.now(),
      error: null
    }
    emitExitMatrix(done)
    return done
  } catch (e) {
    if (reqId !== exitMatrixReqSeq) {
      return { ...sharedExitMatrix, cancelled: true }
    }
    const failed: ExitMatrixSnapshot = {
      signature,
      exitProxy: sameSignature ? sharedExitMatrix.exitProxy : null,
      exitDirect: sameSignature ? sharedExitMatrix.exitDirect : null,
      matrixProxy: sameSignature ? sharedExitMatrix.matrixProxy : [],
      matrixDirect: sameSignature ? sharedExitMatrix.matrixDirect : [],
      probing: false,
      trigger: null,
      updatedAtMs: sameSignature ? sharedExitMatrix.updatedAtMs : 0,
      error: String(e)
    }
    emitExitMatrix(failed)
    return failed
  }
}
