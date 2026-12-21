import { AlertTriangle, ArrowRight, Ban, Globe, Link2, RotateCcw, ShieldCheck } from 'lucide-react'
import { useMemo } from 'react'
import type { ChainedProxyRule, ProxiesSnapshot, RouteTarget } from '../types/sparklex'
import { CSelect, type CSelectOption } from './CSelect'

interface CascadeRoutePickerProps {
  value: RouteTarget
  onChange: (next: RouteTarget) => void
  proxies: ProxiesSnapshot
  chains: ChainedProxyRule[]
}

const ACTION_DIRECT = '__direct__'
const ACTION_FOLLOW = '__follow__'
const ACTION_REJECT = '__reject__'
const ACTION_CHAIN_PREFIX = '__chain__:'
const GROUP_FOLLOW_CURRENT = '__group_now__'

export type RouteTargetHealth =
  | { valid: true }
  | {
      valid: false
      reason: string
      fallback: RouteTarget
      fallbackLabel: string
    }

export function inspectRouteTargetHealth(
  value: RouteTarget,
  proxies: ProxiesSnapshot,
  chains: ChainedProxyRule[]
): RouteTargetHealth {
  const firstVisibleGroup = proxies.groups.find((g) => !g.hidden)?.name ?? proxies.groups[0]?.name
  const defaultFallback: RouteTarget = firstVisibleGroup
    ? { kind: 'proxyGroup', group: firstVisibleGroup }
    : { kind: 'direct' }
  const defaultFallbackLabel = firstVisibleGroup
    ? `回退至策略组「${firstVisibleGroup}」`
    : '回退至直连 (DIRECT)'

  if (value.kind === 'chainedProxy') {
    const found = chains.find((c) => c.id === value.chainId)
    if (!found) {
      return {
        valid: false,
        reason: `引用的链式代理已不存在（ID: ${value.chainId}）`,
        fallback: defaultFallback,
        fallbackLabel: defaultFallbackLabel
      }
    }
    if (!found.enabled) {
      return {
        valid: false,
        reason: `引用的链式代理「${found.name}」当前已停用`,
        fallback: defaultFallback,
        fallbackLabel: defaultFallbackLabel
      }
    }
    return { valid: true }
  }

  if (value.kind === 'proxyGroup') {
    if (proxies.groups.length === 0) return { valid: true }
    const g = proxies.groups.find((x) => x.name === value.group)
    if (!g) {
      return {
        valid: false,
        reason: `代理组「${value.group}」在当前订阅中不存在`,
        fallback: defaultFallback,
        fallbackLabel: defaultFallbackLabel
      }
    }
    return { valid: true }
  }

  if (value.kind === 'proxyNode') {
    if (proxies.groups.length === 0) return { valid: true }
    const g = proxies.groups.find((x) => x.name === value.group)
    if (!g) {
      return {
        valid: false,
        reason: `代理组「${value.group}」在当前订阅中不存在，原锁定节点「${value.node}」不可达`,
        fallback: defaultFallback,
        fallbackLabel: defaultFallbackLabel
      }
    }
    const inGroup = g.all.includes(value.node)
    if (!inGroup) {
      return {
        valid: false,
        reason: `锁定节点「${value.node}」已从策略组「${value.group}」移除`,
        fallback: { kind: 'proxyGroup', group: g.name },
        fallbackLabel: `回退跟随「${g.name}」当前节点`
      }
    }
    return { valid: true }
  }

  return { valid: true }
}

export function formatRouteTargetSummary(target: RouteTarget, chains: ChainedProxyRule[]): string {
  switch (target.kind) {
    case 'direct':
      return '直连 (DIRECT)'
    case 'reject':
      return '拦截拒绝 (REJECT)'
    case 'followRules':
      return '跟随订阅规则'
    case 'proxyGroup':
      return `策略组 · ${target.group}（跟随当前）`
    case 'proxyNode':
      return `锁定节点 · ${target.node}（${target.group}）`
    case 'chainedProxy': {
      const c = chains.find((x) => x.id === target.chainId)
      return c ? `⛓ ${c.name}` : `⛓ 链式代理`
    }
  }
}

export function CascadeRoutePicker({ value, onChange, proxies, chains }: CascadeRoutePickerProps) {
  const health = useMemo(
    () => inspectRouteTargetHealth(value, proxies, chains),
    [value, proxies, chains]
  )

  const stage1Value = useMemo(() => {
    switch (value.kind) {
      case 'direct':
        return ACTION_DIRECT
      case 'followRules':
        return ACTION_FOLLOW
      case 'reject':
        return ACTION_REJECT
      case 'chainedProxy':
        return `${ACTION_CHAIN_PREFIX}${value.chainId}`
      case 'proxyGroup':
      case 'proxyNode':
        return value.group
    }
  }, [value])

  const stage1Options: CSelectOption[] = useMemo(() => {
    const base: CSelectOption[] = [
      { value: ACTION_DIRECT, label: '直连出口 (DIRECT)', badge: '直连' },
      { value: ACTION_FOLLOW, label: '跟随订阅规则', badge: '规则' },
      { value: ACTION_REJECT, label: '拦截阻止 (REJECT)', badge: '拦截' }
    ]

    for (const c of chains.filter((x) => x.enabled)) {
      base.push({
        value: `${ACTION_CHAIN_PREFIX}${c.id}`,
        label: `⛓ ${c.name}`,
        badge: '链式',
        hint: `${c.dialerProxy} → ${c.landingNode}`
      })
    }

    for (const g of proxies.groups.filter((x) => !x.hidden)) {
      base.push({
        value: g.name,
        label: g.name,
        badge: `${g.all.length} 节点`,
        hint: `当前: ${g.now || '-'}`
      })
    }

    if (
      (value.kind === 'proxyGroup' || value.kind === 'proxyNode') &&
      !base.some((o) => o.value === value.group)
    ) {
      base.push({
        value: value.group,
        label: `${value.group}（当前订阅缺失）`,
        badge: '失效'
      })
    }
    if (
      value.kind === 'chainedProxy' &&
      !base.some((o) => o.value === `${ACTION_CHAIN_PREFIX}${value.chainId}`)
    ) {
      const stale = chains.find((c) => c.id === value.chainId)
      base.push({
        value: `${ACTION_CHAIN_PREFIX}${value.chainId}`,
        label: stale ? `⛓ ${stale.name}（已停用）` : `⛓ 缺失链式 (${value.chainId})`,
        badge: '失效'
      })
    }

    return base
  }, [chains, proxies.groups, value])

  const selectedGroupObj = useMemo(() => {
    if (value.kind === 'proxyGroup' || value.kind === 'proxyNode') {
      return proxies.groups.find((g) => g.name === value.group) ?? null
    }
    return null
  }, [proxies.groups, value])

  const stage2Options: CSelectOption[] = useMemo(() => {
    if (!selectedGroupObj) return []
    const opts: CSelectOption[] = [
      {
        value: GROUP_FOLLOW_CURRENT,
        label: `跟随「${selectedGroupObj.name}」当前节点`,
        badge: selectedGroupObj.now || '跟随',
        hint: '随策略组/节点切换同步改变'
      }
    ]
    for (const nodeName of selectedGroupObj.all) {
      const detail = proxies.nodes[nodeName]
      const delayBadge =
        detail?.delay && detail.delay > 0
          ? `${detail.delay} ms`
          : detail?.delay === 0
            ? '超时'
            : detail?.proxyType || '节点'
      opts.push({
        value: nodeName,
        label: detail?.dialerProxy ? `⛓ ${nodeName}` : nodeName,
        badge: delayBadge,
        hint: detail?.dialerProxy
          ? `锁定节点 · 前跳: ${detail.dialerProxy}`
          : `锁定节点 · ${detail?.proxyType || '固定直出'}`
      })
    }
    if (value.kind === 'proxyNode' && !opts.some((o) => o.value === value.node)) {
      opts.push({
        value: value.node,
        label: `${value.node}（已从分组移除）`,
        badge: '失效'
      })
    }
    return opts
  }, [selectedGroupObj, proxies.nodes, value])

  const stage2Value =
    value.kind === 'proxyNode' ? value.node : value.kind === 'proxyGroup' ? GROUP_FOLLOW_CURRENT : ''

  const handleStage1Change = (nextVal: string) => {
    if (nextVal === ACTION_DIRECT) return onChange({ kind: 'direct' })
    if (nextVal === ACTION_FOLLOW) return onChange({ kind: 'followRules' })
    if (nextVal === ACTION_REJECT) return onChange({ kind: 'reject' })
    if (nextVal.startsWith(ACTION_CHAIN_PREFIX)) {
      return onChange({ kind: 'chainedProxy', chainId: nextVal.slice(ACTION_CHAIN_PREFIX.length) })
    }
    onChange({ kind: 'proxyGroup', group: nextVal })
  }

  const handleStage2Change = (nextNode: string) => {
    if (!selectedGroupObj) return
    if (nextNode === GROUP_FOLLOW_CURRENT) {
      onChange({ kind: 'proxyGroup', group: selectedGroupObj.name })
    } else {
      onChange({ kind: 'proxyNode', group: selectedGroupObj.name, node: nextNode })
    }
  }

  return (
    <div className="space-y-2.5" data-testid="cascade-route-picker">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 items-start">
        <div>
          <div className="text-[11px] font-medium text-[var(--muted)] mb-1 flex items-center gap-1">
            <Globe className="w-3 h-3" />
            <span>第一步 · 选择出口策略 / 代理组</span>
          </div>
          <CSelect
            value={stage1Value}
            options={stage1Options}
            onChange={handleStage1Change}
            searchable
            ariaLabel="第一步选择代理组或直连策略"
            testId="cascade-stage1"
          />
        </div>

        {selectedGroupObj ? (
          <div>
            <div className="text-[11px] font-medium text-[var(--muted)] mb-1 flex items-center gap-1">
              <ArrowRight className="w-3 h-3 text-[var(--brand)]" />
              <span>第二步 · 组内节点选择</span>
            </div>
            <CSelect
              value={stage2Value}
              options={stage2Options}
              onChange={handleStage2Change}
              searchable
              ariaLabel="第二步选择组内具体节点或跟随组"
              testId="cascade-stage2"
            />
          </div>
        ) : (
          <div className="sx-card-subtle px-3 py-2 text-xs text-[var(--muted)] flex items-center gap-2 md:mt-[1.375rem]">
            {value.kind === 'direct' && <ShieldCheck className="w-4 h-4 text-[var(--green-ink)] shrink-0" />}
            {value.kind === 'reject' && <Ban className="w-4 h-4 text-[var(--red-ink)] shrink-0" />}
            {value.kind === 'chainedProxy' && <Link2 className="w-4 h-4 text-[var(--brand)] shrink-0" />}
            <span>
              {value.kind === 'direct' && '该进程所有流量强制走本机直连，不经过任何代理端口'}
              {value.kind === 'followRules' && '交由当前订阅的域名/GeoIP 规则列表自动裁决'}
              {value.kind === 'reject' && '直接阻断该进程的外部网络连接'}
              {value.kind === 'chainedProxy' && '将直接通过所选链式代理（前置跳板 → 落地节点）转发'}
              {(value.kind === 'proxyGroup' || value.kind === 'proxyNode') &&
                '所选代理组不在当前订阅中，请重新选择或使用下方一键修复'}
            </span>
          </div>
        )}
      </div>

      {selectedGroupObj && (value.kind === 'proxyGroup' || value.kind === 'proxyNode') && (
        <div
          data-testid="cascade-lock-indicator"
          className={`px-3 py-1.5 rounded-[var(--radius)] border text-[11px] leading-relaxed ${
            value.kind === 'proxyNode'
              ? 'bg-[var(--brand-soft)]/70 text-[var(--brand-text)] border-[var(--brand-line)]'
              : 'bg-[var(--surface)] text-[var(--muted)] border-[var(--line)]'
          }`}
        >
          {value.kind === 'proxyNode'
            ? `已锁定指定节点「${value.node}」：后续切换代理组或默认节点时，本应用保持锁定不改变。`
            : `跟随策略组动态切换：当前走「${selectedGroupObj.now || '默认'}」，调整该代理组节点时本应用自动跟随。`}
        </div>
      )}

      {!health.valid && (
        <div
          data-testid="cascade-invalid-alert"
          className="px-3 py-2 rounded-[var(--radius)] bg-[var(--amber-bg)] text-[var(--amber-ink)] border border-[var(--amber)]/30 text-xs flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{health.reason}</span>
          </div>
          <button
            type="button"
            className="sx-btn text-[11px] py-1 px-2.5 shrink-0"
            onClick={() => onChange(health.fallback)}
          >
            <RotateCcw className="w-3 h-3" />
            <span>一键修复（{health.fallbackLabel}）</span>
          </button>
        </div>
      )}
    </div>
  )
}
