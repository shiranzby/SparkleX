import {
  Activity,
  AppWindow,
  BarChart3,
  Copy,
  Database,
  Eye,
  EyeOff,
  FileCode2,
  FolderKanban,
  Gauge,
  GitMerge,
  GripVertical,
  LayoutGrid,
  Link2,
  Minus,
  Network,
  Radar,
  ScrollText,
  Server,
  Settings,
  ShieldAlert,
  Square,
  Waypoints,
  Wrench,
  X
} from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { api, isTauriEnv } from '../services/api'
import { applyVisualCustomizationToDocument, useAppStore } from '../store/useAppStore'
import {
  normalizeAdvancedCustomization,
  type NavPage
} from '../types/sparklex'
import { CommandPalette, type CommandPaletteAction } from './CommandPalette'
import { copyTextWithFallback } from '../utils/clipboard'
import { initThemeToggle, type ShiranThemeController } from '../vendor/shiran-theme-v5.js'

const ScrollParentContext = createContext<HTMLElement | null>(null)

export function useScrollParent(): HTMLElement | null {
  return useContext(ScrollParentContext)
}

export interface NavItemDef {
  id: NavPage
  label: string
  icon: typeof Gauge
}

export const NAV_ITEMS: NavItemDef[] = [
  { id: 'dashboard', label: '概览', icon: Gauge },
  { id: 'proxies', label: '代理组', icon: Network },
  { id: 'node_monitor', label: '节点监控', icon: Radar },
  { id: 'chains', label: '链式代理', icon: Link2 },
  { id: 'proxy_pool', label: '多端口代理池', icon: Server },
  { id: 'link_aggregation', label: '链路聚合', icon: GitMerge },
  { id: 'overlay_mesh', label: '异地组网', icon: Waypoints },
  { id: 'apps', label: '应用分流', icon: AppWindow },
  { id: 'profiles', label: '订阅配置', icon: FolderKanban },
  { id: 'connections', label: '实时连接', icon: Activity },
  { id: 'traffic', label: '流量统计', icon: BarChart3 },
  { id: 'rules', label: '分流规则', icon: FileCode2 },
  { id: 'resources', label: '外部资源', icon: Database },
  { id: 'toolbox', label: '网络工具箱', icon: Wrench },
  { id: 'logs', label: '运行日志', icon: ScrollText },
  { id: 'settings', label: '设置', icon: Settings }
]

const NAV_ITEM_BY_ID = new Map<NavPage, NavItemDef>(NAV_ITEMS.map((item) => [item.id, item]))

export function Layout({ children }: { children: ReactNode }) {
  const {
    page,
    setPage,
    sidebarCollapsed,
    toggleSidebar,
    layoutEditMode,
    toggleLayoutEditMode,
    setLayoutEditMode,
    settings,
    patchAdvanced,
    coreStatus,
    toast,
    clearToast,
    notify
  } = useAppStore()

  const [sidebarEditOpen, setSidebarEditOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const navEditActive = sidebarEditOpen || layoutEditMode

  const exitNavEdit = useCallback(() => {
    setSidebarEditOpen(false)
    setLayoutEditMode(false)
  }, [setLayoutEditMode])

  const adv = useMemo(() => normalizeAdvancedCustomization(settings?.advanced), [settings?.advanced])

  const orderedNavIds = useMemo<NavPage[]>(() => {
    const out: NavPage[] = []
    for (const id of adv.navOrder) {
      if (NAV_ITEM_BY_ID.has(id) && !out.includes(id)) out.push(id)
    }
    for (const item of NAV_ITEMS) {
      if (!out.includes(item.id)) out.push(item.id)
    }
    return out
  }, [adv.navOrder])

  const hiddenSet = useMemo(
    () => new Set<NavPage>(adv.hiddenNavItems.filter((id) => id !== 'settings')),
    [adv.hiddenNavItems]
  )

  const navReorder = usePointerReorder<NavPage>({
    groupId: 'sidebar-nav',
    items: orderedNavIds,
    holdMs: navEditActive ? 0 : 220,
    slopPx: 5,
    onReorder: (nextOrder) => {
      void patchAdvanced({ navOrder: nextOrder })
        .then(() => {
          notify('info', '已更新侧边栏导航顺序')
        })
        .catch(() => undefined)
    }
  })

  const renderedNavIds = navReorder.previewOrder ?? orderedNavIds

  const visibleItems = useMemo(() => {
    const list: NavItemDef[] = []
    for (const id of renderedNavIds) {
      const def = NAV_ITEM_BY_ID.get(id)
      if (!def) continue
      if (navEditActive || !hiddenSet.has(id)) {
        list.push(def)
      }
    }
    return list.length > 0 ? list : NAV_ITEMS
  }, [renderedNavIds, hiddenSet, navEditActive])

  const toggleNavItemVisibility = useCallback(
    async (id: NavPage) => {
      if (id === 'settings') return
      const nextHidden = new Set(hiddenSet)
      const hidingCurrent = !nextHidden.has(id) && page === id
      if (nextHidden.has(id)) {
        nextHidden.delete(id)
      } else {
        nextHidden.add(id)
      }
      try {
        await patchAdvanced({ hiddenNavItems: Array.from(nextHidden) })
        if (hidingCurrent && useAppStore.getState().page === id) {
          const fallback =
            orderedNavIds.find((cand) => cand !== id && !nextHidden.has(cand)) ?? 'settings'
          setPage(fallback)
        }
      } catch {
        // store emits error toast
      }
    },
    [hiddenSet, orderedNavIds, page, patchAdvanced, setPage]
  )

  const [mainEl, setMainEl] = useState<HTMLElement | null>(null)
  const [customWallpaperUrl, setCustomWallpaperUrl] = useState<string | null>(null)
  const [isMaximized, setIsMaximized] = useState(false)
  const navListRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isTauriEnv()) return
    let active = true
    let resizeTimer: number | null = null
    const syncMax = () => {
      void api
        .windowIsMaximized()
        .then((m) => {
          if (active) setIsMaximized(m)
        })
        .catch(() => undefined)
    }
    syncMax()
    const onResize = () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(syncMax, 100)
    }
    window.addEventListener('resize', onResize)
    return () => {
      active = false
      if (resizeTimer !== null) window.clearTimeout(resizeTimer)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  const isInteractiveTitlebarTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false
    return Boolean(
      target.closest('button, input, textarea, select, a, [role="button"], theme-button, [data-no-drag="true"]')
    )
  }

  const handleTitlebarMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0 || e.detail !== 1) return
    if (isInteractiveTitlebarTarget(e.target)) return
    void api.windowStartDragging().catch(() => undefined)
  }

  const handleTitlebarDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    if (isInteractiveTitlebarTarget(e.target)) return
    void api
      .windowToggleMaximize()
      .then((m) => setIsMaximized(m))
      .catch(() => undefined)
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey) return
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return

      const key = e.key.toLowerCase()
      if (key === 'k') {
        e.preventDefault()
        setPaletteOpen(true)
      } else if (key === 'f') {
        const input = document.querySelector<HTMLInputElement>(
          'input[data-page-search="true"]:not([disabled])'
        )
        if (input) {
          e.preventDefault()
          input.focus()
          input.select()
        }
      } else if (e.key === ',') {
        e.preventDefault()
        setPage('settings')
      } else if (key === 'b') {
        const el = document.activeElement as HTMLElement | null
        const tag = el?.tagName?.toUpperCase()
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) {
          return
        }
        e.preventDefault()
        toggleSidebar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [setPage, toggleSidebar])

  useEffect(() => {
    let cancelled = false
    if (adv.wallpaperMode === 'custom' && adv.wallpaperDataPath) {
      void api
        .readCustomWallpaperDataUrl(adv.wallpaperDataPath)
        .then((url) => {
          if (!cancelled) setCustomWallpaperUrl(url)
        })
        .catch(() => {
          if (!cancelled) setCustomWallpaperUrl(null)
        })
    } else {
      setCustomWallpaperUrl(null)
    }
    return () => {
      cancelled = true
    }
  }, [adv.wallpaperMode, adv.wallpaperDataPath])

  const wallpaperBgStyle = useMemo<React.CSSProperties | null>(() => {
    if (adv.wallpaperMode === 'none') return null
    const baseStyle: React.CSSProperties = {
      opacity: Math.max(0, Math.min(1, adv.wallpaperOpacityPct / 100)),
      filter: adv.wallpaperBlurPx > 0 ? `blur(${adv.wallpaperBlurPx}px)` : undefined
    }
    if (adv.wallpaperMode === 'custom') {
      if (!customWallpaperUrl) return null
      return {
        ...baseStyle,
        backgroundImage: `url("${customWallpaperUrl}")`,
        backgroundSize: 'cover',
        backgroundPosition: 'center'
      }
    }
    const presetMap: Record<string, string> = {
      aurora: 'radial-gradient(at 15% 20%, rgba(0,111,238,0.45), transparent 55%), radial-gradient(at 85% 15%, rgba(120,40,200,0.38), transparent 50%), radial-gradient(at 55% 85%, rgba(23,201,100,0.32), transparent 55%)',
      mist: 'linear-gradient(135deg, rgba(14,165,233,0.28) 0%, rgba(148,163,184,0.24) 50%, rgba(99,102,241,0.28) 100%)',
      sunset: 'radial-gradient(at 20% 25%, rgba(245,165,36,0.45), transparent 55%), radial-gradient(at 80% 70%, rgba(244,63,94,0.35), transparent 55%), linear-gradient(120deg, rgba(251,191,36,0.18), rgba(168,85,247,0.2))',
      grid: 'linear-gradient(rgba(0,111,238,0.18) 1px, transparent 1px), linear-gradient(90deg, rgba(0,111,238,0.18) 1px, transparent 1px)'
    }
    return {
      ...baseStyle,
      backgroundImage: presetMap[adv.wallpaperPreset] ?? presetMap.aurora,
      backgroundSize: adv.wallpaperPreset === 'grid' ? '32px 32px' : 'cover'
    }
  }, [adv.wallpaperMode, adv.wallpaperPreset, adv.wallpaperOpacityPct, adv.wallpaperBlurPx, customWallpaperUrl])
  const sliderRef = useRef<HTMLDivElement>(null)
  const themeCtrlRef = useRef<ShiranThemeController | null>(null)

  useEffect(() => {
    try {
      if (!localStorage.getItem('prismline-theme')) {
        const legacy = localStorage.getItem('sparklex-theme')
        if (legacy === 'light' || legacy === 'dark') {
          localStorage.setItem('prismline-theme', legacy)
        }
      }
    } catch {
      // ignore storage access errors
    }
    const ctrl = initThemeToggle({
      storageKey: 'prismline-theme',
      attribute: 'data-theme',
      extraAttributes: ['data-mode'],
      darkClassTarget: 'html',
      pageSize: 'long'
    })
    themeCtrlRef.current = ctrl
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            const cur = useAppStore.getState().settings
            if (cur) applyVisualCustomizationToDocument(cur)
          })
        : null
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-mode']
    })
    const handleExternalTheme = (ev: Event) => {
      const next = (ev as CustomEvent<string>).detail
      if (next === 'light' || next === 'dark') {
        void ctrl.setTheme(next)
      }
    }
    window.addEventListener('prismline:set-theme', handleExternalTheme)
    return () => {
      window.removeEventListener('prismline:set-theme', handleExternalTheme)
      observer?.disconnect()
      ctrl.destroy()
      themeCtrlRef.current = null
    }
  }, [])

  const syncNavSlider = useCallback(() => {
    const list = navListRef.current
    const slider = sliderRef.current
    if (!list || !slider) return
    const activeRow = list.querySelector<HTMLElement>(`[data-nav="${page}"]`)
    if (!activeRow) {
      slider.style.opacity = '0'
      return
    }
    slider.style.opacity = '1'
    slider.style.height = `${activeRow.offsetHeight}px`
    slider.style.transform = `translateY(${activeRow.offsetTop}px)`
  }, [page])

  useLayoutEffect(() => {
    syncNavSlider()
  }, [syncNavSlider, visibleItems, sidebarCollapsed, settings?.font.fontSize, navReorder.previewOrder])

  useEffect(() => {
    const list = navListRef.current
    if (!list || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => syncNavSlider())
    observer.observe(list)
    const activeRow = list.querySelector<HTMLElement>(`[data-nav="${page}"]`)
    if (activeRow) observer.observe(activeRow)
    return () => observer.disconnect()
  }, [page, visibleItems, syncNavSlider])

  const paletteActions = useMemo<CommandPaletteAction[]>(() => {
    const navActions: CommandPaletteAction[] = NAV_ITEMS.map((item) => ({
      id: `nav-${item.id}`,
      group: '页面',
      label: item.label,
      keywords: item.id,
      hint: item.id === 'settings' ? 'Ctrl+,' : undefined,
      run: () => setPage(item.id)
    }))
    const mixedPort = settings?.mixedPort ?? 17890
    const curMode = settings?.proxyMode ?? 'rule'
    const modeActions: CommandPaletteAction[] = [
      {
        id: 'mode-rule',
        group: '模式',
        label: '切换代理模式：规则',
        keywords: 'rule 规则',
        hint: curMode === 'rule' ? '当前' : undefined,
        run: async () => {
          const cur = useAppStore.getState().settings
          if (cur) await useAppStore.getState().updateSettings({ ...cur, proxyMode: 'rule' })
          notify('ok', '已切换至规则模式')
        }
      },
      {
        id: 'mode-global',
        group: '模式',
        label: '切换代理模式：全局',
        keywords: 'global 全局',
        hint: curMode === 'global' ? '当前' : undefined,
        run: async () => {
          const cur = useAppStore.getState().settings
          if (cur) await useAppStore.getState().updateSettings({ ...cur, proxyMode: 'global' })
          notify('ok', '已切换至全局模式')
        }
      },
      {
        id: 'mode-direct',
        group: '模式',
        label: '切换代理模式：直连',
        keywords: 'direct 直连',
        hint: curMode === 'direct' ? '当前' : undefined,
        run: async () => {
          const cur = useAppStore.getState().settings
          if (cur) await useAppStore.getState().updateSettings({ ...cur, proxyMode: 'direct' })
          notify('ok', '已切换至直连模式')
        }
      }
    ]
    const utilActions: CommandPaletteAction[] = [
      {
        id: 'core-toggle',
        group: '内核',
        label: coreStatus?.running ? '停止托管 Mihomo 内核' : '启动托管 Mihomo 内核',
        keywords: 'core start stop mihomo 内核',
        run: async () => {
          try {
            if (coreStatus?.running) {
              await api.stopCore()
              notify('ok', '已停止内核')
            } else {
              await api.startCore()
              notify('ok', '已启动内核')
            }
            await useAppStore.getState().refreshCore()
          } catch (e) {
            notify('err', String(e))
          }
        }
      },
      {
        id: 'theme-toggle',
        group: '外观',
        label: '切换浅色 / 深色主题',
        keywords: 'theme dark light 主题',
        run: async () => {
          const ctrl = themeCtrlRef.current
          if (ctrl) {
            await ctrl.setTheme(ctrl.theme === 'dark' ? 'light' : 'dark')
          }
        }
      },
      {
        id: 'copy-proxy-env',
        group: '工具',
        label: `复制 PowerShell 代理环境变量 (:${mixedPort})`,
        keywords: 'env proxy powershell copy 代理',
        run: async () => {
          const cmd = `$env:HTTP_PROXY="http://127.0.0.1:${mixedPort}"; $env:HTTPS_PROXY="http://127.0.0.1:${mixedPort}"`
          const ok = await copyTextWithFallback(cmd)
          notify(ok ? 'ok' : 'err', ok ? '已复制代理环境变量命令' : '复制失败')
        }
      }
    ]
    return [...modeActions, ...utilActions, ...navActions]
  }, [coreStatus?.running, notify, setPage, settings?.mixedPort])

  return (
    <>
      <div
        className={`sx-shell isolate relative flex h-screen w-screen overflow-hidden rounded-none ${
          !isMaximized ? 'border border-[var(--line)]' : ''
        } ${sidebarCollapsed ? 'rail-collapsed' : ''}`}
      >
      {wallpaperBgStyle && (
        <div
          aria-hidden="true"
          data-testid="layout-wallpaper-layer"
          className="pointer-events-none fixed -z-10 transition-opacity duration-300"
          style={{
            ...wallpaperBgStyle,
            inset: `-${Math.max(24, (adv.wallpaperBlurPx || 0) * 2)}px`
          }}
        />
      )}
      {/* Left Sidebar */}
      <aside
        className="sx-sidebar"
        data-theme-static="true"
        data-sidebar-style={adv.sidebarStyle}
      >
        <button
          type="button"
          className="sb-brand w-full h-[var(--topbar-h)] overflow-hidden py-0 pl-[calc(16px*var(--ui-scale,1))] pr-[calc(16px*var(--ui-scale,1))] flex items-center justify-start gap-2.5 shrink-0 border-b border-t-0 border-x-0 border-[var(--line)] bg-transparent cursor-pointer select-none hover:bg-[var(--soft)] transition-colors text-left"
          onClick={toggleSidebar}
          aria-label="展开或收起侧边栏"
          aria-expanded={!sidebarCollapsed}
          title="点击展开 / 收起侧边栏"
        >
          <img
            src="/prismline-logo.png"
            alt=""
            aria-hidden="true"
            className="w-[calc(32px*var(--ui-scale,1))] h-[calc(32px*var(--ui-scale,1))] shrink-0 object-contain drop-shadow-xs"
          />
          <div className="sb-hide min-w-0">
            <div className="text-sm font-semibold text-[var(--ink)] truncate leading-tight">
              {settings?.brandName || 'Prismline'}
            </div>
            <div className="text-[11px] text-[var(--muted)] truncate leading-tight mt-0.5">
              {coreStatus?.running ? `端口 ${settings?.mixedPort ?? 17890} 运行中` : '隔离待命中'}
            </div>
          </div>
        </button>

        {navEditActive && !sidebarCollapsed && (
          <div className="px-3 pt-2 pb-0.5 flex items-center justify-between text-[10px] text-[var(--brand-text)] font-medium sb-hide">
            <span>拖拽排序 · 点击眼睛显隐</span>
            <button
              type="button"
              className="hover:underline cursor-pointer"
              onClick={exitNavEdit}
            >
              完成
            </button>
          </div>
        )}

        <nav ref={navListRef} className="sx-nav-list flex-1 overflow-y-auto" aria-label="主导航">
          <div ref={sliderRef} className="nav-slider" data-testid="nav-slider" />
          {visibleItems.map((item) => {
            const Icon = item.icon
            const active = page === item.id
            const isHidden = hiddenSet.has(item.id)
            const dragProps = navReorder.bindDragSource(item.id)
            return (
              <div
                key={item.id}
                {...dragProps}
                data-nav={item.id}
                className={`sx-nav-item group ${active ? 'active' : ''} ${
                  isHidden ? 'opacity-45' : ''
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (navReorder.shouldSuppressClick(item.id)) return
                    setPage(item.id)
                  }}
                  aria-current={active ? 'page' : undefined}
                  title={item.label}
                  className="flex-1 min-w-0 h-full flex items-center justify-start gap-2.5 bg-transparent border-0 text-inherit cursor-pointer text-left p-0"
                >
                  <span
                    data-testid={`nav-icon-slot-${item.id}`}
                    className="w-[calc(24px*var(--ui-scale,1))] h-[calc(24px*var(--ui-scale,1))] flex items-center justify-center shrink-0"
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                  </span>
                  <span className="sb-hide truncate flex-1">{item.label}</span>
                  {navEditActive && !sidebarCollapsed && (
                    <GripVertical className="w-3.5 h-3.5 opacity-60 shrink-0 cursor-grab active:cursor-grabbing sb-hide mr-0.5" />
                  )}
                </button>

                {navEditActive && !sidebarCollapsed && item.id !== 'settings' && (
                  <button
                    type="button"
                    data-reorder-ignore="true"
                    onClick={() => void toggleNavItemVisibility(item.id)}
                    className={`sb-hide p-1 rounded hover:bg-black/10 transition-colors cursor-pointer shrink-0 ${
                      active ? 'text-current' : 'text-[var(--muted)] hover:text-[var(--ink)]'
                    }`}
                    aria-label={`${isHidden ? '显示' : '隐藏'} ${item.label}`}
                    title={isHidden ? '显示此菜单' : '隐藏此菜单'}
                  >
                    {isHidden ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                )}
              </div>
            )
          })}
        </nav>

        {adv.showSidebarStatusCard && (
          <div className="p-3 border-t sb-hide space-y-2">
            <div className="sx-card-subtle p-2.5 text-[11px] text-[var(--muted)] space-y-1.5">
              <div className="flex items-center justify-between">
                <span>系统代理</span>
                {settings?.systemProxyEnabled && coreStatus?.running ? (
                  <span className="text-[var(--green-ink)] font-medium">
                    {settings.systemProxyMode === 'pac' ? 'PAC 接管' : '已接管'}
                  </span>
                ) : settings?.systemProxyEnabled ? (
                  <span
                    className="text-[var(--amber-ink)] font-medium"
                    title="已开启系统代理，等待托管内核启动后自动接管"
                  >
                    {settings.systemProxyMode === 'pac' ? '待启动 (PAC)' : '待内核启动'}
                  </span>
                ) : (
                  <span className="text-[var(--muted)] font-medium">未开启</span>
                )}
              </div>
              <div className="flex items-center justify-between">
                <span>DNS 模式</span>
                <span className="font-mono text-[var(--ink-2)]">
                  {settings?.dnsEnhancedMode || 'redir-host'}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                if (navEditActive) exitNavEdit()
                else setSidebarEditOpen(true)
              }}
              data-testid="sidebar-edit-toggle"
              className={`w-full py-1.5 px-2.5 rounded-lg text-[11px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                navEditActive
                  ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] border border-[var(--brand-line)]'
                  : 'text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--soft)] border border-transparent'
              }`}
              title="点击编辑导航，也可长按菜单项拖拽排序"
            >
              <LayoutGrid className="w-3 h-3" />
              <span>{navEditActive ? '完成编辑导航' : '编辑导航'}</span>
            </button>
          </div>
        )}
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        <header
          onMouseDown={handleTitlebarMouseDown}
          onDoubleClick={handleTitlebarDoubleClick}
          className="sx-topbar h-[var(--topbar-h)] pl-5 pr-0 border-b flex items-center justify-between gap-4 shrink-0 z-[var(--z-topbar)] select-none overflow-hidden"
        >
          <div className="flex items-center gap-3 min-w-0 overflow-hidden">
            <h1 className="text-base font-semibold text-[var(--ink)] truncate shrink-0 leading-none">
              {NAV_ITEM_BY_ID.get(page)?.label ?? 'Prismline'}
            </h1>
            {settings?.brandSubtitle?.trim() && (
              <span className="text-xs text-[var(--muted)] truncate hidden md:inline leading-none">
                · {settings.brandSubtitle.trim()}
              </span>
            )}
            {settings?.engineMode === 'onDemandTun' && (
              <span className="hidden sm:inline-flex text-[11px] px-2.5 py-1 rounded-full bg-[var(--amber-bg)] text-[var(--amber-ink)] font-medium items-center gap-1 shrink-0 leading-none">
                <ShieldAlert className="w-3 h-3" />
                <span>按需 TUN 分流</span>
              </span>
            )}
            {settings?.tunEnabled && settings?.engineMode !== 'onDemandTun' && (
              <span className="hidden sm:inline-flex text-[11px] px-2.5 py-1 rounded-full bg-[var(--amber-bg)] text-[var(--amber-ink)] font-medium items-center gap-1 shrink-0 leading-none">
                <ShieldAlert className="w-3 h-3" />
                <span>TUN 已开启</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 h-full" data-no-drag="true">
            <button
              type="button"
              onClick={toggleLayoutEditMode}
              data-testid="layout-edit-toggle"
              className={`sx-btn-sm text-xs ${
                layoutEditMode
                  ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : ''
              }`}
              aria-pressed={layoutEditMode}
              title="开启后可自由拖拽排序与显示/隐藏各个模块"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">{layoutEditMode ? '完成自定义' : '自定义布局'}</span>
            </button>

            <div className="flex items-center px-1 mr-1.5">
              {/* @ts-expect-error Custom Web Component registered by shiran-theme-v5.js */}
              <theme-button size="1.05" aria-label="切换日夜主题" />
            </div>

            <div
              data-testid="frameless-window-controls"
              data-no-drag="true"
              className="sx-win-controls flex items-stretch h-full pl-0 ml-1 border-l border-[var(--line)] gap-0"
            >
              <button
                type="button"
                aria-label="最小化窗口"
                title="最小化"
                onClick={() => void api.windowMinimize().catch(() => undefined)}
                className="sx-win-btn h-full rounded-none"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                aria-label={isMaximized ? '向下还原窗口' : '最大化窗口'}
                title={isMaximized ? '向下还原' : '最大化'}
                onClick={() =>
                  void api
                    .windowToggleMaximize()
                    .then((m) => setIsMaximized(m))
                    .catch(() => undefined)
                }
                className="sx-win-btn h-full rounded-none"
              >
                {isMaximized ? (
                  <Copy className="w-3 h-3" />
                ) : (
                  <Square className="w-3 h-3" />
                )}
              </button>
              <button
                type="button"
                aria-label="关闭窗口"
                title={settings?.closeToTray ? '隐藏到托盘' : '关闭窗口'}
                onClick={() => void api.windowClose().catch(() => undefined)}
                className="sx-win-btn sx-win-btn-close h-full rounded-none"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </header>

        <main ref={setMainEl} className="flex-1 overflow-y-auto p-5">
          <ScrollParentContext.Provider value={mainEl}>
            <div key={page} className="sx-page-enter mx-auto w-full max-w-[2048px]">
              {children}
            </div>
          </ScrollParentContext.Provider>
        </main>
      </div>
      </div>

      <CommandPalette
        open={paletteOpen}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
      />

      {toast && (
        <div
          role={toast.type === 'err' ? 'alert' : 'status'}
          aria-live={toast.type === 'err' ? 'assertive' : 'polite'}
          style={{ backdropFilter: 'var(--popover-blur)', WebkitBackdropFilter: 'var(--popover-blur)' }}
          className={`fixed bottom-5 right-5 z-[var(--z-toast)] max-w-[min(420px,calc(100vw-2.5rem))] break-words bg-[var(--popover-surface)] rounded-[var(--radius-lg)] shadow-[var(--shadow-md)] px-4 py-2.5 text-xs font-medium flex items-center gap-2 cursor-pointer border ${
            toast.type === 'err'
              ? 'border-[var(--red)] text-[var(--red-ink)]'
              : toast.type === 'ok'
                ? 'border-[var(--green)] text-[var(--green-ink)]'
                : 'border-[var(--brand)] text-[var(--ink)]'
          }`}
          onClick={clearToast}
        >
          <span>{toast.text}</span>
        </div>
      )}
    </>
  )
}
