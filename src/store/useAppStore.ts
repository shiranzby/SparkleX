import { create } from 'zustand'
import { api } from '../services/api'
import { invalidateExitMatrixCache } from '../services/exitMatrixCache'
import { applyFontSettingsToDocument, writeFontSettingsToDocument } from '../services/fontManager'
import {
  invalidateAllNodeProbeEntries,
  invalidateNodeProbeEntries
} from '../services/nodeProbeCache'
import {
  clearCachedTelemetry,
  invalidateBaselineAuditCache,
  invalidateEgressCache,
  invalidateRulesRuntimeCache,
  resetPageWarmCaches
} from '../services/runtimeWarmCache'
import { collectTransitiveDependentNodes } from '../utils/proxyGroups'
import {
  normalizeAdvancedCustomization,
  type AdvancedCustomization,
  type AppProxyRule,
  type AppSettings,
  type ChainedProxyRule,
  type ConnectionItem,
  type CoreStatus,
  type FontInventory,
  type NavPage,
  type ProfileStore,
  type ProxiesSnapshot,
  type SixLayerAuditReport,
  type UserRuleOverride,
  type WinDivertStatus
} from '../types/sparklex'

function hexRelativeLuminance(hex: string): number | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const num = Number.parseInt(m[1], 16)
  const channels = [(num >> 16) & 255, (num >> 8) & 255, num & 255].map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

const CUSTOM_CSS_STYLE_ID = 'prismline-custom-css'
let filterIntentSeq = 0
let toastIdSeq = 0
let selectProxyReqSeq = 0

export function applyBrandAccentTokens(root: HTMLElement, accentColor?: string): void {
  const accent = (accentColor || '').trim()
  if (!accent || accent.toUpperCase() === '#006FEE') {
    // Let tokens.css drive exact Light (#005BC4) / Dark (#0061d5 / #60A5FA) shades automatically
    root.style.removeProperty('--brand')
    root.style.removeProperty('--brand-hover')
    root.style.removeProperty('--brand-ink')
    root.style.removeProperty('--brand-text')
    return
  }
  root.style.setProperty('--brand', accent)
  root.style.setProperty('--brand-hover', `color-mix(in srgb, ${accent} 86%, #000000)`)
  const lum = hexRelativeLuminance(accent)
  if (lum !== null) {
    const contrastWhite = 1.05 / (lum + 0.05)
    const contrastDark = (lum + 0.05) / (hexRelativeLuminance('#11181c')! + 0.05)
    if (contrastDark > contrastWhite) {
      root.style.setProperty('--brand-ink', '#11181c')
    } else {
      root.style.removeProperty('--brand-ink')
    }
    const isDarkMode = root.dataset.theme === 'dark' || root.dataset.mode === 'dark'
    if (!isDarkMode && lum > 0.18) {
      root.style.setProperty('--brand-text', `color-mix(in srgb, ${accent} 62%, #000000)`)
    } else if (isDarkMode && lum < 0.25) {
      root.style.setProperty('--brand-text', `color-mix(in srgb, ${accent} 58%, #ffffff)`)
    } else {
      root.style.setProperty('--brand-text', accent)
    }
  } else {
    root.style.setProperty('--brand-text', accent)
    root.style.removeProperty('--brand-ink')
  }
}

export function applyVisualCustomizationToDocument(settings: AppSettings): void {
  if (typeof document === 'undefined') return
  const adv = normalizeAdvancedCustomization(settings.advanced)
  const root = document.documentElement
  root.dataset.skin = 'sparkle'
  try {
    localStorage.setItem('prismline-skin', 'sparkle')
  } catch {
    // ignore storage quota/restricted webview errors
  }
  document.title = settings.brandName || 'Prismline'
  applyBrandAccentTokens(root, adv.accentColor)
  root.style.setProperty('--sidebar-base-w', `${adv.sidebarWidth}px`)
  root.style.setProperty('--ui-scale', String((adv.uiScalePct || 100) / 100))
  root.style.setProperty('--font-scale', String((adv.fontScalePct || 100) / 100))
  const cardAlpha = Math.max(0, Math.min(1, adv.cardOpacityPct / 100))
  const shellAlpha = Math.max(0, Math.min(1, adv.shellOpacityPct / 100))
  const blurCss = adv.cardBlurPx > 0 ? `blur(${adv.cardBlurPx}px)` : 'none'
  root.style.setProperty('--card-opacity', cardAlpha.toFixed(3))
  root.style.setProperty('--card-subtle-opacity', cardAlpha.toFixed(3))
  root.style.setProperty('--shell-opacity', shellAlpha.toFixed(3))
  root.style.setProperty('--card-blur', blurCss)
  root.style.setProperty('--shell-blur', blurCss)
  root.style.setProperty(
    '--popover-blur',
    adv.cardBlurPx > 0 ? `blur(${Math.min(24, Math.max(8, adv.cardBlurPx))}px)` : 'none'
  )

  let styleEl = document.getElementById(CUSTOM_CSS_STYLE_ID) as HTMLStyleElement | null
  if (adv.customCss.trim()) {
    if (!styleEl) {
      styleEl = document.createElement('style')
      styleEl.id = CUSTOM_CSS_STYLE_ID
      document.head.appendChild(styleEl)
    }
    styleEl.textContent = adv.customCss
  } else if (styleEl) {
    styleEl.remove()
  }
}

const PROXY_OPEN_GROUPS_KEY = 'prismline-proxy-open-groups'
const LEGACY_PROXY_OPEN_GROUPS_KEY = 'sparklex-proxy-open-groups'

function loadPersistedOpenGroups(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw =
      localStorage.getItem(PROXY_OPEN_GROUPS_KEY) ??
      localStorage.getItem(LEGACY_PROXY_OPEN_GROUPS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const clean: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') clean[k] = v
    }
    return clean
  } catch {
    return {}
  }
}

interface AppStoreState {
  page: NavPage
  sidebarCollapsed: boolean
  layoutEditMode: boolean
  loading: boolean
  settingsSaving: boolean
  toast: { id: number; type: 'ok' | 'err' | 'info'; text: string } | null
  settings: AppSettings | null
  fontInventory: FontInventory | null
  activeFontStack: string
  profiles: ProfileStore
  chains: ChainedProxyRule[]
  appRules: AppProxyRule[]
  userRules: UserRuleOverride[]
  coreStatus: CoreStatus | null
  proxies: ProxiesSnapshot
  proxyOpenGroups: Record<string, boolean>
  connections: ConnectionItem[]
  processIcons: Record<string, string | null>
  winDivert: WinDivertStatus | null
  auditReport: SixLayerAuditReport | null
  pageFilterIntent: { page: NavPage; query: string; nonce: number } | null
  settingsTabIntent: 'appearance' | 'customization' | 'proxy_core' | 'network_dns' | null

  setPage: (p: NavPage) => void
  navigateToSettingsTab: (tab: 'appearance' | 'customization' | 'proxy_core' | 'network_dns') => void
  consumeSettingsTabIntent: () => 'appearance' | 'customization' | 'proxy_core' | 'network_dns' | null
  setCoreStatus: (status: CoreStatus) => void
  applyOptimisticProxySelection: (group: string, node: string) => void
  selectProxyNode: (
    group: string,
    node: string,
    opts?: { persistQuickGroup?: boolean }
  ) => Promise<boolean>
  navigateWithFilter: (page: NavPage, query: string) => void
  consumePageFilterIntent: (page: NavPage) => string | null
  toggleSidebar: () => void
  toggleLayoutEditMode: () => void
  setLayoutEditMode: (v: boolean) => void
  setProxyOpenGroups: (
    updater:
      | Record<string, boolean>
      | ((prev: Record<string, boolean>) => Record<string, boolean>)
  ) => void
  resolveProcessIcon: (exePath?: string | null, processName?: string | null) => void
  notify: (type: 'ok' | 'err' | 'info', text: string) => void
  clearToast: () => void
  bootstrap: () => Promise<void>
  updateSettings: (next: AppSettings) => Promise<void>
  patchSettings: (patch: Partial<AppSettings>) => Promise<void>
  patchAdvanced: (patch: Partial<AdvancedCustomization>) => Promise<void>
  refreshFontInventory: () => Promise<void>
  refreshProfiles: () => Promise<void>
  refreshProxies: () => Promise<void>
  refreshCore: () => Promise<void>
  refreshConnections: () => Promise<void>
  refreshRulesAndChains: () => Promise<void>
  refreshUserRules: () => Promise<void>
  refreshAudit: () => Promise<void>
  syncFromBackendEvent: () => Promise<void>
}

// Serializes settings persistence so overlapping commits never clobber prior fields
let settingsWriteQueue: Promise<void> = Promise.resolve()
let inFlightSettingsWrites = 0
let settingsWriteSeq = 0
let lastConfirmedSettings: AppSettings | null = null
let lastOptimisticSettings: AppSettings | null = null
let backendSyncSeq = 0
let proxiesRefreshSeq = 0
let profilesRefreshSeq = 0
let coreRefreshSeq = 0
let connectionsRefreshSeq = 0
let rulesChainsRefreshSeq = 0
let userRulesRefreshSeq = 0

// Deduplicated concurrency-4 process icon extraction queue
const MAX_ICON_CONCURRENCY = 4
const inFlightIconKeys = new Set<string>()
const iconTaskQueue: Array<{ exePath: string; exeKey: string; baseKey: string }> = []
let activeIconWorkers = 0

function normalizeIconKey(raw?: string | null): string {
  return (raw ?? '').trim().replace(/\//g, '\\').toLowerCase()
}

function seedIconsFromRules(
  prev: Record<string, string | null>,
  rules: AppProxyRule[]
): Record<string, string | null> {
  let changed = false
  let next = prev
  for (const r of rules) {
    if (!r.iconDataUrl) continue
    const exeKey = normalizeIconKey(r.exePath)
    const baseFromExe = exeKey ? exeKey.split('\\').pop() || '' : ''
    const mvKey = normalizeIconKey(r.matchValue)
    for (const k of [exeKey, baseFromExe, mvKey]) {
      if (k && next[k] !== r.iconDataUrl) {
        if (!changed) {
          next = { ...prev }
          changed = true
        }
        next[k] = r.iconDataUrl
      }
    }
  }
  return next
}

export const useAppStore = create<AppStoreState>((set, get) => {
  const drainIconQueue = () => {
    while (activeIconWorkers < MAX_ICON_CONCURRENCY && iconTaskQueue.length > 0) {
      const task = iconTaskQueue.shift()!
      activeIconWorkers += 1
      void api
        .extractAppIcon(task.exePath)
        .then((dataUrl) => {
          const val = dataUrl || null
          set((s) => {
            const next = { ...s.processIcons, [task.exeKey]: val }
            if (task.baseKey && !(task.baseKey in next && next[task.baseKey])) {
              next[task.baseKey] = val
            }
            return { processIcons: next }
          })
        })
        .catch(() => {
          set((s) => ({
            processIcons: {
              ...s.processIcons,
              [task.exeKey]: null
            }
          }))
        })
        .finally(() => {
          inFlightIconKeys.delete(task.exeKey)
          activeIconWorkers -= 1
          drainIconQueue()
        })
    }
  }
  const commitSettingsSerialized = (
    applyPatch: (base: AppSettings) => AppSettings
  ): Promise<void> => {
    const currentUi = get().settings
    if (
      inFlightSettingsWrites === 0 &&
      currentUi &&
      currentUi !== lastOptimisticSettings &&
      currentUi !== lastConfirmedSettings
    ) {
      lastConfirmedSettings = currentUi
    }
    if (!currentUi && !lastConfirmedSettings) {
      return Promise.resolve()
    }
    const optimisticBase = currentUi ?? lastConfirmedSettings!
    const optimisticRaw = applyPatch(optimisticBase)
    const optimistic: AppSettings = {
      ...optimisticRaw,
      skin: 'sparkle',
      advanced: normalizeAdvancedCustomization(optimisticRaw.advanced)
    }
    lastOptimisticSettings = optimistic
    applyVisualCustomizationToDocument(optimistic)
    inFlightSettingsWrites += 1
    settingsWriteSeq += 1
    const mySeq = settingsWriteSeq
    set({ settings: optimistic, settingsSaving: true })

    const task = settingsWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const confirmedBase = lastConfirmedSettings ?? get().settings ?? optimisticBase
        const nextRaw = applyPatch(confirmedBase)
        const next: AppSettings = {
          ...nextRaw,
          skin: 'sparkle',
          advanced: normalizeAdvancedCustomization(nextRaw.advanced)
        }
        try {
          const savedRaw = await api.saveSettings(next)
          const saved: AppSettings = {
            ...savedRaw,
            skin: 'sparkle',
            advanced: normalizeAdvancedCustomization(savedRaw.advanced)
          }
          lastConfirmedSettings = saved
          if (mySeq === settingsWriteSeq) {
            let stack = get().activeFontStack
            try {
              const inv = get().fontInventory ?? (await api.getFontInventory())
              stack = await applyFontSettingsToDocument(
                saved.font,
                inv,
                api.readCustomFontDataUrl
              )
            } catch (fontErr) {
              console.warn('[Prismline] 应用字体失败（设置已保存）:', fontErr)
            }
            if (mySeq === settingsWriteSeq) {
              lastOptimisticSettings = null
              applyVisualCustomizationToDocument(saved)
              set({
                settings: saved,
                activeFontStack: stack,
                settingsSaving: inFlightSettingsWrites > 1
              })
            }
          }
        } catch (e) {
          if (mySeq === settingsWriteSeq) {
            lastOptimisticSettings = null
            const fallback = lastConfirmedSettings
            if (fallback) {
              applyVisualCustomizationToDocument(fallback)
              set({ settings: fallback, settingsSaving: inFlightSettingsWrites > 1 })
            }
          }
          get().notify('err', `保存设置失败: ${String(e)}`)
          throw e
        }
      })
      .finally(() => {
        inFlightSettingsWrites = Math.max(0, inFlightSettingsWrites - 1)
        if (inFlightSettingsWrites === 0 && get().settingsSaving) {
          set({ settingsSaving: false })
        }
      })

    settingsWriteQueue = task.catch(() => undefined)
    return task
  }

  return {
    page: 'dashboard',
    sidebarCollapsed: false,
    layoutEditMode: false,
    loading: true,
    settingsSaving: false,
    toast: null,
    settings: null,
    fontInventory: null,
    activeFontStack: '',
    profiles: { activeId: null, profiles: [] },
    chains: [],
    appRules: [],
    userRules: [],
    coreStatus: null,
    proxies: { groups: [], nodes: {}, coreRunning: false },
    proxyOpenGroups: loadPersistedOpenGroups(),
    connections: [],
    processIcons: {},
    winDivert: null,
    auditReport: null,
    pageFilterIntent: null,
    settingsTabIntent: null,

    setPage: (page) => set({ page, pageFilterIntent: null, settingsTabIntent: null }),
    navigateToSettingsTab: (tab) =>
      set({ page: 'settings', pageFilterIntent: null, settingsTabIntent: tab }),
    consumeSettingsTabIntent: () => {
      const intent = get().settingsTabIntent
      if (!intent) return null
      set({ settingsTabIntent: null })
      return intent
    },
    setCoreStatus: (coreStatus) =>
      set(() => (coreStatus.running ? { coreStatus } : { coreStatus, connections: [] })),
    applyOptimisticProxySelection: (group, node) =>
      set((s) => {
        const nextGroups = s.proxies.groups.map((g) =>
          g.name === group ? { ...g, now: node } : g
        )
        const prevDetail = s.proxies.nodes[group]
        const nextNodes = prevDetail
          ? { ...s.proxies.nodes, [group]: { ...prevDetail, now: node } }
          : s.proxies.nodes
        return { proxies: { ...s.proxies, groups: nextGroups, nodes: nextNodes } }
      }),
    selectProxyNode: async (group, node, opts) => {
      const seq = ++selectProxyReqSeq
      const prevProxies = get().proxies
      const settings = get().settings
      const adv = settings ? normalizeAdvancedCustomization(settings.advanced) : null
      get().applyOptimisticProxySelection(group, node)
      try {
        await api.selectProxy(group, node)
        if (seq !== selectProxyReqSeq) return false
        const dependents = collectTransitiveDependentNodes(
          get().proxies.nodes,
          get().proxies.groups,
          group
        )
        invalidateNodeProbeEntries(dependents)
        invalidateEgressCache(['auto', 'proxy'])
        invalidateExitMatrixCache()
        if (opts?.persistQuickGroup && adv && adv.dashboardQuickGroup !== group) {
          void get().patchAdvanced({ dashboardQuickGroup: group }).catch(() => undefined)
        }
        if (adv?.autoCloseConnectionsOnSwitch && get().coreStatus?.running) {
          const conns = await api.getConnections().catch(() => [])
          await Promise.allSettled(
            conns
              .filter((c) => !c.id.startsWith('sys-'))
              .map((c) => api.closeConnection(c.id))
          )
          if (seq !== selectProxyReqSeq) return false
          void get().refreshConnections().catch(() => undefined)
        }
        if (seq !== selectProxyReqSeq) return false
        await get().refreshProxies()
        return seq === selectProxyReqSeq
      } catch (e) {
        if (seq === selectProxyReqSeq) {
          set({ proxies: prevProxies })
          void get().refreshProxies().catch(() => undefined)
          get().notify('err', String(e))
        }
        throw e
      }
    },
    navigateWithFilter: (page, query) =>
      set({
        page,
        pageFilterIntent: { page, query: query.trim(), nonce: ++filterIntentSeq }
      }),
    consumePageFilterIntent: (page) => {
      const intent = get().pageFilterIntent
      if (!intent || intent.page !== page) return null
      set({ pageFilterIntent: null })
      return intent.query
    },
    toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
    toggleLayoutEditMode: () => set((s) => ({ layoutEditMode: !s.layoutEditMode })),
    setLayoutEditMode: (layoutEditMode) => set({ layoutEditMode }),
    resolveProcessIcon: (exePath, processName) => {
      const rawExe = (exePath ?? '').trim()
      const exeKey = normalizeIconKey(rawExe)
      if (!exeKey || !exeKey.endsWith('.exe')) return
      const state = get()
      if (exeKey in state.processIcons || inFlightIconKeys.has(exeKey)) return
      const baseKey = normalizeIconKey(processName) || exeKey.split('\\').pop() || ''
      inFlightIconKeys.add(exeKey)
      iconTaskQueue.push({ exePath: rawExe, exeKey, baseKey })
      drainIconQueue()
    },
    setProxyOpenGroups: (updater) =>
      set((s) => {
        const next = typeof updater === 'function' ? updater(s.proxyOpenGroups) : updater
        if (typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem(PROXY_OPEN_GROUPS_KEY, JSON.stringify(next))
          } catch {
            // ignore storage quota errors
          }
        }
        return { proxyOpenGroups: next }
      }),
    notify: (type, text) => {
      const id = ++toastIdSeq
      set({ toast: { id, type, text } })
      setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null })
      }, 4000)
    },
    clearToast: () => set({ toast: null }),

    bootstrap: async () => {
      resetPageWarmCaches()
      invalidateEgressCache()
      invalidateExitMatrixCache()
      invalidateAllNodeProbeEntries()
      set({ loading: true })
      try {
        const [
          settingsRaw,
          fontInventory,
          profiles,
          chains,
          appRules,
          userRules,
          coreStatus,
          proxies,
          winDivert
        ] = await Promise.all([
          api.getSettings(),
          api.getFontInventory(),
          api.listProfiles(),
          api.listChains(),
          api.listAppRules(),
          api.listUserRules(),
          api.getCoreStatus(),
          api.getProxiesSnapshot(),
          api.getWinDivertStatus()
        ])
        const settings: AppSettings = {
          ...settingsRaw,
          skin: 'sparkle',
          advanced: normalizeAdvancedCustomization(settingsRaw.advanced)
        }
        const stack = await applyFontSettingsToDocument(
          settings.font,
          fontInventory,
          api.readCustomFontDataUrl
        )
        applyVisualCustomizationToDocument(settings)
        lastConfirmedSettings = settings
        lastOptimisticSettings = null
        set({
          settings,
          fontInventory,
          activeFontStack: stack,
          profiles,
          chains,
          appRules,
          userRules,
          coreStatus,
          proxies,
          processIcons: seedIconsFromRules(get().processIcons, appRules),
          winDivert,
          ...(coreStatus.running ? {} : { connections: [] as ConnectionItem[] }),
          loading: false,
          settingsSaving: inFlightSettingsWrites > 0
        })
      } catch (e) {
        set({ loading: false, settingsSaving: inFlightSettingsWrites > 0 })
        get().notify('err', String(e))
      }
    },

    updateSettings: (next) => commitSettingsSerialized(() => next),

    patchSettings: (patch) =>
      commitSettingsSerialized((base) => {
        const next: AppSettings = { ...base, ...patch }
        if (patch.systemProxyMode !== undefined) {
          next.systemProxyEnabled = patch.systemProxyMode !== 'off'
        } else if (patch.systemProxyEnabled !== undefined) {
          next.systemProxyMode = patch.systemProxyEnabled
            ? (base.systemProxyMode === 'pac' ? 'pac' : 'manual')
            : 'off'
        }
        return next
      }),

    patchAdvanced: (patch) =>
      commitSettingsSerialized((base) => {
        const prevAdv = normalizeAdvancedCustomization(base.advanced)
        return {
          ...base,
          advanced: normalizeAdvancedCustomization({ ...prevAdv, ...patch })
        }
      }),

    refreshFontInventory: async () => {
      const inv = await api.getFontInventory()
      const settings = get().settings
      let stack = get().activeFontStack
      if (settings) {
        stack = await applyFontSettingsToDocument(settings.font, inv, api.readCustomFontDataUrl)
      }
      set({ fontInventory: inv, activeFontStack: stack })
    },

    refreshProfiles: async () => {
      const seq = ++profilesRefreshSeq
      const profiles = await api.listProfiles()
      if (seq === profilesRefreshSeq) {
        set({ profiles })
      }
    },

    refreshProxies: async () => {
      const seq = ++proxiesRefreshSeq
      const proxies = await api.getProxiesSnapshot()
      if (seq === proxiesRefreshSeq) {
        set({ proxies })
      }
    },

    refreshCore: async () => {
      const cSeq = ++coreRefreshSeq
      const pSeq = ++proxiesRefreshSeq
      const [coreStatus, proxies, winDivert] = await Promise.all([
        api.getCoreStatus(),
        api.getProxiesSnapshot(),
        api.getWinDivertStatus()
      ])
      if (cSeq !== coreRefreshSeq) {
        if (pSeq === proxiesRefreshSeq) {
          set({ proxies })
        }
        return
      }
      const stopClear = coreStatus.running ? {} : { connections: [] as ConnectionItem[] }
      set(
        pSeq === proxiesRefreshSeq
          ? { coreStatus, proxies, winDivert, ...stopClear }
          : { coreStatus, winDivert, ...stopClear }
      )
    },

    refreshConnections: async () => {
      const seq = ++connectionsRefreshSeq
      const connections = await api.getConnections()
      if (seq === connectionsRefreshSeq) {
        set({ connections })
      }
    },

    refreshRulesAndChains: async () => {
      const seq = ++rulesChainsRefreshSeq
      const uSeq = ++userRulesRefreshSeq
      const [chains, appRules, userRules] = await Promise.all([
        api.listChains(),
        api.listAppRules(),
        api.listUserRules()
      ])
      if (seq !== rulesChainsRefreshSeq) return
      set((s) => ({
        chains,
        appRules,
        userRules: uSeq === userRulesRefreshSeq ? userRules : s.userRules,
        processIcons: seedIconsFromRules(s.processIcons, appRules)
      }))
    },

    refreshUserRules: async () => {
      const seq = ++userRulesRefreshSeq
      const userRules = await api.listUserRules()
      if (seq === userRulesRefreshSeq) {
        set({ userRules })
      }
    },

    refreshAudit: async () => {
      const auditReport = await api.runSixLayerAudit()
      set({ auditReport })
    },

    syncFromBackendEvent: async () => {
      const seq = ++backendSyncSeq
      const pSeq = ++proxiesRefreshSeq
      const hadWriteAtStart = inFlightSettingsWrites > 0
      const writeSeqAtStart = settingsWriteSeq
      const prevState = get()
      const prevActiveId = prevState.profiles.activeId
      const prevActiveUpdatedAt =
        prevState.profiles.profiles.find((p) => p.id === prevActiveId)?.updatedAt ?? ''
      const prevRunning = Boolean(prevState.coreStatus?.running)
      try {
        const [settingsRaw, coreStatus, profiles, proxies, winDivert] = await Promise.all([
          api.getSettings(),
          api.getCoreStatus(),
          api.listProfiles(),
          api.getProxiesSnapshot(),
          api.getWinDivertStatus()
        ])
        if (seq !== backendSyncSeq) return
        const nextActiveId = profiles.activeId
        const nextActiveUpdatedAt =
          profiles.profiles.find((p) => p.id === nextActiveId)?.updatedAt ?? ''
        const profileChanged =
          prevActiveId !== nextActiveId || prevActiveUpdatedAt !== nextActiveUpdatedAt
        const runningChanged = prevRunning !== coreStatus.running
        if (profileChanged || runningChanged) {
          invalidateRulesRuntimeCache()
          invalidateEgressCache()
          invalidateExitMatrixCache()
          invalidateBaselineAuditCache()
          clearCachedTelemetry()
          if (profileChanged) {
            invalidateAllNodeProbeEntries()
          }
        }
        const stopClear = coreStatus.running ? {} : { connections: [] as ConnectionItem[] }
        if (!hadWriteAtStart && inFlightSettingsWrites === 0 && settingsWriteSeq === writeSeqAtStart) {
          const settings: AppSettings = {
            ...settingsRaw,
            skin: 'sparkle',
            advanced: normalizeAdvancedCustomization(settingsRaw.advanced)
          }
          const fontChanged =
            JSON.stringify(settings.font) !== JSON.stringify(prevState.settings?.font)
          const inv = get().fontInventory
          const stack =
            fontChanged && inv
              ? await applyFontSettingsToDocument(
                  settings.font,
                  inv,
                  api.readCustomFontDataUrl,
                  false
                ).catch(() => get().activeFontStack)
              : get().activeFontStack
          if (seq !== backendSyncSeq) {
            const latest = lastOptimisticSettings ?? lastConfirmedSettings
            if (latest) {
              applyVisualCustomizationToDocument(latest)
            }
            return
          }
          const freshProxiesAfterAwait = pSeq === proxiesRefreshSeq ? { proxies } : {}
          if (inFlightSettingsWrites === 0 && settingsWriteSeq === writeSeqAtStart) {
            applyVisualCustomizationToDocument(settings)
            if (fontChanged && inv) {
              writeFontSettingsToDocument(settings.font, stack)
            }
            lastConfirmedSettings = settings
            lastOptimisticSettings = null
            set({
              settings,
              activeFontStack: stack,
              coreStatus,
              profiles,
              winDivert,
              ...freshProxiesAfterAwait,
              ...stopClear
            })
          } else {
            const latest = lastOptimisticSettings ?? lastConfirmedSettings
            if (latest) {
              applyVisualCustomizationToDocument(latest)
            }
            set({ coreStatus, profiles, winDivert, ...freshProxiesAfterAwait, ...stopClear })
          }
        } else {
          const freshProxies = pSeq === proxiesRefreshSeq ? { proxies } : {}
          set({ coreStatus, profiles, winDivert, ...freshProxies, ...stopClear })
        }
        void get().refreshRulesAndChains().catch(() => undefined)
      } catch {
        // Ignore transient IPC refresh failures during shutdown
      }
    }
  }
})
