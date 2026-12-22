import { CornerDownLeft, Search } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

export interface CommandPaletteAction {
  id: string
  group: string
  label: string
  keywords?: string
  hint?: string
  run: () => void | Promise<void>
}

interface CommandPaletteProps {
  open: boolean
  actions: CommandPaletteAction[]
  onClose: () => void
}

export function CommandPalette({ open, actions, onClose }: CommandPaletteProps) {
  const listboxId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const backdropPointerDownRef = useRef(false)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return actions
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        (a.keywords?.toLowerCase().includes(q) ?? false)
    )
  }, [actions, query])

  useEffect(() => {
    if (!open) return
    const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setActiveIdx(0)
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      if (prevActive && prevActive.isConnected) {
        prevActive.focus()
      }
    }
  }, [open])

  useEffect(() => {
    if (activeIdx >= filtered.length) {
      setActiveIdx(0)
    }
  }, [filtered.length, activeIdx])

  useEffect(() => {
    if (!open) return
    const el = optionRefs.current[activeIdx]
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIdx, filtered.length])

  if (!open) return null

  const activeItem = filtered[activeIdx]
  const activeOptionId = activeItem ? `${listboxId}-opt-${activeIdx}` : undefined

  const execute = (action: CommandPaletteAction | undefined) => {
    if (!action) return
    onClose()
    void Promise.resolve(action.run()).catch(() => undefined)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === 'Tab') {
      const container = dialogRef.current
      if (!container) return
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      )
      if (focusables.length === 0) {
        e.preventDefault()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const cur = document.activeElement
      if (e.shiftKey && (cur === first || !container.contains(cur))) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (cur === last || !container.contains(cur))) {
        e.preventDefault()
        first.focus()
      }
      return
    }
    if (e.key === 'ArrowDown' && filtered.length > 0) {
      e.preventDefault()
      setActiveIdx((cur) => (cur + 1) % filtered.length)
      return
    }
    if (e.key === 'ArrowUp' && filtered.length > 0) {
      e.preventDefault()
      setActiveIdx((cur) => (cur - 1 + filtered.length) % filtered.length)
      return
    }
    if (e.key === 'Enter' && filtered.length > 0) {
      e.preventDefault()
      execute(filtered[activeIdx])
    }
  }

  const body = (
    <div
      data-testid="command-palette-backdrop"
      className="fixed inset-0 z-[var(--z-modal)] flex items-start justify-center pt-[12vh] p-4 bg-black/45 backdrop-blur-xs"
      onPointerDown={(e) => {
        backdropPointerDownRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        const shouldClose = backdropPointerDownRef.current && e.target === e.currentTarget
        backdropPointerDownRef.current = false
        if (shouldClose) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        data-testid="command-palette-dialog"
        onKeyDown={handleKeyDown}
        className="sx-modal-card sx-card w-full max-w-xl overflow-hidden flex flex-col max-h-[68vh]"
      >
        <div className="shrink-0 flex items-center gap-2.5 px-4 py-3 border-b border-[var(--line)]">
          <Search className="w-4 h-4 text-[var(--muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            data-testid="command-palette-input"
            aria-label="搜索页面或快捷命令"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIdx(0)
            }}
            placeholder="输入页面名称或命令（↑↓ 选择 · Enter 执行 · Esc 关闭）"
            className="flex-1 min-w-0 bg-transparent border-0 text-sm text-[var(--ink)] placeholder:text-[var(--muted)] focus:outline-none"
          />
          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--surface-2)] border border-[var(--line)] text-[var(--ink-2)] shrink-0">
            ESC
          </kbd>
        </div>

        <div
          id={listboxId}
          role="listbox"
          aria-label="命令列表"
          className="flex-1 min-h-0 overflow-y-auto p-2 space-y-0.5"
        >
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--ink-2)]">未找到匹配页面或命令</div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === activeIdx
              return (
                <button
                  key={item.id}
                  id={`${listboxId}-opt-${idx}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el
                  }}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-testid={`command-palette-item-${item.id}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => execute(item)}
                  className={`w-full text-left px-3 py-2 rounded-lg flex items-center justify-between gap-2 text-xs transition-colors border-0 cursor-pointer ${
                    active
                      ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                      : 'bg-transparent text-[var(--ink)] hover:bg-[var(--soft)]'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--ink-2)] shrink-0">
                      {item.group}
                    </span>
                    <span className="truncate font-medium">{item.label}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {item.hint && (
                      <span className="text-[10px] font-mono text-[var(--muted)]">{item.hint}</span>
                    )}
                    {active && <CornerDownLeft className="w-3.5 h-3.5 opacity-80" />}
                  </div>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(body, document.body) : body
}
