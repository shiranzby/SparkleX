import { Minus, Plus } from 'lucide-react'
import { useCallback, useRef } from 'react'

interface RangeSliderProps {
  value: number
  min: number
  max: number
  step?: number
  onChange: (next: number) => void
  ariaLabel?: string
  testId?: string
}

export function RangeSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  ariaLabel,
  testId
}: RangeSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const clamped = Math.min(max, Math.max(min, value))
  const span = Math.max(1, max - min)
  const pct = ((clamped - min) / span) * 100

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0) return
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
      const raw = min + ratio * (max - min)
      const stepped = Math.round(raw / step) * step
      onChange(Math.min(max, Math.max(min, stepped)))
    },
    [min, max, step, onChange]
  )

  return (
    <div className="flex items-center gap-2.5 flex-1 select-none" data-testid={testId}>
      <button
        type="button"
        disabled={clamped <= min}
        className="w-7 h-7 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--soft)] hover:border-[var(--line-strong)] active:scale-95 transition-all inline-flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        aria-label={`${ariaLabel ?? '滑块'} 减小`}
        onClick={() => onChange(Math.max(min, clamped - step))}
      >
        <Minus className="w-3.5 h-3.5" />
      </button>

      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={ariaLabel}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={clamped}
        className="relative flex-1 h-6 flex items-center cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] rounded-full group"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId)
          updateFromClientX(e.clientX)
        }}
        onPointerMove={(e) => {
          if (e.buttons === 1) {
            updateFromClientX(e.clientX)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault()
            onChange(Math.max(min, clamped - step))
          } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault()
            onChange(Math.min(max, clamped + step))
          } else if (e.key === 'Home') {
            e.preventDefault()
            onChange(min)
          } else if (e.key === 'End') {
            e.preventDefault()
            onChange(max)
          }
        }}
      >
        <div className="w-full h-2 rounded-full bg-[var(--surface-2)] border border-[var(--line)] overflow-hidden">
          <div
            className="h-full rounded-full bg-[var(--brand)] transition-[width] duration-100"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div
          className="absolute w-4 h-4 -ml-2 rounded-full bg-[var(--surface-solid)] border-2 border-[var(--brand)] shadow-sm transition-[left,transform] duration-100 group-hover:scale-110 group-active:scale-95"
          style={{ left: `${pct}%` }}
        />
      </div>

      <button
        type="button"
        disabled={clamped >= max}
        className="w-7 h-7 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--soft)] hover:border-[var(--line-strong)] active:scale-95 transition-all inline-flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        aria-label={`${ariaLabel ?? '滑块'} 增大`}
        onClick={() => onChange(Math.min(max, clamped + step))}
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
