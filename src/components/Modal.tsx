import { X } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface ModalProps {
  open: boolean
  title: string
  subtitle?: string
  onClose: () => void
  closeDisabled?: boolean
  children: ReactNode
  footer?: ReactNode
  widthClass?: string
}

const FOCUSABLE_SELECTOR = [
  '[data-autofocus]:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

function isElementVisible(node: HTMLElement, boundary: HTMLElement | null): boolean {
  if (node.closest('[hidden]') || node.getAttribute('aria-hidden') === 'true') return false
  let cur: HTMLElement | null = node
  while (cur) {
    const style = window.getComputedStyle(cur)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    if (cur === boundary) break
    cur = cur.parentElement
  }
  return true
}

function isTopmostDialog(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return true
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')
  if (dialogs.length === 0) return true
  return dialogs[dialogs.length - 1] === el
}

export function Modal({
  open,
  title,
  subtitle,
  onClose,
  closeDisabled = false,
  children,
  footer,
  widthClass = 'max-w-2xl'
}: ModalProps) {
  // Modal Iron Law #1: close ONLY when BOTH pointerdown AND click happen on the backdrop
  const backdropPointerDown = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const closeDisabledRef = useRef(closeDisabled)
  closeDisabledRef.current = closeDisabled

  useEffect(() => {
    if (!open) return
    const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusTimer = window.setTimeout(() => {
      const panel = panelRef.current
      if (!panel) return
      if (panel.contains(document.activeElement)) return
      const preferred = panel.querySelector<HTMLElement>('[data-autofocus]:not([disabled])')
      const firstVisible =
        preferred && isElementVisible(preferred, panel)
          ? preferred
          : Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find((node) =>
              isElementVisible(node, panel)
            )
      ;(firstVisible ?? panel).focus()
    }, 0)

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      const panel = panelRef.current
      if (!isTopmostDialog(panel)) return

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (!closeDisabledRef.current) onCloseRef.current()
        return
      }
      if (e.key === 'Tab' && panel) {
        const active = document.activeElement as HTMLElement | null
        if (
          active &&
          !panel.contains(active) &&
          active.closest('.cselect-menu, [role="dialog"]')
        ) {
          return
        }
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (node) => node === active || isElementVisible(node, panel)
        )
        if (focusables.length === 0) {
          e.preventDefault()
          panel.focus()
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey) {
          if (!active || active === first || !panel.contains(active)) {
            e.preventDefault()
            last.focus()
          }
        } else if (!active || active === last || !panel.contains(active)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(focusTimer)
      window.removeEventListener('keydown', onKey)
      if (prevActive && prevActive.isConnected) {
        prevActive.focus()
      }
    }
  }, [open])

  if (!open) return null

  const dialog = (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs"
      onPointerDown={(e) => {
        backdropPointerDown.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdropPointerDown.current && e.target === e.currentTarget && !closeDisabled) {
          onClose()
        }
        backdropPointerDown.current = false
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`sx-modal-card sx-card w-full ${widthClass} max-h-[88vh] flex flex-col overflow-hidden focus:outline-none`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="shrink-0 flex items-center justify-between gap-3 px-5 py-3.5 border-b">
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-[var(--ink)] truncate">{title}</h3>
            {subtitle && <p className="text-xs text-[var(--muted)] mt-0.5">{subtitle}</p>}
          </div>
          <button
            type="button"
            disabled={closeDisabled}
            className="p-1.5 rounded-lg hover:bg-[var(--soft)] text-[var(--muted)] cursor-pointer border-0 bg-transparent disabled:opacity-40 disabled:cursor-not-allowed"
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">{children}</div>

        {footer && (
          <div className="shrink-0 px-5 py-3 border-t bg-[var(--surface-2)] flex flex-wrap items-center justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog
}
