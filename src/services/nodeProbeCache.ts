import { api, isTauriEnv } from './api'
import type { ExitIpInfo, ProxyNodeDetail } from '../types/sparklex'

export interface NodeProbeCacheSnapshot {
  entries: Record<string, ExitIpInfo>
  probingNodes: Record<string, boolean>
  queuePending: number
}

const NON_PROBE_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'GLOBAL'
])
const GROUP_TYPES = new Set(['selector', 'urltest', 'fallback', 'loadbalance', 'relay'])

const listeners = new Set<(snap: NodeProbeCacheSnapshot) => void>()

let activeProfileId = ''
let cacheGeneration = 0
let hydratedProfileId: string | null = null
let entries: Record<string, ExitIpInfo> = {}
let probingNodes: Record<string, boolean> = {}
let nodeInvalidationSeq = new Map<string, number>()
let inFlightSingle = new Map<string, Promise<ExitIpInfo>>()
let probeQueue: Array<{ name: string; force: boolean }> = []
let queueActive = false

function snapshot(): NodeProbeCacheSnapshot {
  return {
    entries: { ...entries },
    probingNodes: { ...probingNodes },
    queuePending: probeQueue.length + (queueActive ? 1 : 0)
  }
}

function emit(): void {
  const snap = snapshot()
  for (const listener of listeners) {
    listener(snap)
  }
}

export function getNodeProbeGeneration(): number {
  return cacheGeneration
}

export function getNodeInvalidationSeq(nodeName: string): number {
  return nodeInvalidationSeq.get(nodeName.trim()) ?? 0
}

export function isProberEligibleNode(nodeName: string, detail?: ProxyNodeDetail | null): boolean {
  const clean = nodeName.trim()
  if (!clean || NON_PROBE_NAMES.has(clean.toUpperCase())) return false
  if (detail) {
    if (GROUP_TYPES.has((detail.proxyType || '').trim().toLowerCase())) return false
    if (detail.all && detail.all.length > 0) return false
  }
  return true
}

export function getNodeProbeSnapshot(): NodeProbeCacheSnapshot {
  return snapshot()
}

export function subscribeNodeProbeCache(
  listener: (snap: NodeProbeCacheSnapshot) => void
): () => void {
  listeners.add(listener)
  listener(snapshot())
  return () => {
    listeners.delete(listener)
  }
}

export function invalidateAllNodeProbeEntries(): void {
  cacheGeneration += 1
  hydratedProfileId = null
  entries = {}
  probingNodes = {}
  nodeInvalidationSeq.clear()
  inFlightSingle.clear()
  probeQueue = []
  queueActive = false
  emit()
}

export function setActiveNodeProbeProfile(profileId: string): void {
  const next = profileId || 'runtime'
  if (activeProfileId === next) return
  activeProfileId = next
  cacheGeneration += 1
  hydratedProfileId = null
  entries = {}
  probingNodes = {}
  nodeInvalidationSeq.clear()
  inFlightSingle.clear()
  probeQueue = []
  queueActive = false
  emit()
}

export async function hydrateCachedNodeIppure(syncWithBackend = false): Promise<void> {
  const profileKey = activeProfileId || 'runtime'
  if (!syncWithBackend && hydratedProfileId === profileKey) return
  const gen = cacheGeneration
  const startNodeSeqs = new Map(nodeInvalidationSeq)
  hydratedProfileId = profileKey
  try {
    const cached = await api.getCachedNodeIppure()
    if (gen !== cacheGeneration) return
    const isFreshNode = (name: string) =>
      (nodeInvalidationSeq.get(name) ?? 0) === (startNodeSeqs.get(name) ?? 0)
    if (syncWithBackend && isTauriEnv()) {
      // Drop stale frontend entries if backend cleared ippure_cache after profile/chain edits
      const nextEntries: Record<string, ExitIpInfo> = {}
      for (const [k, v] of Object.entries(cached)) {
        if (v && v.ip && isFreshNode(k)) nextEntries[k] = v
      }
      entries = nextEntries
      emit()
      return
    }
    let changed = false
    for (const [k, v] of Object.entries(cached)) {
      if (v && v.ip && !entries[k] && isFreshNode(k)) {
        entries[k] = v
        changed = true
      }
    }
    if (changed) emit()
  } catch {
    if (gen === cacheGeneration && hydratedProfileId === profileKey) {
      hydratedProfileId = null
    }
  }
}

export async function probeSingleNodeIppure(
  rawNodeName: string,
  force = false
): Promise<ExitIpInfo> {
  const nodeName = rawNodeName.trim()
  const existing = entries[nodeName]
  if (!force && existing && existing.ip) {
    return existing
  }
  const pending = inFlightSingle.get(nodeName)
  if (pending && !force) {
    return pending
  }

  const gen = cacheGeneration
  const startNodeSeq = nodeInvalidationSeq.get(nodeName) ?? 0
  probingNodes = { ...probingNodes, [nodeName]: true }
  emit()

  let task!: Promise<ExitIpInfo>
  task = (async (): Promise<ExitIpInfo> => {
    try {
      const res = await api.probeProxyNodeIppure(nodeName, force)
      const isFresh = (nodeInvalidationSeq.get(nodeName) ?? 0) === startNodeSeq
      if (gen === cacheGeneration && isFresh && inFlightSingle.get(nodeName) === task && res.ip) {
        entries = { ...entries, [nodeName]: res }
      }
      return res
    } finally {
      if (gen === cacheGeneration && inFlightSingle.get(nodeName) === task) {
        inFlightSingle.delete(nodeName)
        const nextProbing = { ...probingNodes }
        delete nextProbing[nodeName]
        probingNodes = nextProbing
        emit()
      }
    }
  })()

  inFlightSingle.set(nodeName, task)
  return task
}

function pumpQueue(gen: number): void {
  if (queueActive || gen !== cacheGeneration) return
  const next = probeQueue.shift()
  if (!next) {
    emit()
    return
  }
  queueActive = true
  emit()
  void probeSingleNodeIppure(next.name, next.force)
    .catch(() => undefined)
    .finally(() => {
      if (gen !== cacheGeneration) return
      queueActive = false
      pumpQueue(gen)
    })
}

export function enqueueNodeIppureProbes(nodeNames: string[], force = false): void {
  const gen = cacheGeneration
  const byName = new Map(probeQueue.map((item) => [item.name, item]))
  let changed = false
  for (const raw of nodeNames) {
    const name = raw.trim()
    if (!name || NON_PROBE_NAMES.has(name.toUpperCase())) continue
    if (!force && entries[name]?.ip) continue
    const queued = byName.get(name)
    if (queued) {
      if (force && !queued.force) {
        queued.force = true
        changed = true
      }
      continue
    }
    if (!force && probingNodes[name]) continue
    const item = { name, force }
    byName.set(name, item)
    probeQueue.push(item)
    changed = true
  }
  if (changed) {
    pumpQueue(gen)
  }
}

export function invalidateNodeProbeEntries(nodeNames: Iterable<string>): void {
  let changed = false
  const nextEntries = { ...entries }
  const nextProbing = { ...probingNodes }
  const dropSet = new Set<string>()
  for (const raw of nodeNames) {
    const name = raw.trim()
    if (!name) continue
    dropSet.add(name)
    nodeInvalidationSeq.set(name, (nodeInvalidationSeq.get(name) ?? 0) + 1)
    if (Object.prototype.hasOwnProperty.call(nextEntries, name)) {
      delete nextEntries[name]
      changed = true
    }
    if (Object.prototype.hasOwnProperty.call(nextProbing, name)) {
      delete nextProbing[name]
      changed = true
    }
    if (inFlightSingle.delete(name)) {
      changed = true
    }
  }
  if (dropSet.size > 0) {
    const nextQueue = probeQueue.filter((item) => !dropSet.has(item.name))
    if (nextQueue.length !== probeQueue.length) {
      probeQueue = nextQueue
      changed = true
    }
  }
  if (changed) {
    entries = nextEntries
    probingNodes = nextProbing
    emit()
  }
}

export function resetNodeProbeCacheForTests(): void {
  activeProfileId = ''
  cacheGeneration += 1
  hydratedProfileId = null
  entries = {}
  probingNodes = {}
  nodeInvalidationSeq.clear()
  inFlightSingle.clear()
  probeQueue = []
  queueActive = false
  emit()
}
