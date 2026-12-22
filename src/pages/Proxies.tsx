import {
  EyeOff,
  Filter,
  FoldVertical,
  Globe,
  GripVertical,
  Link2,
  Loader2,
  Radar,
  Search,
  Tag,
  UnfoldVertical,
  X,
  Zap
} from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CollapseInput } from '../components/CollapseInput'
import { FlagIcon, FlagText } from '../components/FlagIcon'
import {
  MAX_NODE_TAG_LABEL,
  MAX_NODE_TAG_PATTERN,
  MAX_NODE_TAG_RULES,
  compileNodeTagRules,
  loadNodeTagRules,
  matchCompiledNodeTags,
  safeCompileRegex,
  saveNodeTagRules,
  type NodeTagRule
} from '../utils/powerFeatures'
import { inferCountryCodeFromText } from '../utils/countryFlags'
import {
  formatIpLocationFull,
  resolveIpPurityPercent,
  translateIpNetworkTags
} from '../utils/ipPureFormat'
import {
  SparkleArrowBackIcon,
  SparkleLocationCrosshairsIcon,
  SparkleSearchIcon,
  SparkleSpeedIcon
} from '../components/SparkleGroupIcons'
import { Modal } from '../components/Modal'
import { ModuleCustomizerPopover } from '../components/ModuleCustomizerPopover'
import { NodeCardLayoutStudio } from '../components/NodeCardLayoutStudio'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { api, isTauriEnv } from '../services/api'
import {
  enqueueNodeIppureProbes,
  getNodeProbeSnapshot,
  hydrateCachedNodeIppure,
  isProberEligibleNode,
  setActiveNodeProbeProfile,
  subscribeNodeProbeCache,
  type NodeProbeCacheSnapshot
} from '../services/nodeProbeCache'
import { useAppStore } from '../store/useAppStore'
import { collectTransitiveDependentNodes } from '../utils/proxyGroups'
import {
  DEFAULT_PROXY_NODE_CARD_LAYOUT,
  PROXY_NODE_FIELD_IDS,
  normalizeAdvancedCustomization,
  normalizeProxyNodeCardLayout,
  type ExitIpInfo,
  type ProxyGroupView,
  type ProxyNodeAbovePurityId,
  type ProxyNodeCardLayout,
  type ProxyNodeDetail
} from '../types/sparklex'
import { getSynthesizedChainNodeNames, validateChainRuleCandidate } from '../utils/appRouting'

export { validateChainRuleCandidate }

export const PROXY_NODE_PART_LABELS: Record<ProxyNodeAbovePurityId | 'purity', string> = {
  title: '节点标题',
  delay: '测试延迟',
  protocol: '协议策略组',
  risk: '风险系数',
  location: '位置',
  ip: 'IP地址',
  asn: 'ASN',
  tags: 'IP标签',
  purity: 'IP 纯净度'
}

const PROXY_NODE_FIELD_DEFS = [
  { id: 'protocol', label: '协议与 UDP' },
  { id: 'location', label: '位置信息' },
  { id: 'delay', label: '延迟数值' },
  { id: 'ip', label: '出口 IP' },
  { id: 'asn', label: 'ASN 运营商' },
  { id: 'risk', label: 'IP 风险系数' },
  { id: 'tags', label: 'IP 属性标签' },
  { id: 'purity', label: 'IP 纯净度' }
] as const

const IPPURE_FIELD_IDS = new Set(['location', 'ip', 'asn', 'risk', 'tags', 'purity'])

export function layoutToLegacyNodeFields(layout: ProxyNodeCardLayout): string[] {
  const out: string[] = []
  for (const id of [...layout.left, ...layout.right]) {
    if (id !== 'title' && !out.includes(id)) out.push(id)
  }
  if (layout.showPurity) out.push('purity')
  return out
}

function nodeRiskBadge(info: ExitIpInfo): { text: string; cls: string } | null {
  const score = info.riskScore
  if (score === null || score === undefined || !Number.isFinite(score)) return null
  const label = score <= 15 ? '极低风险' : score <= 30 ? '低风险' : score <= 60 ? '中风险' : '高风险'
  const cls =
    score <= 30
      ? 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/25'
      : score <= 60
        ? 'bg-[var(--amber-bg)] text-[var(--amber-ink)] border-[var(--amber)]/30'
        : 'bg-[var(--red-bg)] text-[var(--red-ink)] border-[var(--red)]/30'
  return { text: `${score}% ${label}`, cls }
}

function delayColorClass(delay?: number | null): string {
  if (delay === undefined || delay === null || delay < 0) return 'text-[var(--muted)]'
  if (delay === 0) return 'text-[var(--red-ink)]'
  if (delay < 180) return 'text-[var(--green-ink)]'
  if (delay < 400) return 'text-[var(--amber-ink)]'
  return 'text-[var(--red-ink)]'
}

function sortProxyNames(
  names: string[],
  nodes: Record<string, ProxyNodeDetail>,
  localDelays: Record<string, number>,
  mode: 'default' | 'delay' | 'name'
): string[] {
  if (mode === 'default') return names
  if (mode === 'name') {
    return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }
  return [...names].sort((a, b) => {
    const da = localDelays[a] ?? nodes[a]?.delay
    const db = localDelays[b] ?? nodes[b]?.delay
    const rank = (d?: number | null) => {
      if (d !== undefined && d !== null && d > 0) return d
      if (d === undefined || d === null || d < 0) return 100_000
      return 200_000
    }
    return rank(da) - rank(db)
  })
}

function computeAdaptiveCols(width: number, scale = 1): number {
  const effectiveWidth = width / Math.max(0.75, scale)
  if (effectiveWidth < 640) return 1
  if (effectiveWidth < 960) return 2
  if (effectiveWidth < 1320) return 3
  if (effectiveWidth < 1680) return 4
  return 5
}

function resolveDialerNow(
  dialerProxy: string | null | undefined,
  nodes: Record<string, ProxyNodeDetail>
): string | null {
  const clean = dialerProxy?.trim()
  if (!clean) return null
  const target = nodes[clean]
  if (!target || target.all.length === 0) return null
  const now = target.now?.trim()
  return now && now.length > 0 ? now : null
}

export interface ProxyNodeCardProps {
  group: ProxyGroupView
  nodeName: string
  detail?: ProxyNodeDetail
  resolvedDialerNow?: string | null
  delayOverride?: number
  ipInfo?: ExitIpInfo
  probingIp?: boolean
  cardLayout: ProxyNodeCardLayout
  selected: boolean
  selectable: boolean
  testing: boolean
  density: 'compact' | 'standard' | 'comfortable'
  customTags?: string[]
  preview?: boolean
  onRegisterRef?: (groupName: string, nodeName: string, el: HTMLDivElement | null) => void
  onSelect?: (group: string, node: string) => void
  onTest?: (nodeName: string) => void
  onHoverStart?: (group: ProxyGroupView, nodeName: string, el: HTMLElement) => void
  onHoverEnd?: () => void
}

export const ProxyNodeCard = memo(function ProxyNodeCard({
  group,
  nodeName,
  detail,
  resolvedDialerNow,
  delayOverride,
  ipInfo,
  probingIp = false,
  cardLayout,
  selected,
  selectable,
  testing,
  density,
  customTags,
  preview = false,
  onRegisterRef,
  onSelect,
  onTest,
  onHoverStart,
  onHoverEnd
}: ProxyNodeCardProps) {
  const paddingClass =
    density === 'compact' ? 'p-2' : density === 'comfortable' ? 'p-3.5' : 'p-2.5'

  const effectiveDetail: ProxyNodeDetail = detail ?? {
    name: nodeName,
    proxyType: 'Node',
    now: null,
    all: [],
    delay: null,
    dialerProxy: null,
    udp: false
  }
  const effectiveDelay =
    delayOverride !== undefined ? delayOverride : effectiveDetail.delay
  const eligible = isProberEligibleNode(nodeName, effectiveDetail)
  const hasProbedIp = Boolean(eligible && ipInfo?.ip)
  const inferredNodeIso = useMemo(() => inferCountryCodeFromText(nodeName), [nodeName])

  const renderPart = (partId: ProxyNodeAbovePurityId, column: 'left' | 'right') => {
    const isRight = column === 'right'
    if (partId === 'title') {
      return (
        <div
          key="title"
          data-node-field="title"
          className={`min-h-[1.25rem] flex items-center gap-1.5 min-w-0 ${isRight ? 'justify-end' : ''}`}
        >
          <FlagText
            text={nodeName}
            inferMissingFlag
            size="sm"
            className={`text-[13px] font-medium truncate ${
              selected ? 'text-[var(--brand-text)] font-semibold' : 'text-[var(--ink)]'
            }`}
          />
          {effectiveDetail.dialerProxy && (
            <span
              className="pointer-events-auto relative z-10 text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-semibold shrink-0"
              title={`前置跳板: ${effectiveDetail.dialerProxy}${resolvedDialerNow ? ` → ${resolvedDialerNow}` : ''}`}
            >
              ⛓ 链式
            </span>
          )}
        </div>
      )
    }
    if (partId === 'delay') {
      return (
        <div
          key="delay"
          data-node-field="delay"
          className={`min-h-[1.25rem] flex items-center ${isRight ? 'justify-end' : 'justify-start'}`}
        >
          <button
            type="button"
            disabled={testing || preview}
            aria-label={`测速节点 ${nodeName}`}
            onClick={(e) => {
              e.stopPropagation()
              if (!preview) onTest?.(nodeName)
            }}
            className={`pointer-events-auto relative z-10 px-1 py-0.5 min-w-[28px] min-h-[1.25rem] inline-flex items-center ${
              isRight ? 'justify-end' : 'justify-start'
            } rounded bg-transparent border-0 text-[12px] font-semibold num cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shrink-0 hover:bg-[var(--soft)]/60 transition-colors leading-none ${delayColorClass(
              effectiveDelay
            )}`}
            title={
              testing
                ? '正在测速...'
                : effectiveDelay && effectiveDelay > 0
                  ? `延迟 ${effectiveDelay} ms · 点击重新测速`
                  : effectiveDelay === 0
                    ? '测速超时 · 点击重试'
                    : '点击测速'
            }
          >
            {testing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--brand)]" />
            ) : effectiveDelay && effectiveDelay > 0 ? (
              `${effectiveDelay}`
            ) : effectiveDelay === 0 ? (
              <span className="text-[11px] font-medium">超时</span>
            ) : (
              <span className="text-[11px] font-normal text-[var(--muted)] opacity-75 group-hover/card:opacity-100 hover:text-[var(--brand-text)]">
                测速
              </span>
            )}
          </button>
        </div>
      )
    }
    if (partId === 'protocol') {
      return (
        <div
          key="protocol"
          data-node-field="protocol"
          className={`min-h-[1rem] text-[11px] leading-snug text-[var(--muted)] flex items-center gap-1.5 min-w-0 truncate ${
            isRight ? 'justify-end' : ''
          }`}
        >
          <span className="truncate">{effectiveDetail.proxyType || 'Node'}</span>
          {effectiveDetail.udp && <span className="opacity-75 shrink-0">UDP</span>}
          {effectiveDetail.dialerProxy && (
            <span className="inline-flex items-center gap-1 truncate opacity-85 min-w-0">
              <span className="shrink-0">经由</span>
              <FlagText text={effectiveDetail.dialerProxy} inferMissingFlag size="xs" className="truncate" />
              {resolvedDialerNow && (
                <>
                  <span className="shrink-0 opacity-70">→</span>
                  <FlagText text={resolvedDialerNow} inferMissingFlag size="xs" className="truncate" />
                </>
              )}
            </span>
          )}
        </div>
      )
    }
    if (partId === 'location') {
      const fullLoc = hasProbedIp ? formatIpLocationFull(ipInfo) : ''
      const locDisplay = fullLoc
        ? fullLoc
        : eligible
          ? probingIp
            ? '位置探测中...'
            : '位置待探测'
          : effectiveDetail.all.length > 0
            ? '自动策略组'
            : '本地出站'
      const flagCode = hasProbedIp ? ipInfo?.countryCode || inferredNodeIso : inferredNodeIso
      return (
        <div
          key="location"
          data-node-field="location"
          className={`min-h-[1rem] text-[11px] leading-snug flex items-center gap-1.5 min-w-0 ${
            isRight ? 'justify-end' : ''
          } ${fullLoc ? 'text-[var(--ink-2)]' : 'text-[var(--muted)]'}`}
        >
          {eligible || flagCode ? (
            <FlagIcon code={flagCode} size="xs" className="shrink-0" />
          ) : null}
          <span className="truncate">{locDisplay}</span>
        </div>
      )
    }
    if (partId === 'ip') {
      const ipDisplay = hasProbedIp
        ? ipInfo!.ip
        : effectiveDetail.server
          ? effectiveDetail.server
          : eligible
            ? probingIp
              ? '探测中...'
              : '待测出口 IP'
            : effectiveDetail.all.length > 0
              ? '代理策略组'
              : '内置直连/拦截'
      const flagCode = hasProbedIp ? ipInfo?.countryCode || inferredNodeIso : inferredNodeIso
      return (
        <div
          key="ip"
          data-node-field="ip"
          className={`min-h-[1.125rem] text-[11px] font-mono leading-snug flex items-center gap-1.5 min-w-0 num ${
            isRight ? 'justify-end' : ''
          } ${hasProbedIp ? 'text-[var(--ink-2)]' : 'text-[var(--muted)]'}`}
        >
          {eligible || flagCode ? (
            <FlagIcon code={flagCode} size="xs" className="shrink-0" />
          ) : null}
          <span className="truncate">{ipDisplay}</span>
          {eligible && probingIp && !hasProbedIp && (
            <Loader2 className="w-2.5 h-2.5 animate-spin text-[var(--brand-text)] shrink-0" />
          )}
        </div>
      )
    }
    if (partId === 'asn') {
      const asnText = hasProbedIp
        ? [ipInfo!.asn, ipInfo!.org || ipInfo!.isp].filter(Boolean).join(' ')
        : ''
      const fallbackText = eligible
        ? probingIp
          ? 'ASN 探测中...'
          : 'ASN 待探测'
        : effectiveDetail.all.length > 0
          ? '自动策略组'
          : '本地出站'
      return (
        <div
          key="asn"
          data-node-field="asn"
          className={`min-h-[1rem] leading-snug text-[10px] text-[var(--muted)] truncate ${
            isRight ? 'text-right' : ''
          }`}
        >
          {asnText || fallbackText}
        </div>
      )
    }
    if (partId === 'risk') {
      const badge = hasProbedIp ? nodeRiskBadge(ipInfo!) : null
      return (
        <div
          key="risk"
          data-node-field="risk"
          className={`min-h-[1.125rem] flex items-center ${isRight ? 'justify-end' : 'justify-start'}`}
        >
          {badge ? (
            <span
              className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium leading-none whitespace-nowrap num ${badge.cls}`}
            >
              {badge.text}
            </span>
          ) : (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-transparent bg-[var(--surface-2)]/70 text-[var(--muted)]/80 text-[10px] leading-none whitespace-nowrap">
              {eligible ? '风险待测' : '--'}
            </span>
          )}
        </div>
      )
    }
    if (partId === 'tags') {
      const tags = hasProbedIp ? translateIpNetworkTags(ipInfo!) : []
      return (
        <div
          key="tags"
          data-node-field="tags"
          className={`min-h-[1.125rem] max-w-full overflow-hidden flex flex-wrap items-center gap-1 ${isRight ? 'justify-end' : 'justify-start'}`}
        >
          {tags.length > 0 ? (
            tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--ink-2)] text-[10px] leading-none whitespace-nowrap"
              >
                {tag}
              </span>
            ))
          ) : (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--surface-2)]/70 text-[var(--muted)]/80 text-[10px] leading-none whitespace-nowrap">
              {eligible ? '属性待测' : effectiveDetail.all.length > 0 ? '策略组' : '内置'}
            </span>
          )}
        </div>
      )
    }
    return null
  }

  const purity = hasProbedIp ? resolveIpPurityPercent(ipInfo!) : null
  const markerPct = purity !== null ? Math.max(2, Math.min(98, 100 - purity)) : null

  return (
    <div
      ref={onRegisterRef ? (el) => onRegisterRef(group.name, nodeName, el) : undefined}
      onMouseEnter={
        onHoverStart && !preview ? (e) => onHoverStart(group, nodeName, e.currentTarget) : undefined
      }
      onMouseLeave={onHoverEnd && !preview ? onHoverEnd : undefined}
      onClick={
        selectable && !preview && onSelect ? () => onSelect(group.name, nodeName) : undefined
      }
      className={`group/card relative h-full sx-card ${
        selectable && !preview ? 'sx-pressable cursor-pointer' : 'cursor-default'
      } ${paddingClass} flex flex-col justify-between gap-1.5 transition-colors ${
        selected
          ? 'border-[var(--brand)] bg-[var(--brand-soft)] shadow-xs'
          : selectable && !preview
            ? 'hover:border-[var(--line-strong)]'
            : ''
      }`}
    >
      {selectable && !preview && (
        <button
          type="button"
          aria-label={nodeName}
          aria-pressed={selected}
          onClick={(e) => {
            e.stopPropagation()
            onSelect?.(group.name, nodeName)
          }}
          className="absolute inset-0 z-0 rounded-xl bg-transparent border-0 p-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
        />
      )}

      {(cardLayout.left.length > 0 || cardLayout.right.length > 0) && (
        <div
          className={`relative z-[1] w-full flex items-start justify-between gap-2 min-w-0 ${
            selectable && !preview ? 'pointer-events-none' : ''
          }`}
        >
          {cardLayout.left.length > 0 ? (
            <div className="min-w-0 flex-1 space-y-1">
              {cardLayout.left.map((pid) => renderPart(pid, 'left'))}
            </div>
          ) : (
            <div className="flex-1 min-w-0" />
          )}
          {cardLayout.right.length > 0 && (
            <div className="shrink-0 min-w-0 max-w-[52%] flex flex-col items-end gap-1 text-right">
              {cardLayout.right.map((pid) => renderPart(pid, 'right'))}
            </div>
          )}
        </div>
      )}

      {cardLayout.showPurity && (
        <div
          data-node-field="purity"
          className={`relative z-[1] w-full pt-0.5 min-h-[1.5rem] flex flex-col justify-between gap-1 ${
            selectable && !preview ? 'pointer-events-none' : ''
          }`}
        >
          <div className="w-full flex items-center justify-between text-[10px] leading-none num">
            <span className="text-[var(--muted)]">纯净度</span>
            <span
              className={
                purity === null
                  ? 'text-[var(--muted)]/80 font-medium'
                  : purity >= 70
                    ? 'text-[var(--green-ink)] font-semibold'
                    : purity >= 40
                      ? 'text-[var(--amber-ink)] font-semibold'
                      : 'text-[var(--red-ink)] font-semibold'
              }
            >
              {purity === null ? '--%' : `${purity}%`}
            </span>
          </div>
          <div
            className={`relative w-full h-[5px] rounded-full overflow-visible ${
              purity === null ? 'bg-[var(--surface-3)]' : ''
            }`}
            style={
              purity !== null
                ? {
                    background: 'linear-gradient(90deg, #22c55e 0%, #facc15 55%, #ef4444 100%)'
                  }
                : undefined
            }
          >
            {markerPct !== null && (
              <span
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[3px] h-[9px] rounded-full bg-[var(--ink)]"
                style={{ left: `${markerPct}%` }}
              />
            )}
          </div>
        </div>
      )}
      {customTags && customTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pt-1" data-testid={`node-tags-${nodeName}`}>
          {customTags.map((lbl) => (
            <span
              key={lbl}
              className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium leading-none"
            >
              {lbl}
            </span>
          ))}
        </div>
      )}
    </div>
  )
})

export function ProxiesPage() {
  const {
    settings,
    profiles,
    proxies,
    chains,
    layoutEditMode,
    proxyOpenGroups,
    setProxyOpenGroups,
    patchAdvanced,
    refreshProxies,
    selectProxyNode,
    pageFilterIntent,
    consumePageFilterIntent,
    setPage,
    notify
  } = useAppStore()

  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )
  const containerRef = useRef<HTMLDivElement>(null)
  const groupRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const [containerWidth, setContainerWidth] = useState(900)
  const hoverProbeTimerRef = useRef<number | null>(null)
  const lastHoverDelayAtRef = useRef<Map<string, number>>(new Map())
  const autoProbeOnHoverRef = useRef(adv.autoProbeOnHover)
  autoProbeOnHoverRef.current = adv.autoProbeOnHover
  const testingNodesRef = useRef<Record<string, boolean>>({})
  const nodesRef = useRef(proxies.nodes)
  nodesRef.current = proxies.nodes
  const testNodeSilentRef = useRef<(nodeName: string, silent: boolean) => void>(() => undefined)
  const [studioOpenManual, setStudioOpenManual] = useState(false)
  const [autoFocusSearchGroup, setAutoFocusSearchGroup] = useState<string | null>(null)
  const [nodeTagRules, setNodeTagRules] = useState<NodeTagRule[]>(() => loadNodeTagRules())
  const [activeTagFilter, setActiveTagFilter] = useState<string | null>(null)
  const [tagModalOpen, setTagModalOpen] = useState(false)
  const [tagLabelDraft, setTagLabelDraft] = useState('')
  const [tagPatternDraft, setTagPatternDraft] = useState('')
  const [tagRuleError, setTagRuleError] = useState<string | null>(null)
  const compiledTagRules = useMemo(() => compileNodeTagRules(nodeTagRules), [nodeTagRules])
  const uniqueTagLabels = useMemo(
    () => Array.from(new Set(nodeTagRules.map((r) => r.label))),
    [nodeTagRules]
  )

  const registerNodeRef = useCallback(
    (groupName: string, nodeName: string, el: HTMLDivElement | null) => {
      nodeRefs.current[`${groupName}::${nodeName}`] = el
    },
    []
  )

  const clearHoverProbeTimer = useCallback(() => {
    if (hoverProbeTimerRef.current !== null) {
      window.clearTimeout(hoverProbeTimerRef.current)
      hoverProbeTimerRef.current = null
    }
  }, [])

  const handleCardHoverStart = useCallback(
    (_group: ProxyGroupView, nodeName: string, el: HTMLElement) => {
      clearHoverProbeTimer()
      if (!autoProbeOnHoverRef.current) return
      const detail = nodesRef.current[nodeName]
      if (!isProberEligibleNode(nodeName, detail)) return
      hoverProbeTimerRef.current = window.setTimeout(() => {
        hoverProbeTimerRef.current = null
        if (!mountedRef.current || !el.isConnected || !autoProbeOnHoverRef.current) return
        enqueueNodeIppureProbes([nodeName], false)
        const now = Date.now()
        const lastAt = lastHoverDelayAtRef.current.get(nodeName) ?? 0
        const cooledDown = lastAt > 0 && now - lastAt < 30_000
        if (!cooledDown && !testingNodesRef.current[nodeName]) {
          lastHoverDelayAtRef.current.set(nodeName, now)
          testNodeSilentRef.current(nodeName, true)
        }
      }, 260)
    },
    [clearHoverProbeTimer]
  )

  const handleCardHoverEnd = useCallback(() => {
    clearHoverProbeTimer()
  }, [clearHoverProbeTimer])

  useEffect(() => clearHoverProbeTimer, [clearHoverProbeTimer])

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 120) {
          setContainerWidth(Math.floor(entry.contentRect.width))
        }
      }
    })
    ro.observe(el)
    if (el.clientWidth > 120) setContainerWidth(Math.floor(el.clientWidth))
    return () => ro.disconnect()
  }, [])

  const effectiveCols =
    adv.proxyColumns > 0
      ? Math.min(6, Math.max(1, adv.proxyColumns))
      : computeAdaptiveCols(
          containerWidth,
          ((adv.uiScalePct || 100) / 100) * ((adv.fontScalePct || 100) / 100)
        )

  const [globalSearch, setGlobalSearch] = useState('')
  useEffect(() => {
    if (pageFilterIntent?.page === 'proxies') {
      const q = consumePageFilterIntent('proxies')
      if (q !== null) setGlobalSearch(q)
    }
  }, [pageFilterIntent, consumePageFilterIntent])
  const [groupSearch, setGroupSearch] = useState<Record<string, string>>({})
  const [hideTimeout, setHideTimeout] = useState(false)
  const [testingGroups, setTestingGroups] = useState<Record<string, boolean>>({})
  const testingGroupsRef = useRef<Map<string, number>>(new Map())
  const [testingAll, setTestingAll] = useState(false)
  const testingAllRef = useRef(false)
  const nodeDelayEpochRef = useRef<Map<string, number>>(new Map())
  const [testingNodes, setTestingNodes] = useState<Record<string, boolean>>({})
  const [localDelays, setLocalDelays] = useState<Record<string, number>>({})
  testingNodesRef.current = testingNodes
  const [delayHistoryMap, setDelayHistoryMap] = useState<Record<string, number[]>>({})
  const [nodeProbeSnap, setNodeProbeSnap] = useState<NodeProbeCacheSnapshot>(() =>
    getNodeProbeSnapshot()
  )
  const [fieldOrderDraft, setFieldOrderDraft] = useState<string[]>(() => {
    const allowed = new Set<string>(PROXY_NODE_FIELD_DEFS.map((d) => d.id))
    const out = adv.proxyNodeFields.filter((id) => allowed.has(id))
    for (const def of PROXY_NODE_FIELD_DEFS) {
      if (!out.includes(def.id)) out.push(def.id)
    }
    return out
  })
  useEffect(() => {
    const allowed = new Set<string>(PROXY_NODE_FIELD_DEFS.map((d) => d.id))
    setFieldOrderDraft((prev) => {
      const next = adv.proxyNodeFields.filter((id) => allowed.has(id))
      for (const def of PROXY_NODE_FIELD_DEFS) {
        if (!next.includes(def.id)) next.push(def.id)
      }
      if (prev.length === next.length && prev.every((v, i) => v === next[i])) return prev
      return next
    })
  }, [adv.proxyNodeFields])
  const [curateGroupName, setCurateGroupName] = useState<string | null>(null)
  const [curateSearch, setCurateSearch] = useState('')
  const [hydratedForProfile, setHydratedForProfile] = useState<string | null>(null)
  const autoFailedNodesRef = useRef<Set<string>>(new Set())

  const activeProfileId = profiles.activeId ?? 'runtime'
  const profileEpochRef = useRef(0)
  useEffect(() => {
    profileEpochRef.current += 1
    autoFailedNodesRef.current.clear()
    lastHoverDelayAtRef.current.clear()
    testingGroupsRef.current.clear()
    testingAllRef.current = false
    nodeDelayEpochRef.current.clear()
    setTestingAll(false)
    setTestingGroups({})
    setTestingNodes({})
    setActiveNodeProbeProfile(activeProfileId)
    setLocalDelays({})
    setDelayHistoryMap({})
    setHydratedForProfile(null)
    let active = true
    void hydrateCachedNodeIppure(true).finally(() => {
      if (active) setHydratedForProfile(activeProfileId)
    })
    return () => {
      active = false
    }
  }, [activeProfileId])

  useEffect(() => {
    return subscribeNodeProbeCache(setNodeProbeSnap)
  }, [])

  // Lazy-mount cache: once a group has been opened, keep its DOM mounted so CSS Grid 1fr <-> 0fr animates smoothly without flashing
  const [everOpenedGroups, setEverOpenedGroups] = useState<Set<string>>(
    () => new Set(Object.entries(proxyOpenGroups).filter(([, open]) => open).map(([k]) => k))
  )

  useEffect(() => {
    const newlyOpen = Object.entries(proxyOpenGroups)
      .filter(([k, open]) => open && !everOpenedGroups.has(k))
      .map(([k]) => k)
    if (newlyOpen.length > 0) {
      setEverOpenedGroups((prev) => {
        const next = new Set(prev)
        for (const k of newlyOpen) next.add(k)
        return next
      })
    }
  }, [proxyOpenGroups, everOpenedGroups])

  const recordDelays = useCallback((updates: Array<[string, number]>) => {
    if (updates.length === 0) return
    setLocalDelays((prev) => {
      const next = { ...prev }
      for (const [name, ms] of updates) {
        next[name] = ms
      }
      return next
    })
    setDelayHistoryMap((prev) => {
      const next = { ...prev }
      for (const [name, ms] of updates) {
        const list = next[name] ? [...next[name]] : []
        list.push(ms)
        if (list.length > 8) list.splice(0, list.length - 8)
        next[name] = list
      }
      return next
    })
  }, [])

  const allNonMetaGroups = useMemo(() => {
    const base = proxies.groups.filter((g) => !g.hidden && g.name !== 'GLOBAL')
    const candidates: ProxyGroupView[] = []
    if (settings?.proxyMode === 'global') {
      const globalDetail = proxies.nodes['GLOBAL']
      if (globalDetail && globalDetail.all.length > 0) {
        candidates.push({
          name: 'GLOBAL',
          groupType: 'Selector',
          now: globalDetail.now || globalDetail.all[0] || 'DIRECT',
          all: globalDetail.all,
          icon: null,
          hidden: false
        })
      }
    }
    candidates.push(...base)
    if (adv.proxyGroupOrder.length === 0) return candidates
    const byName = new Map(candidates.map((g) => [g.name, g]))
    const ordered: ProxyGroupView[] = []
    const seen = new Set<string>()
    for (const name of adv.proxyGroupOrder) {
      const g = byName.get(name)
      if (g && !seen.has(name)) {
        seen.add(name)
        ordered.push(g)
      }
    }
    for (const g of candidates) {
      if (!seen.has(g.name)) ordered.push(g)
    }
    return ordered
  }, [proxies.groups, proxies.nodes, settings?.proxyMode, adv.proxyGroupOrder])

  const hiddenGroupSet = useMemo(() => new Set(adv.hiddenProxyGroups), [adv.hiddenProxyGroups])

  const visibleGroups = useMemo(
    () => allNonMetaGroups.filter((g) => !hiddenGroupSet.has(g.name)),
    [allNonMetaGroups, hiddenGroupSet]
  )

  const visibleGroupNames = useMemo(() => visibleGroups.map((g) => g.name), [visibleGroups])

  const groupReorder = usePointerReorder({
    groupId: 'proxies-groups',
    items: visibleGroupNames,
    disabled: globalSearch.trim() !== '',
    holdMs: layoutEditMode ? 0 : 240,
    slopPx: 6,
    onReorder: (nextVisible) => {
      const nextSet = new Set(nextVisible)
      const remaining = allNonMetaGroups.map((g) => g.name).filter((n) => !nextSet.has(n))
      void patchAdvanced({ proxyGroupOrder: [...nextVisible, ...remaining] }).catch(() => undefined)
    }
  })

  const renderedGroups = useMemo(() => {
    if (!groupReorder.previewOrder) return visibleGroups
    const byName = new Map(visibleGroups.map((g) => [g.name, g]))
    return groupReorder.previewOrder
      .map((n) => byName.get(n))
      .filter((g): g is ProxyGroupView => Boolean(g))
  }, [groupReorder.previewOrder, visibleGroups])

  useEffect(() => {
    if (visibleGroups.length === 0) return
    const hasKnownEntry = visibleGroups.some((g) => g.name in proxyOpenGroups)
    if (!hasKnownEntry) {
      const first = visibleGroups[0].name
      setProxyOpenGroups((prev) => ({ ...prev, [first]: true }))
      setEverOpenedGroups((prev) => new Set(prev).add(first))
    }
  }, [visibleGroups, proxyOpenGroups, setProxyOpenGroups])

  const customSynthesizedNames = useMemo(
    () => getSynthesizedChainNodeNames(proxies, chains),
    [proxies, chains]
  )

  const nativeNodeSet = useMemo(() => {
    const s = new Set<string>()
    for (const n of Object.values(proxies.nodes)) {
      if (n.all.length === 0 && n.name !== 'DIRECT' && n.name !== 'REJECT' && !customSynthesizedNames.has(n.name)) {
        s.add(n.name)
      }
    }
    return s
  }, [proxies.nodes, customSynthesizedNames])

  const nativeDialerNodes = useMemo(() => {
    return Object.values(proxies.nodes).filter(
      (n) => n.all.length === 0 && Boolean(n.dialerProxy?.trim()) && !customSynthesizedNames.has(n.name)
    )
  }, [proxies.nodes, customSynthesizedNames])

  const anyIppureFieldEnabled = useMemo(() => {
    if (adv.proxyNodeLayout.showPurity) return true
    return [...adv.proxyNodeLayout.left, ...adv.proxyNodeLayout.right].some((f) =>
      IPPURE_FIELD_IDS.has(f)
    )
  }, [adv.proxyNodeLayout])

  useEffect(() => {
    if (
      !isTauriEnv() ||
      !anyIppureFieldEnabled ||
      visibleGroups.length === 0 ||
      hydratedForProfile !== activeProfileId
    ) {
      return
    }
    const activeLeafNames = visibleGroups
      .map((g) => g.now)
      .filter(
        (name) =>
          Boolean(name) &&
          !autoFailedNodesRef.current.has(name) &&
          !nodeProbeSnap.entries[name]?.ip &&
          isProberEligibleNode(name, proxies.nodes[name])
      )
    if (activeLeafNames.length > 0) {
      for (const n of activeLeafNames) autoFailedNodesRef.current.add(n)
      enqueueNodeIppureProbes(activeLeafNames, false)
    }
  }, [
    anyIppureFieldEnabled,
    visibleGroups,
    proxies.nodes,
    hydratedForProfile,
    activeProfileId,
    nodeProbeSnap.entries
  ])

  const filteredItemsPerGroup = useMemo(() => {
    const gq = globalSearch.trim().toLowerCase()
    return renderedGroups.map((g) => {
      const q = (groupSearch[g.name] || '').trim().toLowerCase()
      const hiddenSet = new Set(adv.hiddenProxyNodes[g.name] ?? [])
      let hiddenCount = 0
      const filtered = g.all.filter((nodeName) => {
        if (hiddenSet.has(nodeName) && nodeName !== g.now) {
          hiddenCount += 1
          return false
        }
        const effectiveDelay = localDelays[nodeName] ?? proxies.nodes[nodeName]?.delay
        if (hideTimeout && effectiveDelay === 0) return false
        if (gq && !nodeName.toLowerCase().includes(gq)) return false
        if (q && !nodeName.toLowerCase().includes(q)) return false
        if (activeTagFilter) {
          const tags = matchCompiledNodeTags(nodeName, compiledTagRules)
          if (!tags.includes(activeTagFilter)) return false
        }
        return true
      })
      return {
        items: sortProxyNames(filtered, proxies.nodes, localDelays, adv.proxySortMode),
        hiddenCount
      }
    })
  }, [
    renderedGroups,
    globalSearch,
    groupSearch,
    proxies.nodes,
    localDelays,
    hideTimeout,
    adv.proxySortMode,
    adv.hiddenProxyNodes,
    activeTagFilter,
    compiledTagRules
  ])

  const curateGroup = useMemo(
    () => (curateGroupName ? allNonMetaGroups.find((g) => g.name === curateGroupName) ?? null : null),
    [allNonMetaGroups, curateGroupName]
  )

  const toggleHiddenNode = (groupName: string, nodeName: string) => {
    const current = new Set(adv.hiddenProxyNodes[groupName] ?? [])
    if (current.has(nodeName)) current.delete(nodeName)
    else current.add(nodeName)
    const nextMap = { ...adv.hiddenProxyNodes }
    if (current.size === 0) delete nextMap[groupName]
    else nextMap[groupName] = Array.from(current)
    void patchAdvanced({ hiddenProxyNodes: nextMap }).catch(() => undefined)
  }

  const resetHiddenNodes = (groupName: string) => {
    const nextMap = { ...adv.hiddenProxyNodes }
    delete nextMap[groupName]
    void patchAdvanced({ hiddenProxyNodes: nextMap }).catch(() => undefined)
  }

  const keepLowLatencyOnly = (group: ProxyGroupView) => {
    const hidden = group.all.filter((n) => {
      if (n === group.now || n === 'DIRECT' || n === 'REJECT') return false
      const d = localDelays[n] ?? proxies.nodes[n]?.delay
      return d === undefined || d === null || d <= 0 || d >= 400
    })
    const nextMap = { ...adv.hiddenProxyNodes }
    if (hidden.length === 0) delete nextMap[group.name]
    else nextMap[group.name] = hidden
    void patchAdvanced({ hiddenProxyNodes: nextMap }).catch(() => undefined)
  }

  const toggleGroup = (name: string) => {
    const nextOpen = !proxyOpenGroups[name]
    setEverOpenedGroups((prev) => (prev.has(name) ? prev : new Set(prev).add(name)))
    setProxyOpenGroups((prev) => ({ ...prev, [name]: nextOpen }))
    if (!nextOpen) {
      setAutoFocusSearchGroup((curr) => (curr === name ? null : curr))
    }
  }

  const toggleAllGroups = (expand: boolean) => {
    if (expand) {
      setEverOpenedGroups((prev) => {
        const next = new Set(prev)
        visibleGroups.forEach((g) => next.add(g.name))
        return next
      })
    } else {
      setAutoFocusSearchGroup(null)
    }
    setProxyOpenGroups((prev) => {
      const next = { ...prev }
      visibleGroups.forEach((g) => {
        next[g.name] = expand
      })
      return next
    })
  }

  const handleLocateGroup = (group: ProxyGroupView) => {
    const gqActive = globalSearch.trim() !== ''
    const wasOpen = gqActive || !!proxyOpenGroups[group.name]
    if (!wasOpen) {
      setEverOpenedGroups((prev) => (prev.has(group.name) ? prev : new Set(prev).add(group.name)))
      setProxyOpenGroups((prev) => ({ ...prev, [group.name]: true }))
    }
    const scrollToEl = () => {
      const targetNodeEl = group.now ? nodeRefs.current[`${group.name}::${group.now}`] : null
      if (targetNodeEl) {
        targetNodeEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      } else {
        groupRefs.current[group.name]?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
      }
    }
    if (!wasOpen) {
      if (locateTimerRef.current !== null) window.clearTimeout(locateTimerRef.current)
      locateTimerRef.current = window.setTimeout(() => scrollToEl(), 280)
    } else {
      scrollToEl()
    }
  }

  const handleSelectNode = async (group: string, node: string): Promise<boolean> => {
    const startEpoch = profileEpochRef.current
    try {
      const latestProxies = useAppStore.getState().proxies
      const dependents = collectTransitiveDependentNodes(
        latestProxies.nodes,
        latestProxies.groups,
        group
      )
      const ok = await selectProxyNode(group, node)
      if (!mountedRef.current || profileEpochRef.current !== startEpoch || !ok) return false
      if (dependents.size > 0) {
        for (const dep of dependents) {
          nodeDelayEpochRef.current.set(dep, (nodeDelayEpochRef.current.get(dep) ?? 0) + 1)
        }
        setLocalDelays((prev) => {
          let changed = false
          const next = { ...prev }
          for (const dep of dependents) {
            if (Object.prototype.hasOwnProperty.call(next, dep)) {
              delete next[dep]
              changed = true
            }
          }
          return changed ? next : prev
        })
        setDelayHistoryMap((prev) => {
          let changed = false
          const next = { ...prev }
          for (const dep of dependents) {
            if (Object.prototype.hasOwnProperty.call(next, dep)) {
              delete next[dep]
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
      // Selecting a node ALWAYS triggers speed test + IPPure probe even when hover auto-probe is off
      const latestNodeDetail = useAppStore.getState().proxies.nodes[node] ?? proxies.nodes[node]
      if (isProberEligibleNode(node, latestNodeDetail)) {
        lastHoverDelayAtRef.current.set(node, Date.now())
        enqueueNodeIppureProbes([node], false)
        void handleTestNode(node, true)
      }
      return true
    } catch {
      return false
    }
  }

  const handleTestNode = async (nodeName: string, silent = false) => {
    const startEpoch = profileEpochRef.current
    const startNodeEpoch = nodeDelayEpochRef.current.get(nodeName) ?? 0
    setTestingNodes((prev) => ({ ...prev, [nodeName]: true }))
    try {
      const ms = await api.testProxyDelay(nodeName)
      if (
        !mountedRef.current ||
        profileEpochRef.current !== startEpoch ||
        (nodeDelayEpochRef.current.get(nodeName) ?? 0) !== startNodeEpoch
      ) {
        return
      }
      recordDelays([[nodeName, ms]])
      if (isTauriEnv()) {
        void refreshProxies().catch(() => undefined)
      }
    } catch (e) {
      if (
        !mountedRef.current ||
        profileEpochRef.current !== startEpoch ||
        (nodeDelayEpochRef.current.get(nodeName) ?? 0) !== startNodeEpoch
      ) {
        return
      }
      const msg = String(e)
      if (/HTTP\s*50[34]|timeout|超时/i.test(msg)) {
        recordDelays([[nodeName, 0]])
        if (isTauriEnv()) {
          void refreshProxies().catch(() => undefined)
        }
      }
      if (!silent) {
        notify('err', msg)
      }
    } finally {
      if (mountedRef.current && profileEpochRef.current === startEpoch) {
        setTestingNodes((prev) => ({ ...prev, [nodeName]: false }))
      }
    }
  }

  const selectNodeRef = useRef<(group: string, node: string) => void>(() => undefined)
  const testNodeRef = useRef<(nodeName: string) => void>(() => undefined)
  selectNodeRef.current = (g, n) => {
    void handleSelectNode(g, n)
  }
  testNodeRef.current = (n) => {
    void handleTestNode(n, false)
  }
  testNodeSilentRef.current = (n, silent) => {
    void handleTestNode(n, silent)
  }
  const stableSelectNode = useCallback((g: string, n: string) => {
    selectNodeRef.current(g, n)
  }, [])
  const stableTestNode = useCallback((n: string) => {
    testNodeRef.current(n)
  }, [])

  const mountedRef = useRef(true)

  const locateTimerRef = useRef<number | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (locateTimerRef.current !== null) window.clearTimeout(locateTimerRef.current)
    }
  }, [])

  const handleBatchProbeIppure = () => {
    const candidates: string[] = []
    const seen = new Set<string>()
    for (const g of visibleGroups) {
      const includeList = proxyOpenGroups[g.name] ? g.all : [g.now]
      for (const name of includeList) {
        if (name && !seen.has(name) && isProberEligibleNode(name, proxies.nodes[name])) {
          seen.add(name)
          candidates.push(name)
        }
      }
    }
    if (candidates.length === 0) {
      notify('info', '当前展开组内没有可探测出口 IP 的节点')
      return
    }
    const allCached = candidates.every((n) => Boolean(nodeProbeSnap.entries[n]?.ip))
    enqueueNodeIppureProbes(candidates, allCached)
    notify('info', `已加入后台 IPPure 探测队列（${candidates.length} 个节点，不阻塞其它操作）`)
  }

  const handleTestGroup = async (
    group: ProxyGroupView,
    silent = false,
    skipRefresh = false
  ): Promise<{
    ok: number
    total: number
    delays: Record<string, number>
    err?: string
    skipped?: boolean
  }> => {
    const targets = group.all.filter((n) => n !== 'DIRECT' && n !== 'REJECT')
    if (targets.length === 0) return { ok: 0, total: 0, delays: {} }
    if (testingGroupsRef.current.has(group.name)) {
      return { ok: 0, total: targets.length, delays: {}, skipped: true }
    }
    const startEpoch = profileEpochRef.current
    const startNodeEpochs = new Map(nodeDelayEpochRef.current)
    testingGroupsRef.current.set(group.name, startEpoch)
    setTestingGroups((prev) => ({ ...prev, [group.name]: true }))
    try {
      const resultMap = await api.testGroupDelay(group.name, targets)
      if (!mountedRef.current || profileEpochRef.current !== startEpoch) {
        return { ok: 0, total: targets.length, delays: {}, skipped: true }
      }
      const updates: Array<[string, number]> = []
      let bestNode = ''
      let bestMs = Number.POSITIVE_INFINITY
      let okCount = 0
      for (const t of targets) {
        const ms = resultMap[t] ?? 0
        if ((nodeDelayEpochRef.current.get(t) ?? 0) === (startNodeEpochs.get(t) ?? 0)) {
          updates.push([t, ms])
        }
        if (ms > 0) {
          okCount += 1
          if (ms < bestMs) {
            bestMs = ms
            bestNode = t
          }
        }
      }
      recordDelays(updates)
      if (!skipRefresh) void refreshProxies().catch(() => undefined)
      if (!silent) {
        if (okCount === 0) {
          notify('err', `整组测速完成（${group.name}）：所有节点均超时或不可达`)
        } else if (okCount < targets.length) {
          notify(
            'info',
            `整组测速完成（${group.name}）：${okCount}/${targets.length} 可用${bestNode ? ` · 最快 ${bestNode} (${bestMs} ms)` : ''}`
          )
        } else {
          notify(
            'ok',
            `整组测速完成（${group.name}）：${okCount}/${targets.length} 可用${bestNode ? ` · 最快 ${bestNode} (${bestMs} ms)` : ''}`
          )
        }
      }
      return { ok: okCount, total: targets.length, delays: resultMap }
    } catch (e) {
      if (!skipRefresh && mountedRef.current && profileEpochRef.current === startEpoch) {
        void refreshProxies().catch(() => undefined)
      }
      const msg = String(e)
      if (!silent && mountedRef.current && profileEpochRef.current === startEpoch) notify('err', msg)
      return { ok: 0, total: targets.length, delays: {}, err: msg }
    } finally {
      if (testingGroupsRef.current.get(group.name) === startEpoch) {
        testingGroupsRef.current.delete(group.name)
        if (mountedRef.current && profileEpochRef.current === startEpoch) {
          setTestingGroups((prev) => {
            const next = { ...prev }
            delete next[group.name]
            return next
          })
        }
      }
    }
  }

  const handleTestAllGroups = async () => {
    if (testingAllRef.current) return
    const nonGlobal = visibleGroups.filter((g) => g.name !== 'GLOBAL')
    const groupsToTest = nonGlobal.length > 0 ? nonGlobal : visibleGroups
    if (groupsToTest.length === 0) return
    const startEpoch = profileEpochRef.current
    testingAllRef.current = true
    setTestingAll(true)
    const measuredDelays = new Map<string, number>()
    const uniqueTargets = new Set<string>()
    let failedGroups = 0
    let firstErr = ''
    try {
      // Run groups concurrently (batches of 2) without blocking user switches or other actions
      for (let i = 0; i < groupsToTest.length; i += 2) {
        if (!mountedRef.current || profileEpochRef.current !== startEpoch) return
        const batch = groupsToTest.slice(i, i + 2)
        const settled = await Promise.allSettled(batch.map((g) => handleTestGroup(g, true, true)))
        batch.forEach((g, idx) => {
          const s = settled[idx]
          if (!s || s.status === 'rejected') {
            failedGroups += 1
            if (!firstErr && s?.status === 'rejected') firstErr = String(s.reason)
            return
          }
          const res = s.value
          if (res.skipped) return
          const targets = g.all.filter((n) => n !== 'DIRECT' && n !== 'REJECT')
          for (const t of targets) uniqueTargets.add(t)
          if (res.err) {
            failedGroups += 1
            if (!firstErr) firstErr = res.err
          } else {
            for (const t of targets) {
              const ms = res.delays[t] ?? 0
              if (ms > 0) measuredDelays.set(t, ms)
              else if (!measuredDelays.has(t)) measuredDelays.set(t, 0)
            }
          }
        })
      }
      if (!mountedRef.current || profileEpochRef.current !== startEpoch) return
      void refreshProxies().catch(() => undefined)
      let okCount = 0
      for (const t of uniqueTargets) {
        if ((measuredDelays.get(t) ?? 0) > 0) okCount += 1
      }
      if (failedGroups > 0) {
        notify(
          failedGroups === groupsToTest.length ? 'err' : 'info',
          `全部测速完成（${failedGroups} 组失败：${firstErr}），${okCount}/${uniqueTargets.size} 节点可用`
        )
      } else if (uniqueTargets.size > 0) {
        notify(
          okCount === 0 ? 'err' : okCount < uniqueTargets.size ? 'info' : 'ok',
          `全部策略组测速完成：${okCount}/${uniqueTargets.size} 节点可用`
        )
      }
    } finally {
      if (profileEpochRef.current === startEpoch) {
        testingAllRef.current = false
        if (mountedRef.current) {
          setTestingAll(false)
        }
      }
    }
  }

  const handlePickFastestNode = (group: ProxyGroupView) => {
    const candidates = group.all
      .filter((n) => n !== 'DIRECT' && n !== 'REJECT')
      .filter((n) => group.name !== 'GLOBAL' || (proxies.nodes[n]?.all.length ?? 0) === 0)
      .map((name) => {
        const hist = delayHistoryMap[name]
        const latestLocal = hist && hist.length > 0 ? hist[hist.length - 1] : null
        const delay = localDelays[name] ?? latestLocal ?? proxies.nodes[name]?.delay ?? 0
        return { name, delay }
      })
      .filter((x) => x.delay > 0)
      .sort((a, b) => a.delay - b.delay)
    if (candidates.length === 0) {
      notify('info', '请先测速后再自动择优')
      return
    }
    const best = candidates[0]
    void handleSelectNode(group.name, best.name).then((ok) => {
      if (ok && mountedRef.current) {
        notify('ok', `已切换至最低延迟节点「${best.name}」（${best.delay} ms）`)
      }
    })
  }

  const showLayoutStudio = layoutEditMode || studioOpenManual

  const activeStudioOverride = useMemo(() => {
    for (const g of visibleGroups) {
      const activeName = g.now
      if (!activeName) continue
      const ipInfo = nodeProbeSnap.entries[activeName]
      const detail = proxies.nodes[activeName]
      if (ipInfo?.ip && detail && isProberEligibleNode(activeName, detail)) {
        return {
          group: g,
          nodeName: activeName,
          detail,
          resolvedDialerNow: resolveDialerNow(detail.dialerProxy, proxies.nodes),
          ipInfo
        }
      }
    }
    return null
  }, [visibleGroups, nodeProbeSnap.entries, proxies.nodes])

  const applyCardLayout = useCallback(
    (nextLayout: ProxyNodeCardLayout) => {
      void patchAdvanced({
        proxyNodeLayout: nextLayout,
        proxyNodeFields: layoutToLegacyNodeFields(nextLayout)
      }).catch(() => undefined)
    },
    [patchAdvanced]
  )

  return (
    <div ref={containerRef} className="space-y-4">
      {showLayoutStudio && (
        <NodeCardLayoutStudio
          layout={adv.proxyNodeLayout}
          partLabels={PROXY_NODE_PART_LABELS}
          autoProbeOnHover={adv.autoProbeOnHover}
          density={adv.proxyCardDensity}
          previewOverride={activeStudioOverride}
          onChangeLayout={applyCardLayout}
          onChangeAutoProbe={(next) =>
            void patchAdvanced({ autoProbeOnHover: next }).catch(() => undefined)
          }
          onChangeDensity={(next) =>
            void patchAdvanced({ proxyCardDensity: next }).catch(() => undefined)
          }
          onClose={studioOpenManual && !layoutEditMode ? () => setStudioOpenManual(false) : undefined}
          renderPreviewCard={(sample) => (
            <ProxyNodeCard
              group={sample.group}
              nodeName={sample.nodeName}
              detail={sample.detail}
              resolvedDialerNow={sample.resolvedDialerNow}
              ipInfo={sample.ipInfo}
              cardLayout={sample.cardLayout}
              selected
              selectable={false}
              testing={false}
              density={sample.density}
              preview
            />
          )}
        />
      )}
      {settings?.proxyMode === 'direct' && (
        <div
          className="sx-card px-4 py-2.5 text-xs text-[var(--amber-ink)] bg-[var(--amber-bg)] border border-[var(--amber)]/30"
          role="status"
        >
          当前处于直连模式（Direct），所有连接将直接出站；切换为「规则」或「全局」模式后策略组生效。
        </div>
      )}
      {/* Sparkle Control Toolbar */}
      <div className="sx-card p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
            <span className="font-semibold text-[var(--ink)]">{visibleGroups.length} 个策略组</span>
            <span>·</span>
            <span>{nativeNodeSet.size} 个订阅节点</span>
            {chains.filter((c) => c.enabled).length > 0 && (
              <>
                <span>·</span>
                <span className="text-[var(--brand-text)] font-medium">
                  {chains.filter((c) => c.enabled).length} 条自定义链式
                </span>
              </>
            )}
            {nativeDialerNodes.length > 0 && (
              <>
                <span>·</span>
                <span>{nativeDialerNodes.length} 条原订阅链式节点</span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                data-page-search="true"
                data-testid="proxies-global-search"
                value={globalSearch}
                onChange={(e) => setGlobalSearch(e.target.value)}
                placeholder="全局搜索节点..."
                className="sx-input pl-8 pr-7 py-1 text-xs w-44 sm:w-52 h-8"
              />
              {globalSearch && (
                <button
                  type="button"
                  aria-label="清空全局搜索"
                  onClick={() => setGlobalSearch('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--muted)] hover:text-[var(--ink)] bg-transparent border-0 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            <SegmentedTabs<'default' | 'delay' | 'name'>
              size="xs"
              role="group"
              ariaLabel="节点排序"
              value={adv.proxySortMode}
              onChange={(v) => void patchAdvanced({ proxySortMode: v }).catch(() => undefined)}
              options={[
                { value: 'default', label: '默认' },
                { value: 'delay', label: '延迟' },
                { value: 'name', label: '名称' }
              ]}
            />

            <div className="hidden sm:inline-flex">
              <SegmentedTabs<string>
                size="xs"
                role="group"
                ariaLabel="卡片列数"
                value={String(adv.proxyColumns)}
                onChange={(v) => void patchAdvanced({ proxyColumns: Number(v) }).catch(() => undefined)}
                options={[
                  { value: '0', label: '自适应' },
                  { value: '1', label: '1列' },
                  { value: '2', label: '2列' },
                  { value: '3', label: '3列' },
                  { value: '4', label: '4列' },
                  { value: '5', label: '5列' }
                ]}
              />
            </div>

            <SegmentedTabs<'compact' | 'standard' | 'comfortable'>
              size="xs"
              role="group"
              ariaLabel="卡片密度"
              value={adv.proxyCardDensity}
              onChange={(v) => void patchAdvanced({ proxyCardDensity: v }).catch(() => undefined)}
              options={[
                { value: 'compact', label: '紧凑' },
                { value: 'standard', label: '标准' },
                { value: 'comfortable', label: '宽松' }
              ]}
            />

            <button
              type="button"
              className="sx-btn text-xs"
              disabled={testingAll || visibleGroups.length === 0}
              onClick={() => void handleTestAllGroups()}
            >
              <Zap className={`w-3.5 h-3.5 ${testingAll || Object.keys(testingGroups).length > 0 ? 'animate-pulse text-[var(--brand)]' : ''}`} />
              <span>{testingAll ? '测速中...' : '全部测速'}</span>
            </button>
            <button
              type="button"
              data-testid="proxies-batch-ippure-btn"
              className="sx-btn text-xs"
              onClick={handleBatchProbeIppure}
              title="后台非阻塞探测展开组内节点出口 IPPure 信息"
            >
              <Globe className={`w-3.5 h-3.5 ${nodeProbeSnap.queuePending > 0 ? 'animate-spin text-[var(--brand)]' : ''}`} />
              <span>{nodeProbeSnap.queuePending > 0 ? `探测 IP (${nodeProbeSnap.queuePending})` : '测出口 IP'}</span>
            </button>
            <button
              type="button"
              data-testid="proxies-hover-autoprobe-toggle"
              aria-pressed={adv.autoProbeOnHover}
              className={`sx-btn text-xs ${
                adv.autoProbeOnHover
                  ? 'border-[var(--brand-line)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : ''
              }`}
              onClick={() =>
                void patchAdvanced({ autoProbeOnHover: !adv.autoProbeOnHover }).catch(() => undefined)
              }
              title="开启后鼠标悬停节点自动静默测速与探测 IPPure；选中节点始终自动测速并探测信息"
            >
              <Radar className="w-3.5 h-3.5" />
              <span>悬停自动探测</span>
            </button>
            <button
              type="button"
              data-testid="proxies-tags-btn"
              className={`sx-btn text-xs ${
                activeTagFilter
                  ? 'border-[var(--brand-line)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : ''
              }`}
              onClick={() => {
                setTagRuleError(null)
                setTagModalOpen(true)
              }}
              title="自定义正则节点标签规则"
            >
              <Tag className="w-3.5 h-3.5" />
              <span>节点标签</span>
            </button>
            <button
              type="button"
              data-testid="proxies-layout-studio-toggle"
              aria-pressed={showLayoutStudio}
              className={`sx-btn text-xs ${
                showLayoutStudio
                  ? 'border-[var(--brand-line)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : ''
              }`}
              onClick={() => setStudioOpenManual((v) => !v)}
              title="打开节点卡片可视化拖拽排版工作台"
            >
              <span>可视化排版</span>
            </button>
            <ModuleCustomizerPopover
              buttonLabel="卡片字段"
              title="节点卡片信息显示与排序"
              items={PROXY_NODE_FIELD_DEFS}
              orderedIds={fieldOrderDraft}
              visibleIds={layoutToLegacyNodeFields(adv.proxyNodeLayout)}
              onChangeVisible={(nextVisible) => {
                const nextSet = new Set(nextVisible)
                const orderedVisible = fieldOrderDraft.filter((id) => nextSet.has(id))
                const nextHidden: ProxyNodeAbovePurityId[] = []
                const cur = adv.proxyNodeLayout
                for (const id of [...cur.left, ...cur.right, ...cur.hidden]) {
                  if (id !== 'title' && !nextSet.has(id)) nextHidden.push(id)
                }
                const nextLeft = [...cur.left, ...cur.hidden].filter(
                  (id) =>
                    !nextHidden.includes(id) &&
                    (cur.left.includes(id) ||
                      (!cur.right.includes(id) &&
                        DEFAULT_PROXY_NODE_CARD_LAYOUT.left.includes(id)))
                )
                const nextRight = [...cur.right, ...cur.hidden].filter(
                  (id) =>
                    !nextHidden.includes(id) &&
                    !nextLeft.includes(id) &&
                    (cur.right.includes(id) ||
                      DEFAULT_PROXY_NODE_CARD_LAYOUT.right.includes(id))
                )
                const nextLayout = normalizeProxyNodeCardLayout({
                  left: nextLeft,
                  right: nextRight,
                  hidden: nextHidden,
                  showPurity: nextSet.has('purity')
                })
                void patchAdvanced({
                  proxyNodeFields: orderedVisible,
                  proxyNodeLayout: nextLayout
                }).catch(() => undefined)
              }}
              onChangeOrder={(nextOrder) => {
                setFieldOrderDraft(nextOrder)
                const cur = adv.proxyNodeLayout
                const visibleSet = new Set(layoutToLegacyNodeFields(cur))
                const leftSet = new Set(cur.left)
                const rightSet = new Set(cur.right)
                const nextLeft: ProxyNodeAbovePurityId[] = []
                const nextRight: ProxyNodeAbovePurityId[] = []
                if (leftSet.has('title')) nextLeft.push('title')
                for (const id of nextOrder) {
                  if (id === 'purity') continue
                  if (leftSet.has(id as ProxyNodeAbovePurityId)) {
                    nextLeft.push(id as ProxyNodeAbovePurityId)
                  }
                }
                if (rightSet.has('title')) nextRight.push('title')
                for (const id of nextOrder) {
                  if (id === 'purity') continue
                  if (rightSet.has(id as ProxyNodeAbovePurityId)) {
                    nextRight.push(id as ProxyNodeAbovePurityId)
                  }
                }
                const nextLayout = normalizeProxyNodeCardLayout({
                  left: nextLeft,
                  right: nextRight,
                  hidden: cur.hidden,
                  showPurity: cur.showPurity
                })
                void patchAdvanced({
                  proxyNodeFields: nextOrder.filter((id) => visibleSet.has(id)),
                  proxyNodeLayout: nextLayout
                }).catch(() => undefined)
              }}
              onReset={() => {
                setFieldOrderDraft(PROXY_NODE_FIELD_DEFS.map((d) => d.id))
                void patchAdvanced({
                  proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
                  proxyNodeLayout: {
                    left: [...DEFAULT_PROXY_NODE_CARD_LAYOUT.left],
                    right: [...DEFAULT_PROXY_NODE_CARD_LAYOUT.right],
                    hidden: [],
                    showPurity: true
                  }
                }).catch(() => undefined)
              }}
              testId="proxies-node-fields-customizer"
            />
            <button
              type="button"
              className={`sx-btn text-xs ${hideTimeout ? 'sx-btn-primary' : ''}`}
              onClick={() => setHideTimeout((v) => !v)}
            >
              <EyeOff className="w-3.5 h-3.5" />
              <span>隐藏超时</span>
            </button>
            <button type="button" className="sx-btn text-xs" onClick={() => toggleAllGroups(true)}>
              <UnfoldVertical className="w-3.5 h-3.5" />
              <span>展开</span>
            </button>
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => toggleAllGroups(false)}
            >
              <FoldVertical className="w-3.5 h-3.5" />
              <span>收起</span>
            </button>
            <ModuleCustomizerPopover
              buttonLabel="代理组管理"
              title="代理组显示与排序"
              items={allNonMetaGroups.map((g) => ({ id: g.name, label: g.name }))}
              orderedIds={allNonMetaGroups.map((g) => g.name)}
              visibleIds={visibleGroupNames}
              onChangeVisible={(nextVisible) => {
                const nextSet = new Set(nextVisible)
                const currentNames = new Set(allNonMetaGroups.map((g) => g.name))
                const otherHidden = adv.hiddenProxyGroups.filter((n) => !currentNames.has(n))
                const nextHidden = [
                  ...otherHidden,
                  ...allNonMetaGroups.map((g) => g.name).filter((n) => !nextSet.has(n))
                ]
                void patchAdvanced({ hiddenProxyGroups: nextHidden }).catch(() => undefined)
              }}
              onChangeOrder={(nextOrder) => {
                void patchAdvanced({ proxyGroupOrder: nextOrder }).catch(() => undefined)
              }}
              onReset={() => {
                void patchAdvanced({ proxyGroupOrder: [], hiddenProxyGroups: [] }).catch(
                  () => undefined
                )
              }}
              testId="proxies-group-customizer"
            />
            <button
              type="button"
              className="sx-btn sx-btn-primary text-xs"
              onClick={() => setPage('chains')}
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>前往链式代理</span>
            </button>
          </div>
        </div>

        {(() => {
          const locateGroups =
            globalSearch.trim() === ''
              ? visibleGroups
              : visibleGroups.filter((g) => {
                  const idx = renderedGroups.findIndex((rg) => rg.name === g.name)
                  return idx >= 0 && (filteredItemsPerGroup[idx]?.items.length ?? 0) > 0
                })
          if (locateGroups.length === 0) return null
          return (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[var(--line)]/60">
              <span className="text-[11px] text-[var(--muted)] mr-1">快速定位：</span>
              {locateGroups.map((g) => (
                <button
                  key={g.name}
                  type="button"
                  aria-label={`定位到 ${g.name}`}
                  onClick={() => handleLocateGroup(g)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border bg-[var(--surface-2)] hover:bg-[var(--brand-soft)] hover:text-[var(--brand-text)] cursor-pointer transition-colors"
                >
                  <span className="truncate max-w-[120px]">
                    <FlagText text={g.name} inferMissingFlag size="xs" />
                  </span>
                  {g.now && (
                    <span className="text-[10px] text-[var(--brand-text)] truncate max-w-[90px]">
                      · <FlagText text={g.now} inferMissingFlag size="xs" />
                    </span>
                  )}
                </button>
              ))}
            </div>
          )
        })()}
      </div>

      {uniqueTagLabels.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="proxies-tag-filter-bar">
          <button
            type="button"
            aria-pressed={activeTagFilter === null}
            onClick={() => setActiveTagFilter(null)}
            className={`text-[11px] px-2.5 py-0.5 rounded-full border cursor-pointer ${
              activeTagFilter === null
                ? 'bg-[var(--brand-soft)] border-[var(--brand-line)] text-[var(--brand-text)] font-medium'
                : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)]'
            }`}
          >
            全部标签
          </button>
          {uniqueTagLabels.map((lbl) => (
            <button
              key={lbl}
              type="button"
              aria-pressed={activeTagFilter === lbl}
              onClick={() => setActiveTagFilter((cur) => (cur === lbl ? null : lbl))}
              className={`text-[11px] px-2.5 py-0.5 rounded-full border cursor-pointer ${
                activeTagFilter === lbl
                  ? 'bg-[var(--brand-soft)] border-[var(--brand-line)] text-[var(--brand-text)] font-medium'
                  : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)]'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>
      )}

      {/* Smooth CSS Grid Accordion Proxy Groups (Zero unmount flicker) */}
      <div className="space-y-2.5">
        {visibleGroups.length === 0 ? (
          <div className="sx-card p-8 text-center text-sm text-[var(--muted)]">
            暂无可展示的代理组。请先在「订阅配置」导入 Clash YAML 订阅并启动内核。
          </div>
        ) : globalSearch.trim() !== '' &&
          filteredItemsPerGroup.every((entry) => entry.items.length === 0) ? (
          <div className="sx-card p-8 text-center text-sm text-[var(--muted)]">
            未找到匹配的代理节点（“{globalSearch.trim()}”）
          </div>
        ) : (
          renderedGroups.map((group, index) => {
            const gqActive = globalSearch.trim() !== ''
            const { items, hiddenCount } = filteredItemsPerGroup[index] || {
              items: [],
              hiddenCount: 0
            }
            if (gqActive && items.length === 0) return null
            const isOpen = gqActive ? true : !!proxyOpenGroups[group.name]
            const shouldMountBody = isOpen || everOpenedGroups.has(group.name)
            const dragProps = groupReorder.bindDragSource(group.name)

            return (
              <div
                key={group.name}
                ref={(el) => {
                  groupRefs.current[group.name] = el
                }}
                data-testid={`proxy-group-${group.name}`}
                className="space-y-1 transition-all"
              >
                <div
                  {...dragProps}
                  className={`sx-card px-4 py-3 flex items-center justify-between gap-2 hover:border-[var(--brand-line)] transition-all select-none overflow-hidden ${
                    layoutEditMode ? 'ring-1 ring-dashed ring-[var(--brand)]/50 cursor-grab' : ''
                  }`}
                >
                  <div
                    role="button"
                    tabIndex={gqActive ? -1 : 0}
                    aria-expanded={isOpen}
                    aria-disabled={gqActive || undefined}
                    className={`flex items-center gap-2 min-w-0 flex-1 overflow-hidden rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-inset ${
                      gqActive ? 'cursor-default' : 'cursor-pointer'
                    }`}
                    onClick={() => {
                      if (gqActive) return
                      if (groupReorder.shouldSuppressClick(group.name)) return
                      toggleGroup(group.name)
                    }}
                    onKeyDown={(e) => {
                      if (gqActive || e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        toggleGroup(group.name)
                      }
                    }}
                  >
                    <GripVertical className="w-3.5 h-3.5 text-[var(--muted)]/60 shrink-0" />
                    <span className="font-semibold text-sm text-[var(--ink)] truncate">
                      <FlagText text={group.name} inferMissingFlag size="sm" />
                    </span>
                    <span className="inline-flex items-center leading-none text-[11px] px-2 py-1 rounded-full bg-[var(--surface-2)] text-[var(--muted)] shrink-0">
                      {group.groupType}
                    </span>
                    {gqActive && (
                      <span className="inline-flex items-center leading-none text-[10px] px-2 py-1 rounded-full bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium shrink-0">
                        匹配 {items.length}
                      </span>
                    )}
                    {group.groupType.toLowerCase() !== 'selector' && (
                      <span className="inline-flex items-center leading-none text-[10px] px-2 py-1 rounded-full bg-[var(--surface-2)] text-[var(--muted)] shrink-0">
                        自动选路
                      </span>
                    )}
                    <span className="inline-flex items-center leading-none text-xs px-2 py-1 rounded-md bg-[var(--brand-soft)] text-[var(--brand-text)] min-w-0 max-w-[130px] md:max-w-[240px]">
                      <span className="truncate inline-flex items-center gap-1">
                        当前: <FlagText text={group.now || '未选择'} inferMissingFlag size="xs" />
                      </span>
                    </span>
                  </div>

                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      data-reorder-ignore="true"
                      onClick={(e) => {
                        e.stopPropagation()
                        resetHiddenNodes(group.name)
                      }}
                      className="inline-flex items-center leading-none text-[10px] px-2 py-1 rounded-full bg-[var(--amber-bg)] text-[var(--amber-ink)] border-0 cursor-pointer shrink-0"
                      title="点击恢复显示该组全部隐藏节点"
                    >
                      显示已隐藏 {hiddenCount} 个节点
                    </button>
                  )}

                  {/* Exact Sparkle right-side action cluster: count pill -> search -> locate -> speed -> chevron */}
                  <div
                    className="flex items-center gap-0.5 shrink-0"
                    data-reorder-ignore="true"
                    data-testid={`proxy-group-actions-${group.name}`}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <span
                      data-testid={`proxy-group-count-${group.name}`}
                      className="mr-1.5 inline-flex items-center justify-center min-w-[26px] h-6 px-2 rounded-full bg-[var(--surface-2)] text-xs font-medium text-[var(--ink-2)] num leading-none"
                    >
                      {group.all.length}
                    </span>
                    {isOpen ? (
                      <CollapseInput
                        groupName={group.name}
                        value={groupSearch[group.name] || ''}
                        autoFocus={autoFocusSearchGroup === group.name}
                        onAutoFocusHandled={() =>
                          setAutoFocusSearchGroup((curr) =>
                            curr === group.name ? null : curr
                          )
                        }
                        onValueChange={(v) =>
                          setGroupSearch((prev) => ({ ...prev, [group.name]: v }))
                        }
                      />
                    ) : (
                      <button
                        type="button"
                        className="w-8 h-8 inline-flex items-center justify-center rounded-lg bg-transparent border-0 text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                        aria-label={`展开并搜索组内节点 ${group.name}`}
                        title="搜索组内节点"
                        onClick={() => {
                          setEverOpenedGroups((prev) =>
                            prev.has(group.name) ? prev : new Set(prev).add(group.name)
                          )
                          setProxyOpenGroups((prev) => ({ ...prev, [group.name]: true }))
                          setAutoFocusSearchGroup(group.name)
                        }}
                      >
                        <SparkleSearchIcon className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="w-8 h-8 inline-flex items-center justify-center rounded-lg bg-transparent border-0 text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                      aria-label={`定位到当前选中节点 ${group.name}`}
                      title="定位到当前选中节点"
                      onClick={() => handleLocateGroup(group)}
                    >
                      <SparkleLocationCrosshairsIcon className="w-[18px] h-[18px]" />
                    </button>
                    <button
                      type="button"
                      className="w-8 h-8 inline-flex items-center justify-center rounded-lg bg-transparent border-0 text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      aria-label={`测速策略组 ${group.name}`}
                      title="整组测速"
                      disabled={Boolean(testingGroups[group.name])}
                      onClick={() => void handleTestGroup(group)}
                    >
                      {testingGroups[group.name] ? (
                        <Loader2 className="w-[18px] h-[18px] animate-spin text-[var(--brand)]" />
                      ) : (
                        <SparkleSpeedIcon className="w-[18px] h-[18px]" />
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={gqActive}
                      className="ml-0.5 w-8 h-8 inline-flex items-center justify-center rounded-lg bg-transparent border-0 text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                      onClick={() => {
                        if (gqActive) return
                        toggleGroup(group.name)
                      }}
                      title={gqActive ? '全局搜索中保持展开' : undefined}
                      aria-label={isOpen ? '收起代理组' : '展开代理组'}
                    >
                      <SparkleArrowBackIcon
                        className={`w-[18px] h-[18px] transition-transform duration-200 ${
                          isOpen ? '-rotate-90' : 'rotate-0'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Smooth CSS Grid accordion body */}
                <div
                  className="sx-accordion-grid"
                  data-open={isOpen ? 'true' : 'false'}
                  aria-hidden={!isOpen}
                  ref={(el) => {
                    if (el) {
                      el.toggleAttribute('inert', !isOpen)
                    }
                  }}
                >
                  <div className="sx-accordion-inner">
                    {shouldMountBody && (
                      <div className="pt-1.5 pb-1 px-0.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 leading-none text-[11px] px-2.5 py-1 rounded-full bg-[var(--surface-2)] hover:bg-[var(--soft)] text-[var(--ink-2)] border border-[var(--line)] cursor-pointer transition-colors"
                            aria-label={`筛选常用节点 ${group.name}`}
                            title="筛选常用节点"
                            onClick={() => {
                              setCurateSearch('')
                              setCurateGroupName(group.name)
                            }}
                          >
                            <Filter className="w-3 h-3" />
                            <span>筛选常用节点</span>
                          </button>
                          {group.groupType.toLowerCase() === 'selector' && (
                            <button
                              type="button"
                              className="inline-flex items-center leading-none text-[11px] px-2.5 py-1 rounded-full bg-[var(--surface-2)] hover:bg-[var(--brand-soft)] hover:text-[var(--brand-text)] text-[var(--ink-2)] border border-[var(--line)] cursor-pointer transition-colors"
                              aria-label={`自动择优 ${group.name}`}
                              title="切换至该组延迟最低节点"
                              onClick={() => handlePickFastestNode(group)}
                            >
                              择优切换最快节点
                            </button>
                          )}
                        </div>
                        <div
                          className="grid gap-2.5"
                          style={{ gridTemplateColumns: `repeat(${effectiveCols}, minmax(0, 1fr))` }}
                        >
                          {items.length === 0 ? (
                            <div className="text-xs text-[var(--muted)] py-3 px-2">无匹配节点</div>
                          ) : (
                            items.map((nodeName) => (
                              <ProxyNodeCard
                                key={`${group.name}-${nodeName}`}
                                group={group}
                                nodeName={nodeName}
                                detail={proxies.nodes[nodeName]}
                                resolvedDialerNow={resolveDialerNow(
                                  proxies.nodes[nodeName]?.dialerProxy,
                                  proxies.nodes
                                )}
                                delayOverride={localDelays[nodeName]}
                                ipInfo={nodeProbeSnap.entries[nodeName]}
                                probingIp={Boolean(nodeProbeSnap.probingNodes[nodeName])}
                                cardLayout={adv.proxyNodeLayout}
                                selected={group.now === nodeName}
                                selectable={group.groupType.toLowerCase() === 'selector'}
                                testing={!!testingNodes[nodeName]}
                                density={adv.proxyCardDensity}
                                customTags={
                                  compiledTagRules.length > 0
                                    ? matchCompiledNodeTags(nodeName, compiledTagRules)
                                    : undefined
                                }
                                onRegisterRef={registerNodeRef}
                                onSelect={stableSelectNode}
                                onTest={stableTestNode}
                                onHoverStart={handleCardHoverStart}
                                onHoverEnd={handleCardHoverEnd}
                              />
                            ))
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )
          })
        )}
      </div>

      {/* Per-group node curation modal */}
      <Modal
        open={curateGroup !== null}
        title={curateGroup ? `筛选常用节点 · ${curateGroup.name}` : '筛选常用节点'}
        subtitle="隐藏不常用节点以保持界面清爽；当前已选中的节点始终保留可见"
        widthClass="max-w-lg"
        onClose={() => setCurateGroupName(null)}
        footer={
          curateGroup ? (
            <>
              <button
                type="button"
                className="sx-btn text-xs"
                onClick={() => keepLowLatencyOnly(curateGroup)}
              >
                仅保留低延迟
              </button>
              <button
                type="button"
                className="sx-btn text-xs"
                onClick={() => resetHiddenNodes(curateGroup.name)}
              >
                全选显示
              </button>
              <button
                type="button"
                className="sx-btn sx-btn-primary text-xs"
                onClick={() => setCurateGroupName(null)}
              >
                完成
              </button>
            </>
          ) : null
        }
      >
        {curateGroup && (
          <div className="space-y-3">
            <input
              type="text"
              className="sx-input text-xs"
              placeholder="筛选节点名称..."
              value={curateSearch}
              onChange={(e) => setCurateSearch(e.target.value)}
            />
            <div className="max-h-72 overflow-y-auto divide-y divide-[var(--line)] border border-[var(--line)] rounded-xl">
              {curateGroup.all
                .filter((n) => n.toLowerCase().includes(curateSearch.trim().toLowerCase()))
                .map((nodeName) => {
                  const hiddenList = adv.hiddenProxyNodes[curateGroup.name] ?? []
                  const isActive = nodeName === curateGroup.now
                  const visible = isActive || !hiddenList.includes(nodeName)
                  const d = localDelays[nodeName] ?? proxies.nodes[nodeName]?.delay
                  return (
                    <div
                      key={nodeName}
                      className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="truncate font-medium text-[var(--ink)]">
                          <FlagText text={nodeName} inferMissingFlag size="xs" />
                        </span>
                        {isActive && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] shrink-0">
                            当前选中
                          </span>
                        )}
                        {d !== null && d !== undefined && d >= 0 && (
                          <span className={`num text-[11px] shrink-0 ${delayColorClass(d)}`}>
                            {d === 0 ? '超时' : `${d} ms`}
                          </span>
                        )}
                      </div>
                      <ToggleSwitch
                        checked={visible}
                        disabled={isActive}
                        ariaLabel={`显示节点 ${nodeName}`}
                        onChange={() => toggleHiddenNode(curateGroup.name, nodeName)}
                      />
                    </div>
                  )
                })}
            </div>
          </div>
        )}
      </Modal>

      {/* Custom regex node tag rules modal */}
      <Modal
        open={tagModalOpen}
        title="自定义正则节点标签"
        subtitle={`最多 ${MAX_NODE_TAG_RULES} 条规则，标签 <= ${MAX_NODE_TAG_LABEL} 字符，正则 <= ${MAX_NODE_TAG_PATTERN} 字符（仅本地保存）`}
        onClose={() => setTagModalOpen(false)}
        widthClass="max-w-lg"
      >
        <div className="space-y-3" data-testid="proxies-tags-modal">
          {tagRuleError && (
            <div
              role="alert"
              data-testid="proxies-tag-error"
              className="text-xs text-[var(--red-ink)] bg-[var(--red-bg)] px-3 py-2 rounded-lg"
            >
              {tagRuleError}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const label = tagLabelDraft.trim()
              const pattern = tagPatternDraft.trim()
              if (!label || label.length > MAX_NODE_TAG_LABEL) {
                setTagRuleError(`标签名称长度必须为 1–${MAX_NODE_TAG_LABEL} 字符`)
                return
              }
              if (!pattern) {
                setTagRuleError('请输入匹配正则表达式')
                return
              }
              if (nodeTagRules.length >= MAX_NODE_TAG_RULES) {
                setTagRuleError(`最多支持 ${MAX_NODE_TAG_RULES} 条标签规则`)
                return
              }
              const check = safeCompileRegex(pattern, MAX_NODE_TAG_PATTERN)
              if (check.error || !check.regex) {
                setTagRuleError(check.error ?? '正则表达式无效')
                return
              }
              const next: NodeTagRule[] = [
                ...nodeTagRules,
                { id: `tag-${Date.now().toString(36)}`, label, pattern }
              ]
              setNodeTagRules(next)
              saveNodeTagRules(next)
              setTagLabelDraft('')
              setTagPatternDraft('')
              setTagRuleError(null)
            }}
            className="grid grid-cols-1 sm:grid-cols-[120px_1fr_auto] gap-2"
          >
            <input
              type="text"
              data-testid="proxies-tag-label-input"
              aria-label="标签名称"
              maxLength={MAX_NODE_TAG_LABEL}
              value={tagLabelDraft}
              onChange={(e) => {
                setTagLabelDraft(e.target.value)
                if (tagRuleError) setTagRuleError(null)
              }}
              placeholder="标签，如 HK"
              className="sx-input text-xs"
            />
            <input
              type="text"
              data-testid="proxies-tag-pattern-input"
              aria-label="匹配正则表达式"
              maxLength={MAX_NODE_TAG_PATTERN + 1}
              value={tagPatternDraft}
              onChange={(e) => {
                setTagPatternDraft(e.target.value)
                if (tagRuleError) setTagRuleError(null)
              }}
              placeholder="正则，如 香港|HK"
              className="sx-input font-mono text-xs"
            />
            <button
              type="submit"
              data-testid="proxies-tag-add-btn"
              className="sx-btn sx-btn-primary text-xs"
            >
              添加
            </button>
          </form>
          {nodeTagRules.length === 0 ? (
            <div className="text-xs text-[var(--ink-2)] py-4 text-center">
              暂无自定义标签规则
            </div>
          ) : (
            <div className="space-y-1.5">
              {nodeTagRules.map((rule) => (
                <div
                  key={rule.id}
                  className="sx-card-subtle px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="text-[11px] px-2 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium shrink-0">
                      {rule.label}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--ink-2)] truncate">
                      /{rule.pattern}/i
                    </span>
                  </div>
                  <button
                    type="button"
                    aria-label={`删除标签规则 ${rule.label}`}
                    className="sx-btn text-xs min-h-[26px] px-2 text-[var(--red-ink)]"
                    onClick={() => {
                      const next = nodeTagRules.filter((r) => r.id !== rule.id)
                      setNodeTagRules(next)
                      saveNodeTagRules(next)
                      if (activeTagFilter === rule.label && !next.some((r) => r.label === rule.label)) {
                        setActiveTagFilter(null)
                      }
                    }}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
