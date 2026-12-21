import type { ProxyGroupView, ProxyNodeDetail } from '../types/sparklex'

const INFO_GROUP_NAME_RE =
  /(账号信息|账户信息|订阅信息|套餐信息|剩余流量|流量信息|到期时间|机场信息|account\s*info|subscription\s*info)/i

const INFO_MEMBER_LABEL_RE =
  /(剩余|到期|过期|重置|更新于|套餐|官网|流量|expire|traffic|remaining)/i

const PREFERRED_GROUP_NAME_RE = /^(节点选择|默认代理|主代理|手动选择|proxy|select)$/i

const BUILTIN_DIRECT_LIKE = new Set(['DIRECT', 'REJECT', 'PASS', 'COMPATIBLE', 'REJECT-DROP'])

const NON_ROUTABLE_PROXY_TYPES = new Set(['direct', 'reject', 'compatible', 'reject-drop'])

export function isInfoOnlyProxyGroup(
  group: ProxyGroupView,
  nodes: Record<string, ProxyNodeDetail>
): boolean {
  if (INFO_GROUP_NAME_RE.test(group.name.trim())) {
    return true
  }
  if (!group.all || group.all.length === 0) {
    return false
  }
  const nonBuiltins = group.all.filter(
    (member) => !BUILTIN_DIRECT_LIKE.has(member.trim().toUpperCase())
  )
  if (nonBuiltins.length === 0) {
    return true
  }
  return nonBuiltins.every((member) => {
    if (INFO_MEMBER_LABEL_RE.test(member)) return true
    const ptype = nodes[member]?.proxyType?.trim().toLowerCase()
    return Boolean(ptype && NON_ROUTABLE_PROXY_TYPES.has(ptype))
  })
}

export function orderQuickSwitchGroups(
  groups: ProxyGroupView[],
  nodes: Record<string, ProxyNodeDetail>
): ProxyGroupView[] {
  const routable: ProxyGroupView[] = []
  const infoOnly: ProxyGroupView[] = []
  for (const g of groups) {
    if (isInfoOnlyProxyGroup(g, nodes)) {
      infoOnly.push(g)
    } else {
      routable.push(g)
    }
  }
  return [...routable, ...infoOnly]
}

export function pickPrimaryProxyGroup(
  groups: ProxyGroupView[],
  nodes: Record<string, ProxyNodeDetail>,
  preferredName?: string | null,
  globalGroup?: ProxyGroupView | null
): ProxyGroupView | null {
  const visible = groups.filter((g) => !g.hidden && g.name !== 'GLOBAL')
  const trimmedPref = preferredName?.trim()

  if (trimmedPref) {
    if (globalGroup && trimmedPref === globalGroup.name) {
      return globalGroup
    }
    const explicit = visible.find((g) => g.name === trimmedPref)
    if (explicit) return explicit
  }

  if (globalGroup) {
    return globalGroup
  }

  const routable = visible.filter((g) => !isInfoOnlyProxyGroup(g, nodes))
  const routableSelectors = routable.filter((g) => g.groupType.toLowerCase() === 'selector')

  const preferredNamed = routableSelectors.find((g) =>
    PREFERRED_GROUP_NAME_RE.test(g.name.trim())
  )
  if (preferredNamed) return preferredNamed
  if (routableSelectors.length > 0) return routableSelectors[0]
  if (routable.length > 0) return routable[0]

  const anySelector = visible.find((g) => g.groupType.toLowerCase() === 'selector')
  return anySelector ?? visible[0] ?? null
}

export function collectTransitiveDependentNodes(
  nodes: Record<string, ProxyNodeDetail>,
  groups: ProxyGroupView[],
  rootGroup: string
): Set<string> {
  const cleanRoot = rootGroup.trim()
  const out = new Set<string>()
  if (!cleanRoot) return out
  const queue: string[] = [cleanRoot]
  out.add(cleanRoot)
  while (queue.length > 0) {
    const curr = queue.shift()!
    for (const [nodeName, detail] of Object.entries(nodes)) {
      if (detail.dialerProxy?.trim() === curr && !out.has(nodeName)) {
        out.add(nodeName)
        queue.push(nodeName)
      }
    }
    for (const g of groups) {
      if (g.name === 'GLOBAL') continue
      if (g.all.includes(curr) && !out.has(g.name)) {
        out.add(g.name)
        queue.push(g.name)
      }
    }
  }
  return out
}
