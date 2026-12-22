import { ArrowDown, ArrowUp, Maximize2, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import { api, isTauriEnv } from '../services/api'
import { applyBrandAccentTokens } from '../store/useAppStore'
import { normalizeAdvancedCustomization, type AppSettings } from '../types/sparklex'

function formatCompactSpeed(bps: number): string {
  const safe = Number.isFinite(bps) && bps > 0 ? bps : 0
  if (safe < 1024) return `${Math.round(safe)} B/s`
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB/s`
  return `${(safe / (1024 * 1024)).toFixed(2)} MB/s`
}

const MODE_LABEL: Record<string, string> = {
  rule: '规则',
  global: '全局',
  direct: '直连'
}

function applyWidgetTheme(accentColor?: string) {
  if (typeof document === 'undefined') return
  let stored = 'light'
  try {
    const raw =
      localStorage.getItem('prismline-theme') ?? localStorage.getItem('sparklex-theme')
    stored = raw === 'dark' ? 'dark' : 'light'
  } catch {
    stored = 'light'
  }
  const root = document.documentElement
  root.dataset.theme = stored
  root.dataset.mode = stored
  root.classList.toggle('dark', stored === 'dark')
  root.style.background = 'transparent'
  if (document.body) document.body.style.background = 'transparent'
  applyBrandAccentTokens(root, accentColor)
}

export function FloatingWidget() {
  const docVisible = useDocumentVisible()
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [upBps, setUpBps] = useState(0)
  const [downBps, setDownBps] = useState(0)
  const [running, setRunning] = useState(false)
  const mountedRef = useRef(true)
  const accentColorRef = useRef<string | undefined>(undefined)
  const pollingRef = useRef(false)
  const cyclingRef = useRef(false)
  const moveTimerRef = useRef<number | null>(null)

  const poll = useCallback(async () => {
    if (pollingRef.current) return
    pollingRef.current = true
    try {
      const [s, tel] = await Promise.all([api.getSettings(), api.getLiveTelemetry()])
      if (!mountedRef.current) return
      setSettings(s)
      const accent = normalizeAdvancedCustomization(s.advanced).accentColor
      accentColorRef.current = accent
      applyWidgetTheme(accent)
      setUpBps(tel.running ? tel.upBps : (tel.sysUpBps ?? 0))
      setDownBps(tel.running ? tel.downBps : (tel.sysDownBps ?? 0))
      setRunning(tel.running)
    } catch {
      // Transient IPC hiccup; keep last known readout
    } finally {
      pollingRef.current = false
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    applyWidgetTheme(accentColorRef.current)
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'prismline-theme' || e.key === 'sparklex-theme')
        applyWidgetTheme(accentColorRef.current)
    }
    window.addEventListener('storage', onStorage)
    return () => {
      mountedRef.current = false
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  useEffect(() => {
    if (!docVisible) return
    void poll()
    const id = window.setInterval(() => {
      void poll()
    }, 1500)
    return () => window.clearInterval(id)
  }, [docVisible, poll])

  useEffect(() => {
    if (!isTauriEnv()) return
    let unlisten: (() => void) | undefined
    let disposed = false
    void import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow()
        const fn = await win.onMoved(({ payload }) => {
          if (payload.x <= -30000 || payload.y <= -30000) return
          if (moveTimerRef.current !== null) window.clearTimeout(moveTimerRef.current)
          moveTimerRef.current = window.setTimeout(() => {
            moveTimerRef.current = null
            void api.saveFloatingWidgetPosition(payload.x, payload.y).catch(() => undefined)
          }, 400)
        })
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      if (moveTimerRef.current !== null) {
        window.clearTimeout(moveTimerRef.current)
        moveTimerRef.current = null
      }
      unlisten?.()
    }
  }, [])

  const mode = (settings?.proxyMode || 'rule').toLowerCase()
  const sysProxyMode = !settings?.systemProxyEnabled
    ? 'off'
    : settings.systemProxyMode === 'pac'
      ? 'pac'
      : 'manual'

  const handleCycleMode = async () => {
    if (cyclingRef.current) return
    cyclingRef.current = true
    try {
      const saved = await api.cycleProxyMode()
      if (mountedRef.current) setSettings(saved)
    } catch {
      // Ignore save rejection inside compact HUD
    } finally {
      cyclingRef.current = false
    }
  }

  return (
    <div
      data-testid="floating-widget"
      className="h-screen w-screen overflow-hidden rounded-xl border border-[var(--line-strong)] bg-[var(--surface-solid)] text-[var(--ink)] select-none px-2.5 py-2 flex items-center justify-between gap-2 shadow-sm"
      onMouseDown={(e) => {
        if (e.button !== 0 || e.detail !== 1) return
        if (e.target instanceof Element && e.target.closest('button')) return
        if (isTauriEnv()) void api.windowStartDragging().catch(() => undefined)
      }}
      onDoubleClick={(e) => {
        if (e.target instanceof Element && e.target.closest('button')) return
        void api.showMainWindow().catch(() => undefined)
      }}
    >
      <div className="min-w-0 flex-1 space-y-0.5 cursor-grab active:cursor-grabbing">
        <div className="flex items-center gap-1.5 text-[11px] font-mono leading-tight">
          <span
            className={`inline-block h-1.5 w-1.5 rounded-full shrink-0 ${
              running ? 'bg-[var(--green)]' : 'bg-[var(--muted-2)]'
            }`}
            aria-hidden="true"
          />
          <ArrowUp className="w-3 h-3 text-[var(--amber-ink)] shrink-0" aria-hidden="true" />
          <span data-testid="floating-widget-up" className="truncate text-[var(--ink-2)]">
            {formatCompactSpeed(upBps)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] font-mono leading-tight pl-3">
          <ArrowDown className="w-3 h-3 text-[var(--brand-text)] shrink-0" aria-hidden="true" />
          <span data-testid="floating-widget-down" className="truncate text-[var(--ink)] font-medium">
            {formatCompactSpeed(downBps)}
          </span>
        </div>
      </div>

      <div className="flex flex-col items-end gap-1 shrink-0">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="floating-widget-mode"
            title="点击切换代理模式（规则 / 全局 / 直连）"
            className="rounded-md px-1.5 py-0.5 text-[10px] font-medium bg-[var(--brand-soft)] text-[var(--brand-text)] hover:opacity-85 cursor-pointer"
            onClick={() => void handleCycleMode()}
          >
            {MODE_LABEL[mode] || '规则'}
          </button>
          <span
            data-testid="floating-widget-sysproxy"
            className={`rounded-md px-1 py-0.5 text-[10px] font-medium ${
              sysProxyMode === 'off'
                ? 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                : 'bg-[var(--green-bg)] text-[var(--green-ink)]'
            }`}
          >
            {sysProxyMode === 'pac' ? 'PAC' : sysProxyMode === 'manual' ? '代' : '直'}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="打开主面板"
            data-testid="floating-widget-open-main"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--soft)] cursor-pointer"
            onClick={() => void api.showMainWindow().catch(() => undefined)}
          >
            <Maximize2 className="w-3 h-3" />
          </button>
          <button
            type="button"
            aria-label="隐藏悬浮窗"
            data-testid="floating-widget-close"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:text-[var(--red-ink)] hover:bg-[var(--soft)] cursor-pointer"
            onClick={() => void api.setFloatingWidgetVisible(false).catch(() => undefined)}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  )
}
