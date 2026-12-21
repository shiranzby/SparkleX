import type {
  AppProxyRule,
  ChainedProxyRule,
  ProxiesSnapshot,
  ProxyGroupView,
  RouteTarget
} from '../types/sparklex'

function fnv1aHex64(input: string): string {
  const bytes = new TextEncoder().encode(input)
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

export function normalizeWindowsPath(path?: string | null): string {
  return (path ?? '').trim().replace(/\//g, '\\').toLowerCase()
}

/**
 * Generates an ASCII-only, deterministic, collision-free rule ID from process
 * identity (`exePath` when known, otherwise `processName`), safe for non-ASCII
 * / Chinese process names and multi-path binaries sharing the same filename.
 */
export function buildDeterministicAppRuleId(processName: string, exePath?: string | null): string {
  const cleanPath = normalizeWindowsPath(exePath)
  const cleanProc = processName.trim().toLowerCase()
  const identity = cleanPath ? `path:${cleanPath}` : `name:${cleanProc}`
  const hash = fnv1aHex64(identity)
  const asciiSlug = cleanProc
    .replace(/\.exe$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return asciiSlug ? `app-${asciiSlug}-${hash}` : `app-${hash}`
}

export function findReusableAppRule(
  rules: AppProxyRule[],
  processName: string,
  exePath?: string | null
): AppProxyRule | null {
  const deterministicId = buildDeterministicAppRuleId(processName, exePath)
  const byId = rules.find((r) => r.id === deterministicId)
  if (byId) return byId

  const normPath = normalizeWindowsPath(exePath)
  if (normPath) {
    const byPath = rules.find((r) => normalizeWindowsPath(r.exePath) === normPath)
    if (byPath) return byPath
    return null
  }

  const normProc = processName.trim().toLowerCase()
  if (!normProc) return null
  return (
    rules.find(
      (r) => !normalizeWindowsPath(r.exePath) && r.matchValue.trim().toLowerCase() === normProc
    ) ?? null
  )
}

function pickMostSpecificGroup(
  candidates: ProxyGroupView[],
  groupsInChain: ProxyGroupView[]
): ProxyGroupView | null {
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]
  // Prefer a group that is itself referenced inside another group in the chain (innermost selector)
  const childGroup = candidates.find((g) =>
    groupsInChain.some((other) => other.name !== g.name && other.all.includes(g.name))
  )
  return childGroup ?? candidates[0]
}

/**
 * Resolves a Mihomo `ConnectionItem.chains` array into the exact `RouteTarget`
 * using `proxies.groups`, `proxies.nodes`, and configured `ChainedProxyRule`s.
 * Works regardless of chain direction, nested proxy groups, or dialer-proxy hops.
 */
export function resolveRouteTargetFromChains(
  chains: string[],
  proxies: ProxiesSnapshot,
  customChains: ChainedProxyRule[] = []
): RouteTarget {
  const items = chains.map((s) => s.trim()).filter(Boolean)
  if (items.length === 0 || items.every((x) => x === 'DIRECT')) {
    return { kind: 'direct' }
  }
  if (items.every((x) => x === 'REJECT')) {
    return { kind: 'reject' }
  }

  const groupByName = new Map<string, ProxyGroupView>(proxies.groups.map((g) => [g.name, g]))
  const enabledChainByName = new Map<string, ChainedProxyRule>(
    customChains.filter((c) => c.enabled).map((c) => [c.name, c])
  )

  const groupsInChain: ProxyGroupView[] = []
  const nonGroupItems: string[] = []
  for (const item of items) {
    if (item === 'DIRECT' || item === 'REJECT') continue
    const g = groupByName.get(item)
    if (g) groupsInChain.push(g)
    else nonGroupItems.push(item)
  }

  // Exclude nodes that only appear in the chain as a `dialerProxy` hop for another node in the chain
  const usedAsDialer = new Set<string>()
  for (const item of nonGroupItems) {
    const dialer = proxies.nodes[item]?.dialerProxy?.trim()
    if (dialer && nonGroupItems.includes(dialer)) {
      usedAsDialer.add(dialer)
    }
    const chainRule = enabledChainByName.get(item)
    if (chainRule && nonGroupItems.includes(chainRule.dialerProxy)) {
      usedAsDialer.add(chainRule.dialerProxy)
    }
  }

  const filteredLeafs = nonGroupItems.filter((x) => !usedAsDialer.has(x))
  const leafCandidates = filteredLeafs.length > 0 ? filteredLeafs : nonGroupItems

  for (const node of leafCandidates) {
    const matchingChainGroups = groupsInChain.filter((g) => g.all.includes(node))
    const pickedChainGroup = pickMostSpecificGroup(matchingChainGroups, groupsInChain)
    if (pickedChainGroup) {
      return { kind: 'proxyNode', group: pickedChainGroup.name, node }
    }

    const enabledChain = enabledChainByName.get(node)
    if (enabledChain && groupsInChain.length === 0) {
      return { kind: 'chainedProxy', chainId: enabledChain.id }
    }

    const allContaining = proxies.groups.filter((g) => g.all.includes(node))
    const preferredContaining =
      allContaining.filter((g) => !g.hidden && g.now === node).length > 0
        ? allContaining.filter((g) => !g.hidden && g.now === node)
        : allContaining.filter((g) => !g.hidden)
    const pickedGlobal = pickMostSpecificGroup(
      preferredContaining.length > 0 ? preferredContaining : allContaining,
      proxies.groups
    )
    if (pickedGlobal) {
      return { kind: 'proxyNode', group: pickedGlobal.name, node }
    }

    if (enabledChain) {
      return { kind: 'chainedProxy', chainId: enabledChain.id }
    }
  }

  const specificGroup = pickMostSpecificGroup(groupsInChain, groupsInChain)
  if (specificGroup) {
    return { kind: 'proxyGroup', group: specificGroup.name }
  }

  const fallbackNode = leafCandidates[0]
  if (fallbackNode) {
    const fallbackGroup = proxies.groups[0]?.name || 'PROXY'
    return { kind: 'proxyNode', group: fallbackGroup, node: fallbackNode }
  }

  return { kind: 'proxyGroup', group: proxies.groups[0]?.name || 'PROXY' }
}

export interface ChainCandidateInput {
  id?: string
  name: string
  landingNode: string
  dialerProxy: string
  enabled: boolean
}

/**
 * Identifies synthesized custom chain node names currently injected into `proxies.nodes`
 * so native nodes (even if sharing the raw chain name before `⛓ ` prefixing) remain distinguishable.
 */
export function getSynthesizedChainNodeNames(
  proxies: ProxiesSnapshot,
  chains: ChainedProxyRule[]
): Set<string> {
  const synthesized = new Set<string>()
  const chainGroup = proxies.groups.find((g) => g.name === '⛓ 链式代理')
  const chainGroupSet = new Set(chainGroup?.all ?? [])

  const enabledCountByCname = new Map<string, number>()
  for (const c of chains) {
    if (!c.enabled) continue
    const cname = c.name.trim()
    if (!cname) continue
    enabledCountByCname.set(cname, (enabledCountByCname.get(cname) ?? 0) + 1)
  }

  for (const c of chains) {
    const cname = c.name.trim()
    if (!cname) continue
    const prefixed = `⛓ ${cname}`
    const prefixedNode = proxies.nodes[prefixed]
    if (
      prefixedNode &&
      prefixedNode.all.length === 0 &&
      (chainGroupSet.has(prefixed) ||
        (!chainGroup && c.enabled && (prefixedNode.dialerProxy?.trim() || '') === c.dialerProxy.trim()))
    ) {
      synthesized.add(prefixed)
    }
    const directNode = proxies.nodes[cname]
    if (
      directNode &&
      directNode.all.length === 0 &&
      (chainGroupSet.has(cname) ||
        (!chainGroup &&
          c.enabled &&
          (!prefixedNode || (enabledCountByCname.get(cname) ?? 0) >= 2) &&
          (directNode.dialerProxy?.trim() || '') === c.dialerProxy.trim()))
    ) {
      synthesized.add(cname)
    }
  }

  return synthesized
}

/**
 * Validates a custom chained proxy rule against existing chains, subscription
 * `dialerProxy` edges, and proxy groups to detect self-loops and transitive cycles.
 * Returns null if valid, or a user-facing Chinese error message on failure.
 */
export function validateChainRuleCandidate(
  candidate: ChainCandidateInput,
  existingChains: ChainedProxyRule[],
  proxies: ProxiesSnapshot
): string | null {
  const name = candidate.name.trim()
  const landing = candidate.landingNode.trim()
  const dialer = candidate.dialerProxy.trim()

  if (!name || !landing || !dialer) {
    return '请填写链式名称、前置跳板和落地节点'
  }
  if (landing === dialer) {
    return `落地节点与前置跳板不能相同（${landing}）`
  }
  if (name === dialer) {
    return `检测到链式自循环：新节点「${name}」不能将自身作为前置跳板`
  }

  const synthesizedNames = getSynthesizedChainNodeNames(proxies, existingChains)
  if (synthesizedNames.has(landing)) {
    return `落地节点「${landing}」属于自定义合成链式节点，请选择原订阅节点`
  }
  if (!candidate.enabled) {
    return null
  }

  const adj = new Map<string, string[]>()
  const addEdge = (from: string, to: string) => {
    const list = adj.get(from) ?? []
    if (!list.includes(to)) list.push(to)
    adj.set(from, list)
  }

  // Strip already-synthesized custom chain nodes and stale `⛓ 链式代理` edges
  // before reconstructing the graph from `mergedChains` (avoids false `⛓ ` rename collisions).
  const existingNames = new Set<string>()
  for (const node of Object.values(proxies.nodes)) {
    if (node.all.length === 0 && !synthesizedNames.has(node.name)) {
      existingNames.add(node.name)
      if (node.dialerProxy?.trim()) {
        addEdge(node.name, node.dialerProxy.trim())
      }
    }
  }
  for (const group of proxies.groups) {
    for (const member of group.all) {
      if (synthesizedNames.has(member)) continue
      addEdge(group.name, member)
    }
  }

  const mergedChains: ChainCandidateInput[] = existingChains.map((c) => ({
    id: c.id,
    name: c.name,
    landingNode: c.landingNode,
    dialerProxy: c.dialerProxy,
    enabled: c.enabled
  }))
  const replaceIdx =
    candidate.id !== undefined ? mergedChains.findIndex((c) => c.id === candidate.id) : -1
  if (replaceIdx >= 0) {
    mergedChains[replaceIdx] = candidate
  } else {
    mergedChains.push(candidate)
  }

  for (const c of mergedChains) {
    if (!c.enabled) continue
    const cname = c.name.trim()
    const cdialer = c.dialerProxy.trim()
    const finalName = existingNames.has(cname) ? `⛓ ${cname}` : cname
    if (finalName === cdialer) {
      return `检测到链式自循环：${finalName} → ${cdialer}`
    }
    existingNames.add(finalName)
    addEdge(finalName, cdialer)
    addEdge('⛓ 链式代理', finalName)
  }

  // 3-color DFS cycle detection
  const marks = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []

  const dfs = (u: string): string[] | null => {
    marks.set(u, 'visiting')
    stack.push(u)
    for (const v of adj.get(u) ?? []) {
      const m = marks.get(v)
      if (m === 'visiting') {
        const idx = stack.indexOf(v)
        return [...stack.slice(Math.max(0, idx)), v]
      }
      if (!m) {
        const found = dfs(v)
        if (found) return found
      }
    }
    stack.pop()
    marks.set(u, 'done')
    return null
  }

  for (const key of adj.keys()) {
    if (!marks.has(key)) {
      const cycle = dfs(key)
      if (cycle) {
        return `检测到链式代理环路: ${cycle.join(' → ')}`
      }
    }
  }

  return null
}

export interface RouteTargetHealth {
  healthy: boolean
  reason?: string
}

/**
 * Checks whether a persisted `AppProxyRule` `RouteTarget` still resolves to an active
 * proxy group, concrete node, or enabled custom chain in the current snapshot.
 */
export function inspectRouteTargetHealth(
  target: RouteTarget,
  proxies: ProxiesSnapshot,
  chains: ChainedProxyRule[]
): RouteTargetHealth {
  if (target.kind === 'direct' || target.kind === 'reject' || target.kind === 'followRules') {
    return { healthy: true }
  }
  const hasSnapshot = proxies.groups.length > 0 || Object.keys(proxies.nodes).length > 0
  const hasNode = (name: string) => Object.prototype.hasOwnProperty.call(proxies.nodes, name)
  if (target.kind === 'chainedProxy') {
    const chain = chains.find((c) => c.id === target.chainId)
    if (!chain) return { healthy: false, reason: '引用的链式代理已删除' }
    if (!chain.enabled) return { healthy: false, reason: `链式代理「${chain.name}」已停用` }
    if (hasSnapshot) {
      const landing = chain.landingNode.trim()
      const dialer = chain.dialerProxy.trim()
      const landingOk =
        Boolean(landing) && hasNode(landing) && proxies.nodes[landing].all.length === 0
      const dialerOk =
        Boolean(dialer) && (hasNode(dialer) || proxies.groups.some((g) => g.name === dialer))
      if (!landingOk || !dialerOk) {
        return { healthy: false, reason: `链式代理「${chain.name}」的节点在当前订阅中已失效` }
      }
    }
    return { healthy: true }
  }
  if (!hasSnapshot) {
    return { healthy: true }
  }
  if (target.kind === 'proxyGroup') {
    const exists = proxies.groups.some((g) => g.name === target.group)
    return exists
      ? { healthy: true }
      : { healthy: false, reason: `策略组「${target.group}」已不存在` }
  }
  const group = proxies.groups.find((g) => g.name === target.group)
  if (group && group.all.includes(target.node)) {
    return { healthy: true }
  }
  if (hasNode(target.node)) {
    return { healthy: true }
  }
  return {
    healthy: false,
    reason: `节点「${target.node}」在当前订阅中已失效`
  }
}


