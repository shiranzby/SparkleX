import { Check, ChevronDown } from 'lucide-react'
import { FlagText } from './FlagIcon'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import { createPortal } from 'react-dom'

export interface CSelectOption {
  value: string
  label: string
  badge?: string
  hint?: string
}

interface CSelectProps {
  value: string
  options: CSelectOption[]
  onChange: (value: string) => void
  placeholder?: string
  searchable?: boolean
  disabled?: boolean
  ariaLabel?: string
  testId?: string
}

interface MenuCoords {
  left: number
  width: number
  maxHeight: number
  flipped: boolean
  top?: number
  bottom?: number
}

export function CSelect({
  value,
  options,
  onChange,
  placeholder = '请选择',
  searchable = false,
  disabled = false,
  ariaLabel,
  testId
}: CSelectProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [coords, setCoords] = useState<MenuCoords | null>(null)

  const listId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])

  const selected = useMemo(() => options.find((o) => o.value === value), [options, value])

  const filtered = useMemo(() => {
    if (!searchable || !query.trim()) return options
    const q = query.trim().toLowerCase()
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.hint && o.hint.toLowerCase().includes(q)) ||
        (o.badge && o.badge.toLowerCase().includes(q))
    )
  }, [options, searchable, query])

  const updateCoords = useCallback(() => {
    const btn = btnRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth || 1200
    const vh = window.innerHeight || 800
    const spaceBelow = Math.max(0, vh - rect.bottom - 12)
    const spaceAbove = Math.max(0, rect.top - 12)
    const flipped = spaceBelow < 210 && spaceAbove > spaceBelow
    const width = Math.min(Math.max(rect.width, searchable ? 260 : 160), Math.max(160, vw - 16))
    const left = Math.max(8, Math.min(rect.left, Math.max(8, vw - width - 8)))

    if (flipped) {
      setCoords({
        left,
        width,
        flipped: true,
        bottom: vh - rect.top + 5,
        maxHeight: Math.max(120, Math.min(270, spaceAbove))
      })
    } else {
      setCoords({
        left,
        width,
        flipped: false,
        top: rect.bottom + 5,
        maxHeight: Math.max(140, Math.min(270, spaceBelow))
      })
    }
  }, [searchable])

  const openMenu = useCallback(() => {
    if (disabled) return
    setQuery('')
    const activeIdx = options.findIndex((o) => o.value === value)
    setHighlightedIndex(activeIdx >= 0 ? activeIdx : 0)
    updateCoords()
    setOpen(true)
  }, [disabled, options, updateCoords, value])

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false)
    if (returnFocus) {
      btnRef.current?.focus()
    }
  }, [])

  const commitOption = useCallback(
    (opt: CSelectOption) => {
      onChange(opt.value)
      closeMenu(true)
    },
    [closeMenu, onChange]
  )

  useLayoutEffect(() => {
    if (!open) return
    updateCoords()
  }, [open, filtered.length, updateCoords])

  useEffect(() => {
    if (disabled && open) {
      setOpen(false)
    }
  }, [disabled, open])

  useEffect(() => {
    if (!open) return
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return
      }
      closeMenu(false)
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeMenu(true)
      }
    }
    const handleReposition = (e: Event) => {
      if (e.type === 'scroll' && e.target instanceof Node && menuRef.current?.contains(e.target)) {
        return
      }
      updateCoords()
    }

    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleEsc, true)
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleEsc, true)
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [open, closeMenu, updateCoords])

  useEffect(() => {
    if (filtered.length === 0) {
      setHighlightedIndex(-1)
    } else if (highlightedIndex < 0 || highlightedIndex >= filtered.length) {
      setHighlightedIndex(0)
    }
  }, [filtered.length, highlightedIndex])

  useEffect(() => {
    if (!open || highlightedIndex < 0) return
    optionRefs.current[highlightedIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, highlightedIndex])

  const moveHighlight = (delta: number) => {
    if (filtered.length === 0) return
    setHighlightedIndex((prev) => {
      const base = prev < 0 ? 0 : prev
      return (base + delta + filtered.length) % filtered.length
    })
  }

  const handleTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        if (!open) openMenu()
        else moveHighlight(1)
        break
      case 'ArrowUp':
        e.preventDefault()
        if (!open) openMenu()
        else moveHighlight(-1)
        break
      case 'Home':
        if (open && filtered.length > 0) {
          e.preventDefault()
          setHighlightedIndex(0)
        }
        break
      case 'End':
        if (open && filtered.length > 0) {
          e.preventDefault()
          setHighlightedIndex(filtered.length - 1)
        }
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (!open) {
          openMenu()
        } else if (highlightedIndex >= 0 && filtered[highlightedIndex]) {
          commitOption(filtered[highlightedIndex])
        }
        break
      case 'Escape':
        if (open) {
          e.preventDefault()
          e.stopPropagation()
          closeMenu(true)
        }
        break
      case 'Tab':
        if (open) closeMenu(false)
        break
    }
  }

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        moveHighlight(1)
        break
      case 'ArrowUp':
        e.preventDefault()
        moveHighlight(-1)
        break
      case 'Enter':
        e.preventDefault()
        if (highlightedIndex >= 0 && filtered[highlightedIndex]) {
          commitOption(filtered[highlightedIndex])
        }
        break
      case 'Escape':
        e.preventDefault()
        e.stopPropagation()
        closeMenu(true)
        break
      case 'Tab':
        closeMenu(true)
        break
    }
  }

  const activeDescendantId =
    open && highlightedIndex >= 0 && filtered[highlightedIndex]
      ? `${listId}-opt-${highlightedIndex}`
      : undefined

  const menuEl = open ? (
    <div
      ref={menuRef}
      id={listId}
      className="cselect-menu"
      role="listbox"
      aria-label={ariaLabel ? `${ariaLabel}选项` : '选项列表'}
      data-flipped={coords?.flipped ? 'true' : 'false'}
      style={{
        position: 'fixed',
        zIndex: 'var(--z-select-menu)' as unknown as number,
        left: `${coords?.left ?? 0}px`,
        width: `${coords?.width ?? 220}px`,
        minWidth: `${coords?.width ?? 220}px`,
        top: coords?.top !== undefined ? `${coords.top}px` : 'auto',
        bottom: coords?.bottom !== undefined ? `${coords.bottom}px` : 'auto',
        maxHeight: `${coords?.maxHeight ?? 270}px`
      }}
    >
      {searchable && (
        <div className="p-1 sticky top-0 bg-[var(--popover-surface)] z-10">
          <input
            type="text"
            aria-label={ariaLabel ? `搜索${ariaLabel}` : '搜索选项'}
            className="sx-input text-xs py-1.5"
            placeholder="搜索选项..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setHighlightedIndex(0)
            }}
            onKeyDown={handleSearchKeyDown}
            aria-activedescendant={activeDescendantId}
            autoFocus
          />
        </div>
      )}
      {filtered.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--muted)]">无匹配项</div>
      ) : (
        filtered.map((opt, idx) => {
          const active = opt.value === value
          const highlighted = idx === highlightedIndex
          return (
            <button
              key={opt.value}
              ref={(el) => {
                optionRefs.current[idx] = el
              }}
              id={`${listId}-opt-${idx}`}
              type="button"
              role="option"
              aria-selected={active}
              data-highlighted={highlighted ? 'true' : 'false'}
              className={`cselect-opt ${active ? 'active' : ''}`}
              onMouseEnter={() => setHighlightedIndex(idx)}
              onClick={() => commitOption(opt)}
            >
              <span className="min-w-0 flex flex-col items-start text-left">
                <span className="truncate w-full">
                  <FlagText text={opt.label} inferMissingFlag={false} size="xs" />
                </span>
                {opt.hint && (
                  <span className="text-[10px] leading-tight text-[var(--muted)] font-normal truncate w-full">
                    {opt.hint}
                  </span>
                )}
              </span>
              <span className="flex items-center gap-1.5 shrink-0">
                {opt.badge && (
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--muted)] num">
                    {opt.badge}
                  </span>
                )}
                {active && <Check className="w-3.5 h-3.5 text-[var(--brand-text)]" />}
              </span>
            </button>
          )
        })
      )}
    </div>
  ) : null

  return (
    <div ref={rootRef} className={`cselect ${open ? 'open' : ''}`} data-testid={testId}>
      <button
        ref={btnRef}
        type="button"
        className="cselect-btn"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeDescendantId}
        disabled={disabled}
        onKeyDown={handleTriggerKeyDown}
        onClick={() => {
          if (disabled) return
          if (open) closeMenu(false)
          else openMenu()
        }}
      >
        <span className="min-w-0 truncate flex items-center gap-2">
          <span className="min-w-0 truncate">
            {selected ? <FlagText text={selected.label} inferMissingFlag={false} size="xs" /> : placeholder}
          </span>
          {selected?.badge ? (
            <span className="shrink-0 text-[11px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium">
              {selected.badge}
            </span>
          ) : null}
        </span>
        <ChevronDown className="cselect-arrow" />
      </button>

      {menuEl &&
        (typeof document !== 'undefined' ? createPortal(menuEl, document.body) : menuEl)}
    </div>
  )
}
