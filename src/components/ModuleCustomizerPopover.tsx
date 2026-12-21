import { ArrowDown, ArrowUp, Eye, EyeOff, GripVertical, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { usePointerReorder } from '../hooks/usePointerReorder'

export interface CustomizerItemDef {
  id: string
  label: string
  description?: string
  locked?: boolean
}

interface ModuleCustomizerPopoverProps {
  buttonLabel?: string
  title?: string
  items: ReadonlyArray<CustomizerItemDef>
  orderedIds: readonly string[]
  visibleIds: readonly string[]
  allowReorder?: boolean
  onChangeVisible: (nextVisible: string[]) => void
  onChangeOrder?: (nextOrder: string[]) => void
  onReset: () => void
  align?: 'left' | 'right'
  testId?: string
}

export function ModuleCustomizerPopover({
  buttonLabel = '显示与排序',
  title = '模块显示与顺序',
  items,
  orderedIds,
  visibleIds,
  allowReorder = true,
  onChangeVisible,
  onChangeOrder,
  onReset,
  align = 'right',
  testId
}: ModuleCustomizerPopoverProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number }>({
    left: 8,
    top: 48,
    maxHeight: 380
  })

  const updateCoords = useCallback(() => {
    const btn = triggerRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || 1200
    const vh = window.innerHeight || 800
    const width = Math.min(280, Math.max(200, vw - 16))
    const rawLeft = align === 'right' ? rect.right - width : rect.left
    const left = Math.max(8, Math.min(rawLeft, Math.max(8, vw - width - 8)))
    const spaceBelow = Math.max(0, vh - rect.bottom - 12)
    const spaceAbove = Math.max(0, rect.top - 12)
    const flipped = spaceBelow < 240 && spaceAbove > spaceBelow
    if (flipped) {
      setCoords({
        left,
        bottom: vh - rect.top + 6,
        maxHeight: Math.max(160, Math.min(380, spaceAbove))
      })
    } else {
      setCoords({
        left,
        top: rect.bottom + 6,
        maxHeight: Math.max(180, Math.min(380, spaceBelow))
      })
    }
  }, [align])

  useLayoutEffect(() => {
    if (!open) return
    updateCoords()
  }, [open, updateCoords])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    const onReposition = (e: Event) => {
      if (e.type === 'scroll' && e.target instanceof Node && panelRef.current?.contains(e.target)) {
        return
      }
      updateCoords()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
    }
  }, [open, updateCoords])

  const itemMap = useMemo(() => new Map(items.map((it) => [it.id, it])), [items])

  const resolvedOrder = useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const id of orderedIds) {
      if (itemMap.has(id) && !seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
    for (const it of items) {
      if (!seen.has(it.id)) {
        seen.add(it.id)
        out.push(it.id)
      }
    }
    return out
  }, [itemMap, items, orderedIds])

  const visibleSet = useMemo(() => new Set(visibleIds), [visibleIds])

  const reorder = usePointerReorder<string>({
    groupId: `customizer-${testId ?? title}`,
    items: resolvedOrder,
    disabled: !open || !allowReorder || !onChangeOrder,
    onReorder: (next) => {
      onChangeOrder?.(next)
    }
  })

  const displayOrder = reorder.previewOrder ?? resolvedOrder

  const toggleItem = (id: string) => {
    const def = itemMap.get(id)
    if (def?.locked) return
    const next = new Set(visibleIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onChangeVisible(Array.from(next))
  }

  const moveBy = (id: string, delta: -1 | 1) => {
    if (!onChangeOrder) return
    const idx = resolvedOrder.indexOf(id)
    const target = idx + delta
    if (idx < 0 || target < 0 || target >= resolvedOrder.length) return
    const next = [...resolvedOrder]
    ;[next[idx], next[target]] = [next[target], next[idx]]
    onChangeOrder(next)
  }

  const popoverEl = open ? (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={title}
      style={{
        position: 'fixed',
        zIndex: 'var(--z-select-menu)' as unknown as number,
        left: `${coords.left}px`,
        top: coords.top !== undefined ? `${coords.top}px` : 'auto',
        bottom: coords.bottom !== undefined ? `${coords.bottom}px` : 'auto',
        width: 'min(280px, calc(100vw - 16px))',
        maxHeight: `${coords.maxHeight}px`,
        backdropFilter: 'var(--popover-blur)',
        WebkitBackdropFilter: 'var(--popover-blur)'
      }}
      className="flex flex-col rounded-xl border border-[var(--line-strong)] bg-[var(--popover-surface)] shadow-[var(--shadow-lg)] p-3 space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[var(--line)] shrink-0">
        <span className="text-xs font-semibold text-[var(--ink)]">{title}</span>
        <button
          type="button"
          onClick={onReset}
          className="text-[11px] text-[var(--brand-text)] hover:underline inline-flex items-center gap-1 cursor-pointer"
        >
          <RotateCcw className="w-3 h-3" />
          恢复默认
        </button>
      </div>

      <div className="space-y-1 flex-1 min-h-0 max-h-[300px] overflow-y-auto pr-0.5">
        {displayOrder.map((id, idx) => {
          const def = itemMap.get(id)
          if (!def) return null
          const isVisible = def.locked || visibleSet.has(id)
          return (
            <div
              key={id}
              {...(allowReorder && onChangeOrder ? reorder.bindDragSource(id) : {})}
              className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 border transition-all ${
                isVisible
                  ? 'border-[var(--line)] bg-[var(--surface-2)]/60'
                  : 'border-dashed border-[var(--line)] opacity-60'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {allowReorder && onChangeOrder && (
                  <GripVertical className="w-3.5 h-3.5 text-[var(--muted)] shrink-0 cursor-grab active:cursor-grabbing" />
                )}
                <button
                  type="button"
                  data-reorder-ignore="true"
                  disabled={def.locked}
                  onClick={() => toggleItem(id)}
                  className="flex items-center gap-1.5 text-left min-w-0 cursor-pointer disabled:cursor-default"
                  aria-label={`${isVisible ? '隐藏' : '显示'} ${def.label}`}
                >
                  {isVisible ? (
                    <Eye className="w-3.5 h-3.5 text-[var(--brand-text)] shrink-0" />
                  ) : (
                    <EyeOff className="w-3.5 h-3.5 text-[var(--muted)] shrink-0" />
                  )}
                  <span className="text-xs text-[var(--ink)] truncate">{def.label}</span>
                </button>
              </div>

              {allowReorder && onChangeOrder && (
                <div className="flex items-center gap-0.5 shrink-0" data-reorder-ignore="true">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveBy(id, -1)}
                    className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-25 cursor-pointer"
                    aria-label={`上移 ${def.label}`}
                  >
                    <ArrowUp className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === displayOrder.length - 1}
                    onClick={() => moveBy(id, 1)}
                    className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-25 cursor-pointer"
                    aria-label={`下移 ${def.label}`}
                  >
                    <ArrowDown className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>
          )
        })}
      </div>
      {allowReorder && onChangeOrder && (
        <div className="text-[10px] text-[var(--muted)] pt-1 border-t border-[var(--line)] shrink-0">
          按住条目拖拽或点击箭头调整顺序，点击眼睛图标显示/隐藏
        </div>
      )}
    </div>
  ) : null

  return (
    <div ref={rootRef} className="relative inline-flex" data-testid={testId}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`sx-btn-sm text-xs ${
          open ? 'border-[var(--brand)] text-[var(--brand-text)] bg-[var(--brand-soft)]' : ''
        }`}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <SlidersHorizontal className="w-3.5 h-3.5" />
        <span>{buttonLabel}</span>
      </button>

      {popoverEl &&
        (typeof document !== 'undefined' ? createPortal(popoverEl, document.body) : popoverEl)}
    </div>
  )
}
