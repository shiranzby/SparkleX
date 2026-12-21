import { ChevronDown, ChevronRight, Link2, Network, Search, Shield } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { FlagText } from './FlagIcon'
import {
  MUX_OUTBOUND_NAME,
  OVERLAY_OUTBOUND_NAME,
  type ChainedProxyRule,
  type ProxiesSnapshot
} from '../types/sparklex'
import { getSynthesizedChainNodeNames } from '../utils/appRouting'

interface OutboundTargetPickerProps {
  value: string
  proxies: ProxiesSnapshot
  chains: ChainedProxyRule[]
  onChange: (nextTarget: string) => void
  ariaLabel?: string
  testId?: string
  className?: string
}

interface MenuCoords {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
}

const BUILTIN_ITEMS = [
  { value: 'DIRECT', label: '直连 (DIRECT)', badge: '内置' },
  { value: 'REJECT', label: '拦截 (REJECT)', badge: '内置' },
  { value: MUX_OUTBOUND_NAME, label: '⚡ 链路聚合（多网卡并发加速）', badge: '聚合' },
  { value: OVERLAY_OUTBOUND_NAME, label: '🌐 异地组网（EasyTier 免网卡直通）', badge: '组网' }
] as const

function resolveChainTargetMap(
  chains: ChainedProxyRule[],
  proxies: ProxiesSnapshot
): Map<string, string> {
  const synthesized = getSynthesizedChainNodeNames(proxies, chains)
  const existingNames = new Set<string>()
  for (const node of Object.values(proxies.nodes)) {
    if (node.all.length === 0 && !synthesized.has(node.name)) {
      existingNames.add(node.name)
    }
  }
  const map = new Map<string, string>()
  for (const c of chains) {
    if (!c.enabled) continue
    const cname = c.name.trim()
    if (!cname) continue
    const candidate = existingNames.has(cname) ? `⛓ ${cname}` : cname
    existingNames.add(candidate)
    map.set(c.id, candidate)
  }
  return map
}

export function formatOutboundSummary(value: string, proxies: ProxiesSnapshot, chains: ChainedProxyRule[]): string {
  const upper = value.toUpperCase()
  if (upper === 'DIRECT') return '直连 (DIRECT)'
  if (upper === 'REJECT') return '拦截 (REJECT)'
  if (value === MUX_OUTBOUND_NAME) return '⚡ 链路聚合（多网卡并发加速）'
  if (value === OVERLAY_OUTBOUND_NAME) return '🌐 异地组网（EasyTier 免网卡直通）'
  const chainTargetMap = resolveChainTargetMap(chains, proxies)
  const chainMatch = chains.find((c) => c.enabled && chainTargetMap.get(c.id) === value)
  if (chainMatch) return `⛓ ${chainMatch.name}`
  const isGroup = proxies.groups.some((g) => g.name === value)
  if (isGroup) return value
  // Check if concrete node belongs to a group
  const ownerGroup = proxies.groups.find((g) => !g.hidden && g.all.includes(value))
  if (ownerGroup) return `${ownerGroup.name} › ${value}`
  return value || '选择目标出口'
}

export function OutboundTargetPicker({
  value,
  proxies,
  chains,
  onChange,
  ariaLabel = '选择目标出口',
  testId,
  className = ''
}: OutboundTargetPickerProps) {
  const [open, setOpen] = useState(false)
  const [category, setCategory] = useState<string>('__builtins__')
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const [coords, setCoords] = useState<MenuCoords | null>(null)
  const listboxId = useId()
  const dialogId = useId()

  const rootRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const groups = useMemo(
    () => proxies.groups.filter((g) => !g.hidden && g.name !== 'GLOBAL'),
    [proxies.groups]
  )

  const enabledChains = useMemo(() => chains.filter((c) => c.enabled), [chains])
  const chainTargetMap = useMemo(
    () => resolveChainTargetMap(chains, proxies),
    [chains, proxies]
  )

  const updateCoords = useCallback(() => {
    const btn = btnRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || 1200
    const vh = window.innerHeight || 800
    const width = Math.min(Math.max(400, rect.width), Math.max(280, vw - 16))
    const left = Math.max(8, Math.min(rect.left, vw - width - 8))
    const spaceBelow = Math.max(0, vh - rect.bottom - 12)
    const spaceAbove = Math.max(0, rect.top - 12)
    if (spaceBelow < 240 && spaceAbove > spaceBelow) {
      setCoords({
        left,
        bottom: vh - rect.top + 6,
        width,
        maxHeight: Math.max(120, Math.min(340, spaceAbove))
      })
    } else {
      setCoords({
        left,
        top: rect.bottom + 6,
        width,
        maxHeight: Math.max(120, Math.min(340, spaceBelow))
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updateCoords()
  }, [open, updateCoords])

  useEffect(() => {
    if (!open) return
    const focusTimer = window.setTimeout(() => searchRef.current?.focus(), 0)
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
        btnRef.current?.focus()
      }
    }
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return
      updateCoords()
    }
    window.addEventListener('resize', updateCoords)
    window.addEventListener('scroll', onScroll, true)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      window.clearTimeout(focusTimer)
      window.removeEventListener('resize', updateCoords)
      window.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, updateCoords])

  const commit = (next: string) => {
    onChange(next)
    setOpen(false)
    btnRef.current?.focus()
  }

  const rightOptions = useMemo<
    Array<{ value: string; label: string; badge?: string; sublabel?: string }>
  >(() => {
    const q = query.trim().toLowerCase()
    const matchQ = (s: string) => !q || s.toLowerCase().includes(q)

    if (category === '__builtins__' || q !== '') {
      const base: Array<{ value: string; label: string; badge?: string; sublabel?: string }> = BUILTIN_ITEMS.map((b) => ({
        value: b.value,
        label: b.label,
        badge: b.badge
      }))
      for (const g of groups) {
        base.push({ value: g.name, label: g.name, badge: `${g.groupType} · ${g.all.length}` })
      }
      for (const c of enabledChains) {
        const targetValue = chainTargetMap.get(c.id) ?? c.name.trim()
        base.push({ value: targetValue, label: `⛓ ${c.name}`, badge: '链式代理' })
      }
      const matched = base.filter((o) => matchQ(o.label) || matchQ(o.value))
      if (q) {
        const seenNodes = new Set(matched.map((o) => o.value))
        for (const g of groups) {
          for (const nodeName of g.all) {
            if (seenNodes.has(nodeName)) continue
            if (!matchQ(nodeName)) continue
            seenNodes.add(nodeName)
            const detail = proxies.nodes[nodeName]
            const delay = detail?.delay
            const badge =
              delay !== null && delay !== undefined && delay > 0
                ? `${delay}ms`
                : delay === 0
                  ? '超时'
                  : detail?.proxyType || undefined
            matched.push({
              value: nodeName,
              label: nodeName,
              badge,
              sublabel: g.name
            })
          }
        }
      }
      return matched
    }

    if (category === '__chains__') {
      return enabledChains
        .map((c) => {
          const targetValue = chainTargetMap.get(c.id) ?? c.name.trim()
          const delay = proxies.nodes[targetValue]?.delay
          const badge =
            delay !== null && delay !== undefined && delay > 0
              ? `${delay}ms`
              : delay === 0
                ? '超时'
                : '链式'
          return {
            value: targetValue,
            label: `⛓ ${c.name}`,
            badge
          }
        })
        .filter((o) => matchQ(o.label) || matchQ(o.value))
    }

    const grp = groups.find((g) => g.name === category)
    if (!grp) return []
    const items: Array<{ value: string; label: string; badge?: string }> = [
      { value: grp.name, label: `整个代理组: ${grp.name}`, badge: '代理组' }
    ]
    for (const nodeName of grp.all) {
      const detail = proxies.nodes[nodeName]
      const delay = detail?.delay
      const badge =
        delay !== null && delay !== undefined && delay > 0
          ? `${delay}ms`
          : delay === 0
            ? '超时'
            : detail?.proxyType || undefined
      items.push({ value: nodeName, label: nodeName, badge })
    }
    return items.filter((o) => matchQ(o.label) || matchQ(o.value))
  }, [category, chainTargetMap, enabledChains, groups, proxies.nodes, query])

  useEffect(() => {
    setActiveIdx(0)
  }, [category, query, open])

  useEffect(() => {
    if (!open) return
    const activeEl = document.getElementById(`${listboxId}-opt-${activeIdx}`)
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIdx, listboxId])

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Tab') {
      setOpen(false)
      btnRef.current?.focus()
      return
    }
    if (rightOptions.length === 0) return
    const inSearch = e.target === searchRef.current
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => (i + 1) % rightOptions.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => (i - 1 + rightOptions.length) % rightOptions.length)
    } else if (!inSearch && e.key === 'Home') {
      e.preventDefault()
      setActiveIdx(0)
    } else if (!inSearch && e.key === 'End') {
      e.preventDefault()
      setActiveIdx(rightOptions.length - 1)
    } else if (e.key === 'Enter' && rightOptions[activeIdx]) {
      e.preventDefault()
      commit(rightOptions[activeIdx].value)
    }
  }

  const summary = formatOutboundSummary(value, proxies, chains)

  return (
    <div ref={rootRef} className={`cselect ${open ? 'open' : ''} ${className}`} data-testid={testId}>
      <button
        ref={btnRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        title={summary}
        onClick={() => {
          setQuery('')
          if (!open) {
            const isBuiltin = BUILTIN_ITEMS.some((b) => b.value.toUpperCase() === value.toUpperCase())
            if (isBuiltin) {
              setCategory('__builtins__')
            } else if (
              enabledChains.some((c) => (chainTargetMap.get(c.id) ?? c.name.trim()) === value)
            ) {
              setCategory('__chains__')
            } else {
              const owningGroup = groups.find(
                (g) => g.name !== value && g.all.includes(value)
              )
              setCategory(owningGroup ? owningGroup.name : '__builtins__')
            }
          }
          setOpen((v) => !v)
        }}
        className="cselect-btn text-xs"
      >
        <span className="truncate inline-flex items-center gap-1 min-w-0">
          {(() => {
            const sepIdx = summary.indexOf(' › ')
            if (sepIdx > 0) {
              const gPart = summary.slice(0, sepIdx)
              const nPart = summary.slice(sepIdx + 3)
              return (
                <>
                  <FlagText text={gPart} inferMissingFlag size="xs" className="truncate" />
                  <span className="shrink-0 opacity-60">›</span>
                  <FlagText text={nPart} inferMissingFlag size="xs" className="truncate" />
                </>
              )
            }
            return <FlagText text={summary} inferMissingFlag size="xs" className="truncate" />
          })()}
        </span>
        <ChevronDown className="cselect-arrow w-3.5 h-3.5 shrink-0" />
      </button>

      {open &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            id={dialogId}
            role="dialog"
            aria-label={ariaLabel}
            style={{
              position: 'fixed',
              left: `${coords.left}px`,
              top: coords.top !== undefined ? `${coords.top}px` : undefined,
              bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
              zIndex: 'var(--z-select-menu)' as unknown as number,
              backdropFilter: 'var(--popover-blur)',
              WebkitBackdropFilter: 'var(--popover-blur)'
            }}
            className="rounded-xl border border-[var(--line-strong)] bg-[var(--popover-surface)] shadow-[var(--shadow-lg)] overflow-hidden flex flex-col"
          >
            <div className="flex flex-1 min-h-0 max-h-[320px]">
              {/* Left Category Pane: Builtins / Chains / Proxy Groups */}
              <div className="w-[132px] sm:w-[148px] shrink-0 border-r border-[var(--line)] bg-[var(--surface-2)]/60 p-1.5 overflow-y-auto space-y-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setCategory('__builtins__')
                    setQuery('')
                  }}
                  className={`w-full flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg text-xs border-0 cursor-pointer transition-colors ${
                    category === '__builtins__'
                      ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] font-semibold'
                      : 'bg-transparent text-[var(--ink-2)] hover:bg-[var(--soft)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <Shield className="w-3 h-3 shrink-0" />
                    <span className="truncate">常用 / 动作</span>
                  </span>
                  <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />
                </button>

                {enabledChains.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCategory('__chains__')
                      setQuery('')
                    }}
                    className={`w-full flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg text-xs border-0 cursor-pointer transition-colors ${
                      category === '__chains__'
                        ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] font-semibold'
                        : 'bg-transparent text-[var(--ink-2)] hover:bg-[var(--soft)]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <Link2 className="w-3 h-3 shrink-0" />
                      <span className="truncate">链式代理</span>
                    </span>
                    <span className="text-[10px] opacity-70 num">{enabledChains.length}</span>
                  </button>
                )}

                {groups.length > 0 && (
                  <div className="pt-1 mt-1 border-t border-[var(--line)] space-y-0.5">
                    {groups.map((g) => (
                      <button
                        key={g.name}
                        type="button"
                        onClick={() => {
                          setCategory(g.name)
                          setQuery('')
                        }}
                        className={`w-full flex items-center justify-between gap-1 px-2 py-1.5 rounded-lg text-xs border-0 cursor-pointer transition-colors ${
                          category === g.name
                            ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] font-semibold'
                            : 'bg-transparent text-[var(--ink-2)] hover:bg-[var(--soft)]'
                        }`}
                      >
                        <span className="inline-flex items-center gap-1.5 truncate">
                          <Network className="w-3 h-3 shrink-0" />
                          <span className="truncate">
                            <FlagText text={g.name} inferMissingFlag size="xs" />
                          </span>
                        </span>
                        <span className="text-[10px] opacity-65 num shrink-0">{g.all.length}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Right Target Pane: Whole Group + Concrete Nodes */}
              <div className="flex-1 min-w-0 flex flex-col" onKeyDown={handleListKeyDown}>
                <div className="p-1.5 border-b border-[var(--line)]">
                  <div className="relative">
                    <Search className="w-3 h-3 text-[var(--muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      ref={searchRef}
                      type="text"
                      aria-label="筛选出口节点"
                      aria-controls={listboxId}
                      aria-activedescendant={
                        rightOptions[activeIdx] ? `${listboxId}-opt-${activeIdx}` : undefined
                      }
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="筛选代理组或具体节点..."
                      className="sx-input text-xs py-1 pl-7 min-h-[28px]"
                    />
                  </div>
                </div>

                <div
                  id={listboxId}
                  role="listbox"
                  aria-label={ariaLabel}
                  className="flex-1 overflow-y-auto p-1 space-y-0.5"
                >
                  {rightOptions.length === 0 ? (
                    <div className="py-6 text-center text-xs text-[var(--muted)]">无匹配出口</div>
                  ) : (
                    rightOptions.map((opt, idx) => {
                      const active = value === opt.value
                      const focused = idx === activeIdx
                      return (
                        <button
                          key={`${category}-${idx}-${opt.value}`}
                          id={`${listboxId}-opt-${idx}`}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={active}
                          onFocus={() => setActiveIdx(idx)}
                          onMouseEnter={() => setActiveIdx(idx)}
                          onClick={() => commit(opt.value)}
                          className={`cselect-opt w-full text-xs py-1.5 px-2.5 ${active ? 'active' : ''} ${
                            focused && !active ? 'bg-[var(--soft)]' : ''
                          }`}
                        >
                          <span className="flex items-center gap-1.5 min-w-0 flex-1">
                            <span className="truncate min-w-0">
                              <FlagText text={opt.label} inferMissingFlag size="xs" />
                            </span>
                            {opt.sublabel && (
                              <span
                                className="text-[10px] text-[var(--muted)] truncate max-w-[84px] shrink-0"
                                title={opt.sublabel}
                              >
                                ({opt.sublabel})
                              </span>
                            )}
                          </span>
                          {opt.badge && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--muted)] shrink-0 num">
                              {opt.badge}
                            </span>
                          )}
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
