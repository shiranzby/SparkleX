import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react'

export interface SegmentedTabOption<T extends string> {
  value: T
  label: ReactNode
  icon?: ComponentType<{ className?: string }>
  badge?: ReactNode
  disabled?: boolean
  title?: string
  ariaLabel?: string
  testId?: string
}

export interface SegmentedTabsProps<T extends string> {
  options: ReadonlyArray<SegmentedTabOption<T>>
  value: T
  onChange: (value: T) => void
  size?: 'xs' | 'sm' | 'md'
  variant?: 'surface' | 'brand'
  fullWidth?: boolean
  wrap?: boolean
  className?: string
  ariaLabel?: string
  role?: 'tablist' | 'group'
  testId?: string
}

interface IndicatorRect {
  left: number
  top: number
  width: number
  height: number
  ready: boolean
}

export function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
  size = 'sm',
  variant = 'surface',
  fullWidth = false,
  wrap = false,
  className = '',
  ariaLabel,
  role = 'tablist',
  testId
}: SegmentedTabsProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const btnRefs = useRef<Map<T, HTMLButtonElement>>(new Map())
  const [indicator, setIndicator] = useState<IndicatorRect>({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    ready: false
  })

  const measure = useCallback(() => {
    const activeBtn = btnRefs.current.get(value)
    if (!activeBtn) {
      setIndicator((prev) => (prev.ready ? { ...prev, ready: false } : prev))
      return
    }
    const nextLeft = activeBtn.offsetLeft
    const nextTop = activeBtn.offsetTop
    const nextWidth = activeBtn.offsetWidth
    const nextHeight = activeBtn.offsetHeight
    setIndicator((prev) => {
      if (
        prev.ready &&
        prev.left === nextLeft &&
        prev.top === nextTop &&
        prev.width === nextWidth &&
        prev.height === nextHeight
      ) {
        return prev
      }
      return {
        left: nextLeft,
        top: nextTop,
        width: nextWidth,
        height: nextHeight,
        ready: true
      }
    })
  }, [value])

  useLayoutEffect(() => {
    measure()
  }, [measure, options, size, fullWidth, wrap])

  useEffect(() => {
    const container = containerRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measure())
    ro.observe(container)
    for (const btn of btnRefs.current.values()) {
      ro.observe(btn)
    }
    return () => ro.disconnect()
  }, [measure, value, options])

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, currentValue: T) => {
    if (role !== 'tablist') return
    const enabled = options.filter((o) => !o.disabled)
    if (enabled.length === 0) return
    const curIdx = enabled.findIndex((o) => o.value === currentValue)
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % enabled.length
    else if (e.key === 'ArrowLeft')
      nextIdx = curIdx < 0 ? enabled.length - 1 : (curIdx - 1 + enabled.length) % enabled.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = enabled.length - 1
    else return

    e.preventDefault()
    const targetOpt = enabled[nextIdx]
    onChange(targetOpt.value)
    btnRefs.current.get(targetOpt.value)?.focus()
  }

  const sizeClass =
    size === 'xs'
      ? 'px-2 py-1 text-[11px] gap-1'
      : size === 'md'
        ? 'px-3.5 py-2 text-[13px] gap-1.5'
        : 'px-2.5 py-1.5 text-xs gap-1.5'

  const sliderBgClass =
    variant === 'brand'
      ? 'bg-[var(--brand)] border-transparent shadow-[0_2px_8px_color-mix(in_srgb,var(--brand)_32%,transparent)]'
      : 'bg-[var(--surface-solid)] border-[var(--line)] shadow-[0_1px_4px_rgba(15,23,42,0.08)]'

  const hasActiveEnabled = options.some((o) => !o.disabled && o.value === value)
  const fallbackTabValue = hasActiveEnabled
    ? null
    : (options.find((o) => !o.disabled)?.value ?? null)

  return (
    <div
      ref={containerRef}
      role={role}
      aria-label={ariaLabel}
      data-testid={testId}
      data-variant={variant}
      className={`seg-tabs ${fullWidth ? 'flex w-full' : 'inline-flex'} ${
        wrap ? 'flex-wrap' : 'flex-nowrap'
      } ${className}`}
    >
      <div
        aria-hidden="true"
        data-testid={testId ? `${testId}-slider` : 'seg-slider'}
        className={`seg-slider ${sliderBgClass}`}
        style={{
          opacity: indicator.ready ? 1 : 0,
          width: indicator.width > 0 ? `${indicator.width}px` : undefined,
          height: indicator.height > 0 ? `${indicator.height}px` : undefined,
          transform: `translate3d(${indicator.left}px, ${indicator.top}px, 0)`
        }}
      />
      {options.map((opt) => {
        const Icon = opt.icon
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            ref={(el) => {
              if (el) btnRefs.current.set(opt.value, el)
              else btnRefs.current.delete(opt.value)
            }}
            type="button"
            role={role === 'tablist' ? 'tab' : undefined}
            tabIndex={
              role === 'tablist'
                ? active || opt.value === fallbackTabValue
                  ? 0
                  : -1
                : undefined
            }
            aria-selected={role === 'tablist' ? active : undefined}
            aria-pressed={role === 'group' ? active : undefined}
            aria-label={opt.ariaLabel}
            aria-disabled={opt.disabled || undefined}
            disabled={opt.disabled}
            title={opt.title}
            data-testid={opt.testId}
            data-seg-value={opt.value}
            onKeyDown={(e) => handleKeyDown(e, opt.value)}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value)
            }}
            className={`seg-tab-btn ${sizeClass} ${fullWidth ? 'flex-1' : 'shrink-0'} ${
              active ? 'active' : ''
            } ${variant === 'brand' ? 'variant-brand' : 'variant-surface'}`}
          >
            {Icon && <Icon className={size === 'xs' ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} />}
            <span className="whitespace-nowrap">{opt.label}</span>
            {opt.badge !== undefined && opt.badge !== null && (
              <span
                className={`text-[10px] leading-none px-1.5 py-0.5 rounded-full num ${
                  active && variant === 'brand'
                    ? 'bg-[color-mix(in_srgb,var(--brand-ink)_18%,transparent)] text-[var(--brand-ink)]'
                    : active
                      ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                      : 'bg-[var(--soft)] text-[var(--muted)]'
                }`}
              >
                {opt.badge}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
