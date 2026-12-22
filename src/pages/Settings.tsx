import {
  ArrowDown,
  ArrowUp,
  Check,
  Code2,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  FolderOpen,
  Keyboard,
  LayoutGrid,
  Network,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Trash2,
  Type,
  Upload,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CodeEditor } from '../components/CodeEditor'
import {
  WORKSPACE_PRESETS,
  exportWorkspacePresetJson,
  parseWorkspacePresetJson
} from '../utils/workspacePresets'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { NAV_ITEMS } from '../components/Layout'
import { Modal } from '../components/Modal'
import { OnboardingModal } from '../components/OnboardingModal'
import { RangeSlider } from '../components/RangeSlider'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api, isTauriEnv } from '../services/api'
import { unloadCustomFontCache } from '../services/fontManager'
import { useAppStore } from '../store/useAppStore'
import pkgMeta from '../../package.json'
import { openExternalUrl } from '../utils/openExternalUrl'
import { copyTextWithFallback } from '../utils/clipboard'
import {
  DEFAULT_ADVANCED_CUSTOMIZATION,
  normalizeAdvancedCustomization,
  type AppSettings,
  type CoreReleaseCheck,
  type EngineMode,
  type FontPreference,
  type HotkeyConfig,
  type NavPage,
  type PacScriptPreview,
  type ServiceStatusSnapshot,
  type UrlSchemeStatus,
  type SystemProxyMode
} from '../types/sparklex'

const DELAY_URL_PRESETS: CSelectOption[] = [
  { value: 'https://www.gstatic.com/generate_204', label: 'GStatic 204（推荐）' },
  { value: 'https://cp.cloudflare.com/generate_204', label: 'Cloudflare 204' },
  { value: 'https://www.google.com/generate_204', label: 'Google 204' },
  { value: 'http://detectportal.firefox.com/canonical.html', label: 'Firefox DetectPortal' },
  { value: '__custom__', label: '自定义 URL' }
]

const WALLPAPER_PRESETS: Array<{ id: 'aurora' | 'mist' | 'sunset' | 'grid'; label: string; bg: string }> = [
  {
    id: 'aurora',
    label: '极光',
    bg: 'radial-gradient(at 20% 25%, #006FEE, transparent 60%), radial-gradient(at 80% 30%, #7828C8, transparent 55%), radial-gradient(at 55% 85%, #17C964, transparent 60%)'
  },
  {
    id: 'mist',
    label: '晨雾',
    bg: 'linear-gradient(135deg, #0ea5e9 0%, #94a3b8 50%, #6366f1 100%)'
  },
  {
    id: 'sunset',
    label: '暮色',
    bg: 'radial-gradient(at 20% 25%, #f5a524, transparent 60%), radial-gradient(at 80% 70%, #f43f5e, transparent 60%), linear-gradient(120deg, #fbbf24, #a855f7)'
  },
  {
    id: 'grid',
    label: '微格',
    bg: 'linear-gradient(rgba(0,111,238,0.4) 1px, transparent 1px), linear-gradient(90deg, rgba(0,111,238,0.4) 1px, transparent 1px)'
  }
]

const SCALE_PRESETS = [95, 100, 110, 120, 125] as const

const FONT_WEIGHT_PRESETS = [
  { value: 300, label: '300 细体' },
  { value: 400, label: '400 常规' },
  { value: 500, label: '500 中黑' },
  { value: 600, label: '600 半粗' }
]

const ACCENT_PRESETS = [
  { color: '#006FEE', label: '棱镜蓝' },
  { color: '#0284C7', label: '晴空蓝' },
  { color: '#7828C8', label: '紫罗兰' },
  { color: '#17C964', label: '翠绿' },
  { color: '#F5A524', label: '琥珀' }
]

// Only modules wired directly in live UI pages appear here.
const DASHBOARD_WIDGET_LABELS: Array<{ id: string; label: string }> = [
  { id: 'route_entry', label: '路由与入口卡片' },
  { id: 'core_guard', label: '内核与防护卡片' },
  { id: 'live_status', label: '实时状态与速率图' },
  { id: 'egress_ai', label: '出口与 AI 探测卡片' },
  { id: 'proxy_quick_switch', label: '代理组速览卡片' },
  { id: 'quick_metrics', label: '代理 / 规则 / 配置快捷计数' }
]

const PROFILE_FIELD_LABELS: Array<{ id: string; label: string }> = [
  { id: 'name', label: '订阅名称' },
  { id: 'updateBtn', label: '更新按钮' },
  { id: 'deleteBtn', label: '删除按钮' },
  { id: 'moreMenu', label: '更多操作菜单' },
  { id: 'url', label: '订阅链接' },
  { id: 'counts', label: '代理组/节点/链式/规则' },
  { id: 'trafficText', label: '流量数值文本' },
  { id: 'updatedAt', label: '更新时间 / 到期时间' },
  { id: 'progressBar', label: '流量进度条' }
]

const TRAFFIC_WIDGET_LABELS: Array<{ id: string; label: string }> = [
  { id: 'summary_cards', label: '流量汇总指标卡' },
  { id: 'trend_chart', label: '流量趋势柱状图' },
  { id: 'breakdown_table', label: '网卡 / 规则 / 节点 / 应用明细表' }
]

const TOOLBOX_WIDGET_LABELS: Array<{ id: string; label: string }> = [
  { id: 'env_audit', label: '网络基线体检与快照自愈' },
  { id: 'exit_matrix', label: '真实出口与双通道连通矩阵' },
  { id: 'dns_latency', label: 'DNS 劫持与三轮 TTFB 测速' },
  { id: 'deep_probes', label: '六维并发深层协议探测' },
  { id: 'terminal_proxy', label: '终端代理配置' },
  { id: 'kernel_maintenance', label: '内核缓存与数据目录维护' }
]

const DRAFT_DEBOUNCE_MS = 500

export interface PortValidationResult {
  mixedPort: number | null
  controllerPort: number | null
  mixedError: string | null
  controllerError: string | null
}

export function validateControllerSecret(secret: string): string | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  if (!/^[\x20-\x7E]+$/.test(trimmed)) {
    return '控制器密钥仅允许英文、数字与 ASCII 可见符号'
  }
  return null
}

export function validateSettingsPorts(mixedRaw: string, controllerRaw: string): PortValidationResult {
  const parsePort = (raw: string): { port: number | null; error: string | null } => {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) {
      return { port: null, error: '端口必须在 1024 - 65535 之间' }
    }
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return { port: null, error: '端口必须在 1024 - 65535 之间' }
    }
    return { port: n, error: null }
  }

  const m = parsePort(mixedRaw)
  const c = parsePort(controllerRaw)
  if (m.port !== null && c.port !== null && m.port === c.port) {
    const msg = 'Mixed 代理端口与外部控制器端口不能相同'
    return {
      mixedPort: null,
      controllerPort: null,
      mixedError: msg,
      controllerError: msg
    }
  }
  return {
    mixedPort: m.port,
    controllerPort: c.port,
    mixedError: m.error,
    controllerError: c.error
  }
}

export function parseCustomNameservers(raw: string): {
  list: string[] | null
  error: string | null
} {
  const list = raw
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean)
  if (list.length === 0) {
    return { list: null, error: '至少保留一个 DNS 服务器（例如 223.5.5.5）' }
  }
  const invalid = list.find((item) => /\s/.test(item) || item.length > 128)
  if (invalid) {
    return { list: null, error: `无效 DNS 地址: ${invalid}` }
  }
  return { list, error: null }
}

const HOTKEY_FIELDS: Array<{ key: keyof HotkeyConfig; label: string; hint: string }> = [
  { key: 'toggleWindow', label: '显隐主窗口', hint: '显示或隐藏 Prismline 主窗口' },
  { key: 'cycleSysproxy', label: '切换系统代理模式', hint: '在关闭 / 手动 / PAC 间循环切换' },
  { key: 'toggleTun', label: '切换 TUN 开关', hint: '快速开启或关闭按需 TUN 模式' },
  { key: 'cycleProxyMode', label: '切换代理模式', hint: '在规则 / 全局 / 直连间循环切换' }
]

function formatKeyboardEventCombo(e: KeyboardEvent): string | null {
  const code = e.code || ''
  const key = e.key
  if (key === 'Control' || key === 'Alt' || key === 'Shift' || key === 'Meta') {
    return null
  }
  const mods: string[] = []
  if (e.ctrlKey) mods.push('Ctrl')
  if (e.altKey) mods.push('Alt')
  if (e.shiftKey) mods.push('Shift')
  if (e.metaKey) mods.push('Win')
  if (mods.length === 0) return ''

  let main = ''
  let isFkey = false
  if (/^Key([A-Z])$/.test(code)) {
    main = code.slice(3)
  } else if (/^Digit([0-9])$/.test(code)) {
    main = code.slice(5)
  } else if (/^F([1-9]|1[0-2])$/.test(code)) {
    main = code
    isFkey = true
  } else if (code === 'Space' || key === ' ') {
    main = 'Space'
  } else if (['Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown'].includes(code || key)) {
    main = code || key
  } else if (/^[a-zA-Z0-9]$/.test(key)) {
    main = key.toUpperCase()
  } else if (/^F([1-9]|1[0-2])$/i.test(key)) {
    main = key.toUpperCase()
    isFkey = true
  } else {
    return '__unsupported__'
  }
  if (!e.ctrlKey && !e.altKey && !e.metaKey && e.shiftKey && !isFkey) {
    return '__shift_only__'
  }
  if (
    e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    !e.metaKey &&
    ['C', 'V', 'X', 'Z', 'A', 'S', 'W', 'Q'].includes(main)
  ) {
    return '__blocked_edit__'
  }
  return [...mods, main].join('+')
}

function validateDelayUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!/^https?:\/\/\S+$/i.test(trimmed)) {
    return '测速 URL 必须以 http:// 或 https:// 开头'
  }
  return null
}

function validatePacPort(
  raw: string,
  mixedPort: number,
  controllerPort: number,
  checkCollision: boolean
): { port: number | null; error: string | null } {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    return { port: null, error: 'PAC 端口必须在 1024 - 65534 之间' }
  }
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < 1024 || n > 65534) {
    return { port: null, error: 'PAC 端口必须在 1024 - 65534 之间' }
  }
  if (checkCollision && (n === 7890 || n === 7891 || n === 7897)) {
    return { port: null, error: 'PAC 端口不能占用保留端口 7890/7891/7897' }
  }
  if (checkCollision && (n === mixedPort || n === controllerPort)) {
    return { port: null, error: 'PAC 端口不能与 Mixed 或控制器端口相同' }
  }
  return { port: n, error: null }
}

type SettingsTab = 'appearance' | 'customization' | 'proxy_core' | 'network_dns'

export function SettingsPage() {
  const {
    settings,
    coreStatus,
    profiles,
    setPage,
    consumeSettingsTabIntent,
    settingsTabIntent,
    patchSettings,
    patchAdvanced,
    fontInventory,
    refreshFontInventory,
    refreshCore,
    notify
  } = useAppStore()

  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )
  const [tab, setTab] = useState<SettingsTab>('appearance')
  const mountedRef = useRef(true)
  const updateCheckSeqRef = useRef(0)
  const pacPreviewSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!settingsTabIntent) return
    const nextTab = consumeSettingsTabIntent()
    if (nextTab) setTab(nextTab)
  }, [settingsTabIntent, consumeSettingsTabIntent])

  const [brandNameDraft, setBrandNameDraft] = useState(settings?.brandName ?? '')
  const [brandSubtitleDraft, setBrandSubtitleDraft] = useState(settings?.brandSubtitle ?? '')
  const [mixedPortDraft, setMixedPortDraft] = useState(String(settings?.mixedPort ?? 17890))
  const [controllerPortDraft, setControllerPortDraft] = useState(
    String(settings?.controllerPort ?? 17897)
  )
  const [controllerSecretDraft, setControllerSecretDraft] = useState(
    settings?.controllerSecret ?? ''
  )
  const [nameserversDraft, setNameserversDraft] = useState(
    (settings?.customNameservers ?? []).join(', ')
  )
  const [delayTestUrlDraft, setDelayTestUrlDraft] = useState(
    settings?.delayTestUrl ?? 'https://www.gstatic.com/generate_204'
  )
  const [pacPortDraft, setPacPortDraft] = useState(String(settings?.pacPort ?? 17899))
  const [pacBypassInput, setPacBypassInput] = useState('')
  const [pacPreviewOpen, setPacPreviewOpen] = useState(false)
  const [pacPreview, setPacPreview] = useState<PacScriptPreview | null>(null)
  const [pacPreviewLoading, setPacPreviewLoading] = useState(false)
  const [pacPreviewErr, setPacPreviewErr] = useState<string | null>(null)
  const [recordingHotkey, setRecordingHotkey] = useState<keyof HotkeyConfig | null>(null)
  const [hotkeyErr, setHotkeyErr] = useState<string | null>(null)
  const [serviceStatus, setServiceStatus] = useState<ServiceStatusSnapshot | null>(null)
  const [urlSchemeStatus, setUrlSchemeStatus] = useState<UrlSchemeStatus | null>(null)
  const [urlSchemeBusy, setUrlSchemeBusy] = useState(false)
  const urlSchemeBusyRef = useRef(false)
  const [urlSchemeErr, setUrlSchemeErr] = useState<string | null>(null)
  const [serviceLoading, setServiceLoading] = useState(false)
  const [serviceError, setServiceError] = useState<string | null>(null)
  const [serviceBusy, setServiceBusy] = useState<'install' | 'uninstall' | null>(null)
  const [serviceConfirmMode, setServiceConfirmMode] = useState<'install' | 'uninstall' | null>(null)
  const serviceBusyRef = useRef(false)
  const serviceReqSeqRef = useRef(0)
  const activeTabRef = useRef<SettingsTab>(tab)
  activeTabRef.current = tab
  const [customCssDraft, setCustomCssDraft] = useState(adv.customCss)
  const [presetImportOpen, setPresetImportOpen] = useState(false)
  const [presetImportText, setPresetImportText] = useState('')
  const [presetImportErr, setPresetImportErr] = useState<string | null>(null)
  const [accentHexDraft, setAccentHexDraft] = useState(adv.accentColor)
  const [showSecret, setShowSecret] = useState(false)
  const [fontSizeDraft, setFontSizeDraft] = useState(settings?.font.fontSize ?? 14)
  const [fontWeightDraft, setFontWeightDraft] = useState(settings?.font.fontWeight ?? 400)
  const [uiScaleDraft, setUiScaleDraft] = useState(adv.uiScalePct)
  const [fontScaleDraft, setFontScaleDraft] = useState(adv.fontScalePct)
  const [sidebarWidthDraft, setSidebarWidthDraft] = useState(adv.sidebarWidth)
  const [wallpaperOpacityDraft, setWallpaperOpacityDraft] = useState(adv.wallpaperOpacityPct)
  const [wallpaperBlurDraft, setWallpaperBlurDraft] = useState(adv.wallpaperBlurPx)
  const [cardOpacityDraft, setCardOpacityDraft] = useState(adv.cardOpacityPct)
  const [cardBlurDraft, setCardBlurDraft] = useState(adv.cardBlurPx)
  const [shellOpacityDraft, setShellOpacityDraft] = useState(adv.shellOpacityPct)
  const [tunMtuDraft, setTunMtuDraft] = useState(String(adv.tunMtu))
  const [lanTargetDraft, setLanTargetDraft] = useState('')
  const [webdavUrlDraft, setWebdavUrlDraft] = useState(
    settings?.webdav?.url || 'https://dav.jianguoyun.com/dav/'
  )
  const [webdavDirDraft, setWebdavDirDraft] = useState(settings?.webdav?.backupPath || 'Prismline')
  const [webdavUserDraft, setWebdavUserDraft] = useState(settings?.webdav?.username || '')
  const [webdavPassDraft, setWebdavPassDraft] = useState(settings?.webdav?.password || '')
  const [webdavBackups, setWebdavBackups] = useState<string[]>([])
  const [backupBusy, setBackupBusy] = useState<string | null>(null)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const [updateChannel, setUpdateChannel] = useState<'stable' | 'alpha'>('stable')
  const [updateUseProxy, setUpdateUseProxy] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [releaseCheck, setReleaseCheck] = useState<CoreReleaseCheck | null>(null)
  const [updatingCore, setUpdatingCore] = useState(false)
  const [coreUpdateMsg, setCoreUpdateMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [appReleaseCheck, setAppReleaseCheck] = useState<CoreReleaseCheck | null>(null)
  const [checkingAppRelease, setCheckingAppRelease] = useState(false)
  const [appReleaseErr, setAppReleaseErr] = useState<string | null>(null)
  const [releaseCheckErr, setReleaseCheckErr] = useState<string | null>(null)
  const [webdavRestoreTarget, setWebdavRestoreTarget] = useState<string | null>(null)
  const [backupJsonDraft, setBackupJsonDraft] = useState('')
  const [showRestoreBox, setShowRestoreBox] = useState(false)

  const focusedFieldRef = useRef<string | null>(null)
  const brandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const secretTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const portTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pacPortTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dnsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fontSizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fontWeightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uiScaleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fontScaleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sidebarWidthTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wpOpacityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wpBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cardOpacityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cardBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shellOpacityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestDraftsRef = useRef({
    brandNameDraft,
    brandSubtitleDraft,
    mixedPortDraft,
    controllerPortDraft,
    pacPortDraft,
    controllerSecretDraft,
    nameserversDraft,
    fontSizeDraft,
    fontWeightDraft,
    uiScaleDraft,
    fontScaleDraft,
    sidebarWidthDraft,
    wallpaperOpacityDraft,
    wallpaperBlurDraft,
    cardOpacityDraft,
    cardBlurDraft,
    shellOpacityDraft
  })
  latestDraftsRef.current = {
    brandNameDraft,
    brandSubtitleDraft,
    mixedPortDraft,
    controllerPortDraft,
    pacPortDraft,
    controllerSecretDraft,
    nameserversDraft,
    fontSizeDraft,
    fontWeightDraft,
    uiScaleDraft,
    fontScaleDraft,
    sidebarWidthDraft,
    wallpaperOpacityDraft,
    wallpaperBlurDraft,
    cardOpacityDraft,
    cardBlurDraft,
    shellOpacityDraft
  }

  const prevCustomCssRef = useRef(adv.customCss)
  useEffect(() => {
    if (!settings) return
    if (focusedFieldRef.current !== 'brandName' && brandTimerRef.current === null) {
      setBrandNameDraft(settings.brandName)
    }
    if (focusedFieldRef.current !== 'brandSubtitle' && brandTimerRef.current === null) {
      setBrandSubtitleDraft(settings.brandSubtitle)
    }
    if (focusedFieldRef.current !== 'mixedPort' && portTimerRef.current === null) {
      setMixedPortDraft(String(settings.mixedPort))
    }
    if (focusedFieldRef.current !== 'controllerPort' && portTimerRef.current === null) {
      setControllerPortDraft(String(settings.controllerPort))
    }
    if (focusedFieldRef.current !== 'pacPort' && pacPortTimerRef.current === null) {
      setPacPortDraft(String(settings.pacPort ?? 17899))
    }
    if (focusedFieldRef.current !== 'controllerSecret' && secretTimerRef.current === null) {
      setControllerSecretDraft(settings.controllerSecret)
    }
    if (focusedFieldRef.current !== 'nameservers' && dnsTimerRef.current === null) {
      setNameserversDraft(settings.customNameservers.join(', '))
    }
    if (focusedFieldRef.current !== 'delayTestUrl') {
      setDelayTestUrlDraft(settings.delayTestUrl)
    }
    if (focusedFieldRef.current !== 'customCss' && prevCustomCssRef.current !== adv.customCss) {
      setCustomCssDraft(adv.customCss)
    }
    prevCustomCssRef.current = adv.customCss
    if (focusedFieldRef.current !== 'accentColor') setAccentHexDraft(adv.accentColor)
    if (fontSizeTimerRef.current === null) setFontSizeDraft(settings.font.fontSize)
    if (fontWeightTimerRef.current === null) setFontWeightDraft(settings.font.fontWeight)
    if (uiScaleTimerRef.current === null) setUiScaleDraft(adv.uiScalePct)
    if (fontScaleTimerRef.current === null) setFontScaleDraft(adv.fontScalePct)
    if (sidebarWidthTimerRef.current === null) setSidebarWidthDraft(adv.sidebarWidth)
    if (wpOpacityTimerRef.current === null) setWallpaperOpacityDraft(adv.wallpaperOpacityPct)
    if (wpBlurTimerRef.current === null) setWallpaperBlurDraft(adv.wallpaperBlurPx)
    if (cardOpacityTimerRef.current === null) setCardOpacityDraft(adv.cardOpacityPct)
    if (cardBlurTimerRef.current === null) setCardBlurDraft(adv.cardBlurPx)
    if (shellOpacityTimerRef.current === null) setShellOpacityDraft(adv.shellOpacityPct)
    if (focusedFieldRef.current !== 'tunMtu') setTunMtuDraft(String(adv.tunMtu))
    if (focusedFieldRef.current !== 'webdavUrl') {
      setWebdavUrlDraft(settings.webdav?.url || 'https://dav.jianguoyun.com/dav/')
    }
    if (focusedFieldRef.current !== 'webdavDir') {
      setWebdavDirDraft(settings.webdav?.backupPath || 'Prismline')
    }
    if (focusedFieldRef.current !== 'webdavUser') {
      setWebdavUserDraft(settings.webdav?.username || '')
    }
    if (focusedFieldRef.current !== 'webdavPass') {
      setWebdavPassDraft(settings.webdav?.password || '')
    }
  }, [settings, adv.customCss, adv.accentColor, adv.uiScalePct, adv.fontScalePct, adv.sidebarWidth, adv.wallpaperOpacityPct, adv.wallpaperBlurPx, adv.cardOpacityPct, adv.cardBlurPx, adv.shellOpacityPct, adv.tunMtu])

  useEffect(() => {
    return () => {
      const store = useAppStore.getState()
      const latest = store.settings
      const d = latestDraftsRef.current
      const settingsPatch: Partial<AppSettings> = {}
      const advPatch: Record<string, unknown> = {}
      let fontPatch: AppSettings['font'] | null = null

      if (brandTimerRef.current) {
        clearTimeout(brandTimerRef.current)
        brandTimerRef.current = null
        if (latest) {
          const nextName = d.brandNameDraft.trim() || latest.brandName
          const nextSub = d.brandSubtitleDraft.trim()
          if (nextName !== latest.brandName) settingsPatch.brandName = nextName
          if (nextSub !== latest.brandSubtitle) settingsPatch.brandSubtitle = nextSub
        }
      }
      if (secretTimerRef.current) {
        clearTimeout(secretTimerRef.current)
        secretTimerRef.current = null
        if (latest && !validateControllerSecret(d.controllerSecretDraft)) {
          if (d.controllerSecretDraft !== latest.controllerSecret) {
            settingsPatch.controllerSecret = d.controllerSecretDraft
          }
        }
      }
      if (portTimerRef.current) {
        clearTimeout(portTimerRef.current)
        portTimerRef.current = null
        const pv = validateSettingsPorts(d.mixedPortDraft, d.controllerPortDraft)
        if (latest && pv.mixedPort !== null && pv.controllerPort !== null) {
          if (pv.mixedPort !== latest.mixedPort) settingsPatch.mixedPort = pv.mixedPort
          if (pv.controllerPort !== latest.controllerPort) {
            settingsPatch.controllerPort = pv.controllerPort
          }
        }
      }
      if (pacPortTimerRef.current) {
        clearTimeout(pacPortTimerRef.current)
        pacPortTimerRef.current = null
        if (latest) {
          const isPac = latest.systemProxyEnabled && latest.systemProxyMode === 'pac'
          const pp = validatePacPort(
            d.pacPortDraft,
            settingsPatch.mixedPort ?? latest.mixedPort,
            settingsPatch.controllerPort ?? latest.controllerPort,
            isPac
          )
          if (pp.port !== null && pp.port !== (latest.pacPort ?? 17899)) {
            settingsPatch.pacPort = pp.port
          }
        }
      }
      if (dnsTimerRef.current) {
        clearTimeout(dnsTimerRef.current)
        dnsTimerRef.current = null
        const dv = parseCustomNameservers(d.nameserversDraft)
        if (latest && dv.list) {
          settingsPatch.customNameservers = dv.list
        }
      }
      if (fontSizeTimerRef.current) {
        clearTimeout(fontSizeTimerRef.current)
        fontSizeTimerRef.current = null
        if (latest) fontPatch = { ...(fontPatch ?? latest.font), fontSize: d.fontSizeDraft }
      }
      if (fontWeightTimerRef.current) {
        clearTimeout(fontWeightTimerRef.current)
        fontWeightTimerRef.current = null
        if (latest) fontPatch = { ...(fontPatch ?? latest.font), fontWeight: d.fontWeightDraft }
      }
      if (uiScaleTimerRef.current) {
        clearTimeout(uiScaleTimerRef.current)
        uiScaleTimerRef.current = null
        advPatch.uiScalePct = d.uiScaleDraft
      }
      if (fontScaleTimerRef.current) {
        clearTimeout(fontScaleTimerRef.current)
        fontScaleTimerRef.current = null
        advPatch.fontScalePct = d.fontScaleDraft
      }
      if (sidebarWidthTimerRef.current) {
        clearTimeout(sidebarWidthTimerRef.current)
        sidebarWidthTimerRef.current = null
        advPatch.sidebarWidth = d.sidebarWidthDraft
      }
      if (wpOpacityTimerRef.current) {
        clearTimeout(wpOpacityTimerRef.current)
        wpOpacityTimerRef.current = null
        advPatch.wallpaperOpacityPct = d.wallpaperOpacityDraft
      }
      if (wpBlurTimerRef.current) {
        clearTimeout(wpBlurTimerRef.current)
        wpBlurTimerRef.current = null
        advPatch.wallpaperBlurPx = d.wallpaperBlurDraft
      }
      if (cardOpacityTimerRef.current) {
        clearTimeout(cardOpacityTimerRef.current)
        cardOpacityTimerRef.current = null
        advPatch.cardOpacityPct = d.cardOpacityDraft
      }
      if (cardBlurTimerRef.current) {
        clearTimeout(cardBlurTimerRef.current)
        cardBlurTimerRef.current = null
        advPatch.cardBlurPx = d.cardBlurDraft
      }
      if (shellOpacityTimerRef.current) {
        clearTimeout(shellOpacityTimerRef.current)
        shellOpacityTimerRef.current = null
        advPatch.shellOpacityPct = d.shellOpacityDraft
      }
      if (fontPatch) settingsPatch.font = fontPatch
      if (Object.keys(settingsPatch).length > 0) {
        void store.patchSettings(settingsPatch).catch(() => undefined)
      }
      if (Object.keys(advPatch).length > 0) {
        void store.patchAdvanced(advPatch).catch(() => undefined)
      }
    }
  }, [])

  const portValidation = useMemo(
    () => validateSettingsPorts(mixedPortDraft, controllerPortDraft),
    [mixedPortDraft, controllerPortDraft]
  )
  const effectiveSysProxyMode: SystemProxyMode = !settings?.systemProxyEnabled
    ? 'off'
    : settings.systemProxyMode === 'pac'
      ? 'pac'
      : 'manual'
  const pacPortValidation = useMemo(
    () =>
      validatePacPort(
        pacPortDraft,
        settings?.mixedPort ?? 17890,
        settings?.controllerPort ?? 17897,
        effectiveSysProxyMode === 'pac'
      ),
    [pacPortDraft, settings?.mixedPort, settings?.controllerPort, effectiveSysProxyMode]
  )
  const pacUrl = `http://127.0.0.1:${pacPortValidation.port ?? settings?.pacPort ?? 17899}/proxy.pac`
  const pacCustomBypass = settings?.pacCustomBypass ?? ['localhost', '127.0.0.1', '*.local', '*.lan']
  const hotkeyCfg: HotkeyConfig = settings?.hotkeys ?? {
    toggleWindow: '',
    cycleSysproxy: '',
    toggleTun: '',
    cycleProxyMode: ''
  }

  useEffect(() => {
    if (tab !== 'proxy_core') {
      if (recordingHotkey !== null) {
        setRecordingHotkey(null)
        setHotkeyErr(null)
      }
      if (serviceConfirmMode !== null) {
        setServiceConfirmMode(null)
      }
    }
  }, [tab, recordingHotkey, serviceConfirmMode])

  const loadServiceStatus = useCallback(async () => {
    if (serviceBusyRef.current) return
    const reqId = ++serviceReqSeqRef.current
    setServiceLoading(true)
    setServiceError(null)
    try {
      const snap = await api.getServiceStatus()
      if (!mountedRef.current || reqId !== serviceReqSeqRef.current) return
      setServiceStatus(snap)
      setServiceError(null)
    } catch (e) {
      if (!mountedRef.current || reqId !== serviceReqSeqRef.current) return
      const msg = String(e)
      setServiceError(msg)
      if (activeTabRef.current === 'proxy_core') {
        notify('err', `读取系统服务状态失败：${msg}`)
      }
    } finally {
      if (mountedRef.current && reqId === serviceReqSeqRef.current) {
        setServiceLoading(false)
      }
    }
  }, [notify])

  useEffect(() => {
    if (tab !== 'proxy_core' || serviceBusyRef.current) return
    void loadServiceStatus()
  }, [tab, loadServiceStatus])

  useEffect(() => {
    if (tab !== 'proxy_core') return
    let cancelled = false
    void api
      .getUrlSchemeStatus()
      .then((st) => {
        if (!cancelled) {
          setUrlSchemeStatus(st)
          setUrlSchemeErr(null)
        }
      })
      .catch((e) => {
        if (!cancelled) setUrlSchemeErr(String(e))
      })
    return () => {
      cancelled = true
    }
  }, [tab])

  const handleToggleUrlScheme = async (enabled: boolean) => {
    if (urlSchemeBusyRef.current) return
    urlSchemeBusyRef.current = true
    setUrlSchemeBusy(true)
    setUrlSchemeErr(null)
    try {
      const next = await api.setUrlSchemeEnabled(enabled)
      if (mountedRef.current) setUrlSchemeStatus(next)
      notify('ok', enabled ? '已注册 HKCU prismline://、clash:// 与 mihomo:// 协议关联' : '已解除 prismline://、clash:// 与 mihomo:// 协议关联')
    } catch (e) {
      if (mountedRef.current) setUrlSchemeErr(String(e))
    } finally {
      urlSchemeBusyRef.current = false
      if (mountedRef.current) setUrlSchemeBusy(false)
    }
  }

  const handleConfirmServiceAction = async () => {
    if (serviceBusyRef.current) return
    const mode = serviceConfirmMode
    if (!mode) return
    serviceBusyRef.current = true
    const reqId = ++serviceReqSeqRef.current
    setServiceConfirmMode(null)
    setServiceBusy(mode)
    setServiceLoading(false)
    setServiceError(null)
    try {
      const snap =
        mode === 'install'
          ? await api.installPrismlineService()
          : await api.uninstallPrismlineService()
      if (!mountedRef.current || reqId !== serviceReqSeqRef.current) return
      setServiceStatus(snap)
      notify(
        'ok',
        mode === 'install'
          ? '已发起 PrismlineService 安装请求（请在 UAC 窗口确认）'
          : '已发起 PrismlineService 卸载请求（请在 UAC 窗口确认）'
      )
    } catch (e) {
      if (!mountedRef.current || reqId !== serviceReqSeqRef.current) return
      const msg = String(e)
      setServiceError(msg)
      if (activeTabRef.current === 'proxy_core') {
        notify('err', msg)
      }
    } finally {
      serviceBusyRef.current = false
      if (mountedRef.current) setServiceBusy(null)
    }
  }

  useEffect(() => {
    if (!recordingHotkey) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.repeat) return
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingHotkey(null)
        setHotkeyErr(null)
        return
      }
      const combo = formatKeyboardEventCombo(e)
      if (combo === null) return
      if (combo === '') {
        setHotkeyErr('全局快捷键必须至少包含一个修饰键（Ctrl / Alt / Shift / Win）')
        return
      }
      if (combo === '__shift_only__') {
        setHotkeyErr('请勿仅使用 Shift + 字符作为全局快捷键（请搭配 Ctrl / Alt / Win）')
        return
      }
      if (combo === '__blocked_edit__') {
        setHotkeyErr('请勿占用常用编辑快捷键（Ctrl+C/V/X/Z/A/S/W/Q）')
        return
      }
      if (combo === '__unsupported__') {
        setHotkeyErr('仅支持字母、数字、F1–F12、Space、Insert、Delete、Home、End、PageUp、PageDown')
        return
      }
      const current: HotkeyConfig = useAppStore.getState().settings?.hotkeys ?? {
        toggleWindow: '',
        cycleSysproxy: '',
        toggleTun: '',
        cycleProxyMode: ''
      }
      const dupEntry = HOTKEY_FIELDS.find(
        (f) => f.key !== recordingHotkey && (current[f.key] || '').toUpperCase() === combo.toUpperCase()
      )
      if (dupEntry) {
        setHotkeyErr(`快捷键 ${combo} 已被「${dupEntry.label}」占用`)
        return
      }
      setHotkeyErr(null)
      setRecordingHotkey(null)
      void patchSettings({ hotkeys: { ...current, [recordingHotkey]: combo } })
        .then(() => notify('ok', `已绑定快捷键：${combo}`))
        .catch((err) => setHotkeyErr(String(err)))
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recordingHotkey, patchSettings, notify])

  const loadPacPreview = useCallback(async () => {
    const reqId = ++pacPreviewSeqRef.current
    setPacPreviewLoading(true)
    setPacPreviewErr(null)
    try {
      const res = await api.getPacScriptPreview()
      if (!mountedRef.current || reqId !== pacPreviewSeqRef.current) return
      setPacPreview(res)
    } catch (e) {
      if (!mountedRef.current || reqId !== pacPreviewSeqRef.current) return
      setPacPreviewErr(String(e))
    } finally {
      if (mountedRef.current && reqId === pacPreviewSeqRef.current) {
        setPacPreviewLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!pacPreviewOpen) return
    void loadPacPreview()
  }, [
    pacPreviewOpen,
    loadPacPreview,
    settings?.pacPort,
    settings?.mixedPort,
    settings?.systemProxyEnabled,
    settings?.systemProxyMode,
    settings?.pacCustomBypass,
    coreStatus?.running
  ])

  const commitPacPortIfValid = useCallback(
    async (raw: string) => {
      const latest = useAppStore.getState().settings
      if (!latest) return
      const isPac = latest.systemProxyEnabled && latest.systemProxyMode === 'pac'
      const v = validatePacPort(raw, latest.mixedPort, latest.controllerPort, isPac)
      if (v.port === null || v.port === (latest.pacPort ?? 17899)) return
      try {
        await patchSettings({ pacPort: v.port })
      } catch {
        const fb = useAppStore.getState().settings
        if (fb) setPacPortDraft(String(fb.pacPort ?? 17899))
      }
    },
    [patchSettings]
  )

  const handleAddPacBypass = () => {
    const clean = pacBypassInput.trim()
    if (!clean) return
    if (clean.length > 256 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(clean)) {
      notify('err', '直连规则不能包含控制字符、换行或超过 256 字符')
      return
    }
    if (pacCustomBypass.length >= 64) {
      notify('err', 'PAC 自定义直连规则最多允许 64 条')
      return
    }
    if (pacCustomBypass.some((x) => x.toLowerCase() === clean.toLowerCase())) {
      setPacBypassInput('')
      notify('info', `直连规则已存在：${clean}`)
      return
    }
    setPacBypassInput('')
    safePatchSettings({ pacCustomBypass: [...pacCustomBypass, clean] })
  }

  const handleRemovePacBypass = (target: string) => {
    safePatchSettings({ pacCustomBypass: pacCustomBypass.filter((x) => x !== target) })
  }

  const handleCopyPacUrl = async () => {
    const ok = await copyTextWithFallback(pacUrl)
    notify(ok ? 'ok' : 'info', ok ? `已复制 PAC 地址：${pacUrl}` : `请手动复制 PAC 地址：${pacUrl}`)
  }
  const secretError = useMemo(
    () => validateControllerSecret(controllerSecretDraft),
    [controllerSecretDraft]
  )
  const dnsValidation = useMemo(
    () => parseCustomNameservers(nameserversDraft),
    [nameserversDraft]
  )
  const delayUrlError = useMemo(
    () => validateDelayUrl(delayTestUrlDraft),
    [delayTestUrlDraft]
  )

  const commitBrandDrafts = useCallback(
    async (nextName: string, nextSubtitle: string) => {
      const latest = useAppStore.getState().settings
      if (!latest) return
      if (nextName === latest.brandName && nextSubtitle === latest.brandSubtitle) return
      try {
        await patchSettings({ brandName: nextName, brandSubtitle: nextSubtitle })
      } catch {
        const fallback = useAppStore.getState().settings
        if (fallback) {
          setBrandNameDraft(fallback.brandName)
          setBrandSubtitleDraft(fallback.brandSubtitle)
        }
      }
    },
    [patchSettings]
  )

  const commitSecretDraft = useCallback(
    async (nextSecret: string) => {
      const latest = useAppStore.getState().settings
      if (!latest) return
      const trimmedSecret = nextSecret.trim()
      if (validateControllerSecret(trimmedSecret) !== null) return
      if (trimmedSecret === latest.controllerSecret) return
      try {
        await patchSettings({ controllerSecret: trimmedSecret })
        await refreshCore()
      } catch {
        const fallback = useAppStore.getState().settings
        if (fallback) setControllerSecretDraft(fallback.controllerSecret)
      }
    },
    [patchSettings, refreshCore]
  )

  const commitPortsIfValid = useCallback(
    async (mixedRaw: string, controllerRaw: string) => {
      const v = validateSettingsPorts(mixedRaw, controllerRaw)
      if (v.mixedPort === null || v.controllerPort === null) return
      const latest = useAppStore.getState().settings
      if (!latest) return
      if (latest.mixedPort === v.mixedPort && latest.controllerPort === v.controllerPort) return
      try {
        await patchSettings({ mixedPort: v.mixedPort, controllerPort: v.controllerPort })
        await refreshCore()
      } catch {
        const fallback = useAppStore.getState().settings
        if (fallback) {
          setMixedPortDraft(String(fallback.mixedPort))
          setControllerPortDraft(String(fallback.controllerPort))
        }
      }
    },
    [patchSettings, refreshCore]
  )

  const commitNameserversIfValid = useCallback(
    async (raw: string) => {
      const parsed = parseCustomNameservers(raw)
      if (!parsed.list) return
      const latest = useAppStore.getState().settings
      if (!latest) return
      if (parsed.list.join(',') === latest.customNameservers.join(',')) return
      try {
        await patchSettings({ customNameservers: parsed.list })
        await refreshCore()
      } catch {
        const fallback = useAppStore.getState().settings
        if (fallback) setNameserversDraft(fallback.customNameservers.join(', '))
      }
    },
    [patchSettings, refreshCore]
  )

  const unifiedFontOptions = useMemo<CSelectOption[]>(() => {
    const sysFonts = fontInventory?.systemFonts ?? []
    const list: CSelectOption[] = [
      { value: 'auto', label: '智能推荐（本地导入 → 苹方 → 鸿蒙黑体 → MiSans）', badge: '推荐' },
      { value: 'builtinHarmony', label: '内置 HarmonyOS Sans / MiSans', badge: '内置' }
    ]
    for (const cf of fontInventory?.customFonts ?? []) {
      list.push({
        value: `custom:${cf.id}`,
        label: cf.displayName,
        badge: `本地导入 · ${cf.format}`
      })
    }
    for (const sf of sysFonts) {
      list.push({
        value: `sys:${sf.family}`,
        label: sf.name && sf.name !== sf.family ? `${sf.name} (${sf.family})` : sf.family,
        badge: sf.isPingfang ? '系统苹方' : '系统已装'
      })
    }
    if (!sysFonts.some((sf) => sf.family.toLowerCase() === 'microsoft yahei ui')) {
      list.push({ value: 'systemYaHei', label: '微软雅黑 UI (Microsoft YaHei UI)', badge: '系统' })
    }
    return list
  }, [fontInventory])

  if (!settings) return null

  const scheduleBrandCommit = (nextName: string, nextSubtitle: string) => {
    if (brandTimerRef.current) clearTimeout(brandTimerRef.current)
    brandTimerRef.current = setTimeout(() => {
      brandTimerRef.current = null
      void commitBrandDrafts(nextName, nextSubtitle)
    }, DRAFT_DEBOUNCE_MS)
  }

  const flushBrandCommit = () => {
    if (brandTimerRef.current) {
      clearTimeout(brandTimerRef.current)
      brandTimerRef.current = null
    }
    void commitBrandDrafts(brandNameDraft, brandSubtitleDraft)
  }

  const scheduleSecretCommit = (nextSecret: string) => {
    if (secretTimerRef.current) clearTimeout(secretTimerRef.current)
    if (validateControllerSecret(nextSecret) !== null) return
    secretTimerRef.current = setTimeout(() => {
      secretTimerRef.current = null
      void commitSecretDraft(nextSecret)
    }, DRAFT_DEBOUNCE_MS)
  }

  const flushSecretCommit = () => {
    if (secretTimerRef.current) {
      clearTimeout(secretTimerRef.current)
      secretTimerRef.current = null
    }
    void commitSecretDraft(controllerSecretDraft)
  }

  const schedulePortCommit = (nextMixed: string, nextController: string) => {
    if (portTimerRef.current) clearTimeout(portTimerRef.current)
    const v = validateSettingsPorts(nextMixed, nextController)
    if (v.mixedPort === null || v.controllerPort === null) return
    portTimerRef.current = setTimeout(() => {
      portTimerRef.current = null
      void commitPortsIfValid(nextMixed, nextController)
    }, DRAFT_DEBOUNCE_MS)
  }

  const flushPortCommit = () => {
    if (portTimerRef.current) {
      clearTimeout(portTimerRef.current)
      portTimerRef.current = null
    }
    void commitPortsIfValid(mixedPortDraft, controllerPortDraft)
  }

  const scheduleDnsCommit = (raw: string) => {
    if (dnsTimerRef.current) clearTimeout(dnsTimerRef.current)
    if (!parseCustomNameservers(raw).list) return
    dnsTimerRef.current = setTimeout(() => {
      dnsTimerRef.current = null
      void commitNameserversIfValid(raw)
    }, DRAFT_DEBOUNCE_MS)
  }

  const flushDnsCommit = () => {
    if (dnsTimerRef.current) {
      clearTimeout(dnsTimerRef.current)
      dnsTimerRef.current = null
    }
    void commitNameserversIfValid(nameserversDraft)
  }

  const safePatchAdvanced = (patch: Parameters<typeof patchAdvanced>[0]) => {
    void patchAdvanced(patch).catch(() => undefined)
  }

  const safePatchSettings = (patch: Parameters<typeof patchSettings>[0]) => {
    void patchSettings(patch).catch(() => undefined)
  }

  const handleImportWallpaper = async () => {
    try {
      let filePath = ''
      if (api.isDesktop()) {
        const { open } = await import('@tauri-apps/plugin-dialog')
        const picked = await open({
          multiple: false,
          filters: [{ name: '背景图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
        })
        if (typeof picked !== 'string') return
        filePath = picked
      } else {
        filePath = 'C:\\Pictures\\wallpaper.png'
      }
      const savedName = await api.importCustomWallpaper(filePath)
      if (!mountedRef.current) return
      await patchAdvanced({ wallpaperMode: 'custom', wallpaperDataPath: savedName })
      notify('ok', '已导入自定义背景壁纸')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleClearWallpaper = async () => {
    try {
      await api.clearCustomWallpaper()
      if (!mountedRef.current) return
      const curMode = useAppStore.getState().settings?.advanced?.wallpaperMode ?? 'none'
      await patchAdvanced({
        wallpaperMode: curMode === 'custom' ? 'none' : curMode,
        wallpaperDataPath: null
      })
      notify('info', '已清除自定义背景壁纸')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const saveWebDavDraft = async () => {
    const cur = useAppStore.getState().settings?.webdav
    const nextWebDav = {
      url: webdavUrlDraft.trim() || 'https://dav.jianguoyun.com/dav/',
      backupPath: webdavDirDraft.trim() || 'Prismline',
      username: webdavUserDraft.trim(),
      password: webdavPassDraft
    }
    if (
      cur &&
      cur.url === nextWebDav.url &&
      cur.backupPath === nextWebDav.backupPath &&
      cur.username === nextWebDav.username &&
      cur.password === nextWebDav.password
    ) {
      return
    }
    await patchSettings({ webdav: nextWebDav })
  }

  const handleExportLocalBackup = async () => {
    setBackupBusy('export')
    try {
      if (isTauriEnv()) {
        const { save } = await import('@tauri-apps/plugin-dialog')
        const targetPath = await save({
          defaultPath: `prismline-backup-${new Date().toISOString().slice(0, 10)}.json`,
          filters: [{ name: 'Prismline Backup JSON', extensions: ['json'] }]
        })
        if (!targetPath) return
        const savedPath = await api.exportLocalBackupToFile(targetPath, false)
        notify('ok', `备份已保存至 ${savedPath}（已自动脱敏 WebDAV 与代理池密码）`)
        return
      }
      const json = await api.exportLocalBackup(false)
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `prismline-backup-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(a)
      try {
        a.click()
      } finally {
        a.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      notify('ok', '已导出全量配置备份 JSON（已自动脱敏 WebDAV 与代理池密码）')
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBackupBusy(null)
    }
  }

  const handleImportLocalBackupFile = async () => {
    if (!isTauriEnv()) {
      setShowRestoreBox(true)
      return
    }
    setBackupBusy('import')
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Prismline Backup JSON', extensions: ['json'] }]
      })
      const filePath = typeof selected === 'string' ? selected : null
      if (!filePath) return
      await api.importLocalBackupFromFile(filePath)
      setShowRestoreBox(false)
      setBackupJsonDraft('')
      await useAppStore.getState().bootstrap()
      notify('ok', '已从本地备份文件恢复并同步刷新（系统代理保持未改动）')
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBackupBusy(null)
    }
  }

  const handleImportLocalBackup = async () => {
    if (!backupJsonDraft.trim()) {
      notify('err', '请先粘贴备份 JSON 内容')
      return
    }
    setBackupBusy('import')
    try {
      await api.importLocalBackup(backupJsonDraft)
      setShowRestoreBox(false)
      setBackupJsonDraft('')
      await useAppStore.getState().bootstrap()
      notify('ok', '本地备份已恢复并同步刷新（系统代理保持未改动）')
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBackupBusy(null)
    }
  }

  const handleWebDavUpload = async () => {
    setBackupBusy('wd-upload')
    try {
      await saveWebDavDraft()
      const file = await api.webdavUploadBackup()
      notify('ok', `已上传备份至 WebDAV：${file}`)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBackupBusy(null)
    }
  }

  const handleWebDavList = async () => {
    setBackupBusy('wd-list')
    try {
      await saveWebDavDraft()
      const files = await api.webdavListBackups()
      setWebdavBackups(files)
      notify('info', files.length > 0 ? `检测到 ${files.length} 份云端备份` : '云端目录暂无备份文件')
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBackupBusy(null)
    }
  }

  const handleWebDavRestore = async (filename: string) => {
    setBackupBusy(`wd-restore-${filename}`)
    try {
      await api.webdavRestoreBackup(filename)
      await useAppStore.getState().bootstrap()
      notify('ok', `已从云端备份恢复：${filename}`)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBackupBusy(null)
    }
  }

  const handleImportFont = async () => {
    try {
      let filePath = ''
      if (api.isDesktop()) {
        const { open } = await import('@tauri-apps/plugin-dialog')
        const picked = await open({
          multiple: false,
          filters: [{ name: '字体文件 (.ttf / .otf / .woff2)', extensions: ['ttf', 'otf', 'woff2'] }]
        })
        if (typeof picked !== 'string') return
        filePath = picked
      } else {
        filePath = 'C:\\Fonts\\PingFangSC-Regular.ttf'
      }

      const imported = await api.importCustomFont(filePath)
      await refreshFontInventory()
      const currFont = useAppStore.getState().settings?.font ?? settings.font
      await patchSettings({
        font: {
          ...currFont,
          preference: 'customImported',
          customFontId: imported.id
        }
      })
      notify('ok', `已导入字体「${imported.displayName}」并立即应用`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleDeleteCustomFont = async (fontId: string, label: string) => {
    try {
      const curr = useAppStore.getState().settings?.font ?? settings.font
      if (curr.preference === 'customImported' && curr.customFontId === fontId) {
        await patchSettings({
          font: {
            ...curr,
            preference: 'auto',
            customFontId: null
          }
        })
      }
      await api.deleteCustomFont(fontId)
      unloadCustomFontCache(fontId)
      await refreshFontInventory()
      notify('ok', `已删除自定义字体「${label}」`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const selectedUnifiedFont = (() => {
    const f = settings.font
    if (f.preference === 'customImported' && f.customFontId) {
      const candidate = `custom:${f.customFontId}`
      if (unifiedFontOptions.some((o) => o.value === candidate)) return candidate
    }
    if (f.preference === 'systemCustom' && f.systemFontFamily) {
      const candidate = `sys:${f.systemFontFamily}`
      if (unifiedFontOptions.some((o) => o.value === candidate)) return candidate
    }
    if (f.preference === 'systemPingFang') {
      if (unifiedFontOptions.some((o) => o.value === 'sys:PingFang SC')) return 'sys:PingFang SC'
      return 'auto'
    }
    if (f.preference === 'builtinHarmony') return 'builtinHarmony'
    if (f.preference === 'systemYaHei') {
      const yaheiSys = (fontInventory?.systemFonts ?? []).find(
        (sf) => sf.family.toLowerCase() === 'microsoft yahei ui'
      )
      return yaheiSys ? `sys:${yaheiSys.family}` : 'systemYaHei'
    }
    return 'auto'
  })()

  const handleSelectUnifiedFont = (val: string) => {
    const curr = useAppStore.getState().settings?.font ?? settings.font
    let nextFont = { ...curr }
    if (val === 'auto') {
      nextFont = { ...nextFont, preference: 'auto' as FontPreference, customFontId: null }
    } else if (val === 'builtinHarmony') {
      nextFont = { ...nextFont, preference: 'builtinHarmony' as FontPreference, customFontId: null }
    } else if (val === 'systemYaHei') {
      nextFont = { ...nextFont, preference: 'systemYaHei' as FontPreference, customFontId: null }
    } else if (val.startsWith('custom:')) {
      nextFont = {
        ...nextFont,
        preference: 'customImported' as FontPreference,
        customFontId: val.slice('custom:'.length)
      }
    } else if (val.startsWith('sys:')) {
      const fam = val.slice('sys:'.length)
      nextFont = {
        ...nextFont,
        preference:
          fam === 'PingFang SC'
            ? ('systemPingFang' as FontPreference)
            : ('systemCustom' as FontPreference),
        systemFontFamily: fam
      }
    }
    safePatchSettings({ font: nextFont })
  }

  const handleFontSizeChange = (next: number) => {
    setFontSizeDraft(next)
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--app-font-size', `${next}px`)
    }
    if (fontSizeTimerRef.current) clearTimeout(fontSizeTimerRef.current)
    fontSizeTimerRef.current = setTimeout(() => {
      fontSizeTimerRef.current = null
      const curr = useAppStore.getState().settings?.font ?? settings.font
      void patchSettings({ font: { ...curr, fontSize: next } }).catch(() => {
        const fb = useAppStore.getState().settings?.font.fontSize ?? 14
        setFontSizeDraft(fb)
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--app-font-size', `${fb}px`)
        }
      })
    }, 120)
  }

  const handleFontWeightChange = (next: number, immediate = false) => {
    setFontWeightDraft(next)
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--app-font-weight', String(next))
    }
    if (fontWeightTimerRef.current) {
      clearTimeout(fontWeightTimerRef.current)
      fontWeightTimerRef.current = null
    }
    const commit = () => {
      const curr = useAppStore.getState().settings?.font ?? settings.font
      void patchSettings({ font: { ...curr, fontWeight: next } }).catch(() => {
        const fb = useAppStore.getState().settings?.font.fontWeight ?? 400
        setFontWeightDraft(fb)
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--app-font-weight', String(fb))
        }
      })
    }
    if (immediate) commit()
    else {
      fontWeightTimerRef.current = setTimeout(() => {
        fontWeightTimerRef.current = null
        commit()
      }, 120)
    }
  }

  const handleUiScaleChange = (next: number, immediate = false) => {
    const clamped = Math.min(135, Math.max(85, Math.round(next)))
    setUiScaleDraft(clamped)
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--ui-scale', String(clamped / 100))
    }
    if (uiScaleTimerRef.current) {
      clearTimeout(uiScaleTimerRef.current)
      uiScaleTimerRef.current = null
    }
    const commit = () => {
      void patchAdvanced({ uiScalePct: clamped }).catch(() => {
        const fb = normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).uiScalePct
        setUiScaleDraft(fb)
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--ui-scale', String(fb / 100))
        }
      })
    }
    if (immediate) commit()
    else {
      uiScaleTimerRef.current = setTimeout(() => {
        uiScaleTimerRef.current = null
        commit()
      }, 120)
    }
  }

  const handleFontScaleChange = (next: number, immediate = false) => {
    const clamped = Math.min(135, Math.max(85, Math.round(next)))
    setFontScaleDraft(clamped)
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--font-scale', String(clamped / 100))
    }
    if (fontScaleTimerRef.current) {
      clearTimeout(fontScaleTimerRef.current)
      fontScaleTimerRef.current = null
    }
    const commit = () => {
      void patchAdvanced({ fontScalePct: clamped }).catch(() => {
        const fb = normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).fontScalePct
        setFontScaleDraft(fb)
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--font-scale', String(fb / 100))
        }
      })
    }
    if (immediate) commit()
    else {
      fontScaleTimerRef.current = setTimeout(() => {
        fontScaleTimerRef.current = null
        commit()
      }, 120)
    }
  }

  const handleSidebarWidthChange = (next: number) => {
    setSidebarWidthDraft(next)
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--sidebar-base-w', `${next}px`)
    }
    if (sidebarWidthTimerRef.current) clearTimeout(sidebarWidthTimerRef.current)
    sidebarWidthTimerRef.current = setTimeout(() => {
      sidebarWidthTimerRef.current = null
      void patchAdvanced({ sidebarWidth: next }).catch(() => {
        const fb = normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).sidebarWidth
        setSidebarWidthDraft(fb)
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--sidebar-base-w', `${fb}px`)
        }
      })
    }, 120)
  }

  const handlePickMihomo = async () => {
    if (!api.isDesktop()) return
    const { open } = await import('@tauri-apps/plugin-dialog')
    const picked = await open({
      multiple: false,
      filters: [{ name: 'Mihomo 内核', extensions: ['exe'] }]
    })
    if (typeof picked === 'string') {
      try {
        await patchSettings({ mihomoPath: picked })
        await refreshCore()
        notify('ok', '已更新并同步 Mihomo 内核路径')
      } catch {
        // store already notifies
      }
    }
  }

  const handleClearMihomoPath = async () => {
    try {
      await patchSettings({ mihomoPath: null })
      await refreshCore()
      notify('info', '已恢复自动探测 Mihomo 内核')
    } catch {
      // store already notifies
    }
  }

  const toggleStringItem = (list: string[], id: string): string[] =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id]

  const moveNavOrder = (id: NavPage, dir: -1 | 1) => {
    const idx = adv.navOrder.indexOf(id)
    const nextIdx = idx + dir
    if (idx < 0 || nextIdx < 0 || nextIdx >= adv.navOrder.length) return
    const next = [...adv.navOrder]
    ;[next[idx], next[nextIdx]] = [next[nextIdx], next[idx]]
    safePatchAdvanced({ navOrder: next })
  }

  const toggleNavHidden = (id: NavPage) => {
    if (id === 'settings') return
    const next = adv.hiddenNavItems.includes(id)
      ? adv.hiddenNavItems.filter((x) => x !== id)
      : [...adv.hiddenNavItems, id]
    safePatchAdvanced({ hiddenNavItems: next })
  }

  const addLanBypassTarget = async () => {
    const clean = lanTargetDraft.trim()
    if (!clean) return
    const current = settings.directBypassLanTargets ?? []
    if (current.includes(clean)) {
      setLanTargetDraft('')
      return
    }
    try {
      await patchSettings({ directBypassLanTargets: [...current, clean] })
      setLanTargetDraft('')
    } catch {
      // keep user input intact on rejection
    }
  }

  const removeLanBypassTarget = (item: string) => {
    const current = settings.directBypassLanTargets ?? []
    safePatchSettings({ directBypassLanTargets: current.filter((x) => x !== item) })
  }

  return (
    <div className="space-y-4">
      {/* Top Category Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs<SettingsTab>
          value={tab}
          onChange={setTab}
          ariaLabel="设置分组"
          testId="settings-tabs"
          options={[
            { value: 'appearance', label: '外观与字体', icon: Palette },
            { value: 'customization', label: '界面与模块定制', icon: LayoutGrid },
            { value: 'proxy_core', label: '代理与内核', icon: Cpu },
            { value: 'network_dns', label: '网络与 DNS', icon: Shield }
          ]}
        />

        <button
          type="button"
          className="sx-btn text-xs"
          onClick={() => setResetConfirmOpen(true)}
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>恢复默认定制</span>
        </button>
      </div>

      {/* TAB 1: 外观与字体 (Balanced 2-Column) */}
      {tab === 'appearance' && (
        <div role="tabpanel" aria-label="外观与字体" className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {/* Left Column */}
          <div className="space-y-4">
            <div className="sx-card p-5 space-y-3" data-testid="settings-workspace-presets-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <SlidersHorizontal className="w-4 h-4 text-[var(--brand)]" />
                  <h2 className="text-sm font-semibold text-[var(--ink)]">工作区与外观预设</h2>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="workspace-preset-export-btn"
                    className="sx-btn text-xs min-h-[28px] px-2.5 py-1"
                    onClick={() => {
                      const themeAttr =
                        document.documentElement.getAttribute('data-theme') === 'dark'
                          ? 'dark'
                          : 'light'
                      const json = exportWorkspacePresetJson(adv, themeAttr)
                      void copyTextWithFallback(json).then((ok) =>
                        notify(
                          ok ? 'ok' : 'err',
                          ok ? '已复制不含密钥的外观预设 JSON' : '复制预设 JSON 失败'
                        )
                      )
                    }}
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>导出预设</span>
                  </button>
                  <button
                    type="button"
                    data-testid="workspace-preset-import-btn"
                    className="sx-btn text-xs min-h-[28px] px-2.5 py-1"
                    onClick={() => {
                      setPresetImportText('')
                      setPresetImportErr(null)
                      setPresetImportOpen(true)
                    }}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>导入预设</span>
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {WORKSPACE_PRESETS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`workspace-preset-${item.id}`}
                    className="text-left p-2.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] hover:border-[var(--brand)] transition-colors cursor-pointer"
                    onClick={() => {
                      void patchAdvanced(item.preset)
                        .then(() => notify('ok', `已应用预设「${item.name}」`))
                        .catch((e) => notify('err', String(e)))
                    }}
                  >
                    <div className="text-xs font-semibold text-[var(--ink)]">{item.name}</div>
                    <div className="text-[11px] text-[var(--ink-2)] mt-0.5 leading-snug">
                      {item.description}
                    </div>
                  </button>
                ))}
              </div>
              <Modal
                open={presetImportOpen}
                title="导入工作区外观预设 JSON"
                subtitle="仅允许外观与布局白名单字段（<= 64 KiB），自动拒绝路径、自定义 CSS 与密钥字段"
                onClose={() => setPresetImportOpen(false)}
                widthClass="max-w-lg"
                footer={
                  <>
                    <button
                      type="button"
                      className="sx-btn"
                      onClick={() => setPresetImportOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="workspace-preset-import-confirm"
                      className="sx-btn sx-btn-primary"
                      onClick={() => {
                        try {
                          const parsed = parseWorkspacePresetJson(presetImportText)
                          setPresetImportErr(null)
                          void patchAdvanced(parsed.preset)
                            .then(() => {
                              if (parsed.theme) {
                                try {
                                  localStorage.setItem('prismline-theme', parsed.theme)
                                } catch {
                                  // ignore storage quota errors
                                }
                                document.documentElement.setAttribute('data-theme', parsed.theme)
                                document.documentElement.setAttribute('data-mode', parsed.theme)
                                document.documentElement.classList.toggle(
                                  'dark',
                                  parsed.theme === 'dark'
                                )
                                window.dispatchEvent(
                                  new CustomEvent('prismline:set-theme', { detail: parsed.theme })
                                )
                              }
                              setPresetImportOpen(false)
                              notify('ok', '已导入工作区外观预设')
                            })
                            .catch((e) => setPresetImportErr(String(e)))
                        } catch (e) {
                          setPresetImportErr(e instanceof Error ? e.message : String(e))
                        }
                      }}
                    >
                      校验并应用
                    </button>
                  </>
                }
              >
                <div className="space-y-2.5">
                  {presetImportErr && (
                    <div
                      role="alert"
                      data-testid="workspace-preset-import-error"
                      className="text-xs text-[var(--red-ink)] bg-[var(--red-bg)] px-3 py-2 rounded-lg"
                    >
                      {presetImportErr}
                    </div>
                  )}
                  <textarea
                    aria-label="预设 JSON 内容"
                    data-testid="workspace-preset-import-textarea"
                    rows={8}
                    value={presetImportText}
                    onChange={(e) => {
                      setPresetImportText(e.target.value)
                      if (presetImportErr) setPresetImportErr(null)
                    }}
                    placeholder='{"schema":"prismline-workspace-preset","version":1,"preset":{"sidebarStyle":"soft"}}'
                    className="sx-input font-mono text-xs"
                  />
                </div>
              </Modal>
            </div>

            <div className="sx-card p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Type className="w-4 h-4 text-[var(--brand)]" />
                <h2 className="text-sm font-semibold text-[var(--ink)]">界面字体与排版</h2>
              </div>

              <div className="space-y-3 pb-3 border-b border-[var(--line)]">
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[var(--muted)]">界面与卡片控件缩放比例</span>
                    <span className="font-mono font-semibold text-[var(--ink)] num">
                      {uiScaleDraft}%
                    </span>
                  </div>
                  <RangeSlider
                    value={uiScaleDraft}
                    min={85}
                    max={135}
                    step={5}
                    ariaLabel="界面与卡片控件缩放比例"
                    testId="ui-scale-slider"
                    onChange={(next) => handleUiScaleChange(next, false)}
                  />
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {SCALE_PRESETS.map((pct) => {
                      const active = uiScaleDraft === pct
                      return (
                        <button
                          key={`ui-${pct}`}
                          type="button"
                          aria-pressed={active}
                          onClick={() => handleUiScaleChange(pct, true)}
                          className={`px-2 py-0.5 text-[11px] rounded-md border transition-colors cursor-pointer num ${
                            active
                              ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-semibold'
                              : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)]'
                          }`}
                        >
                          {pct}%
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[var(--muted)]">全局文字缩放比例</span>
                    <span className="font-mono font-semibold text-[var(--ink)] num">
                      {fontScaleDraft}%
                    </span>
                  </div>
                  <RangeSlider
                    value={fontScaleDraft}
                    min={85}
                    max={135}
                    step={5}
                    ariaLabel="全局文字缩放比例"
                    testId="font-scale-slider"
                    onChange={(next) => handleFontScaleChange(next, false)}
                  />
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {SCALE_PRESETS.map((pct) => {
                      const active = fontScaleDraft === pct
                      return (
                        <button
                          key={`font-${pct}`}
                          type="button"
                          aria-pressed={active}
                          onClick={() => handleFontScaleChange(pct, true)}
                          className={`px-2 py-0.5 text-[11px] rounded-md border transition-colors cursor-pointer num ${
                            active
                              ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-semibold'
                              : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)]'
                          }`}
                        >
                          {pct}%
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs text-[var(--muted)] mb-1.5">
                  当前字体（系统已装 / 内置开源 / 本地导入）
                </label>
                <CSelect
                  value={selectedUnifiedFont}
                  options={unifiedFontOptions}
                  searchable
                  ariaLabel="当前字体"
                  onChange={handleSelectUnifiedFont}
                  testId="unified-font-select"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--muted)]">基础字号</span>
                  <span className="font-mono font-semibold text-[var(--ink)] num">
                    {fontSizeDraft} px
                  </span>
                </div>
                <RangeSlider
                  value={fontSizeDraft}
                  min={12}
                  max={18}
                  step={1}
                  ariaLabel="基础字号"
                  testId="font-size-slider"
                  onChange={handleFontSizeChange}
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--muted)]">全局字重</span>
                  <span className="font-mono font-semibold text-[var(--ink)] num">
                    {fontWeightDraft}
                  </span>
                </div>
                <RangeSlider
                  value={fontWeightDraft}
                  min={300}
                  max={700}
                  step={50}
                  ariaLabel="全局字重"
                  testId="font-weight-slider"
                  onChange={(next) => handleFontWeightChange(next, false)}
                />
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {FONT_WEIGHT_PRESETS.map((p) => {
                    const active = fontWeightDraft === p.value
                    return (
                      <button
                        key={p.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleFontWeightChange(p.value, true)}
                        className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-semibold'
                            : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--ink)]'
                        }`}
                      >
                        {p.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="sx-card-subtle p-3.5 space-y-1">
                <div className="text-[11px] text-[var(--muted)]">实时效果预览</div>
                <div
                  className="text-[var(--ink)] leading-relaxed"
                  style={{
                    fontSize: `calc(${fontSizeDraft}px * var(--ui-scale, 1) * var(--font-scale, 1))`,
                    fontWeight: fontWeightDraft
                  }}
                >
                  Prismline 代理组 · 应用分流 · 链式代理 · 智能出口检测
                </div>
                <div
                  className="text-[var(--ink-2)] num leading-relaxed"
                  style={{
                    fontSize: `calc(${Math.max(12, fontSizeDraft - 1)}px * var(--ui-scale, 1) * var(--font-scale, 1))`,
                    fontWeight: fontWeightDraft
                  }}
                >
                  127.0.0.1:17890 · 延迟 42 ms · ↓ 24.8 MB/s · ↑ 3.2 MB/s
                </div>
              </div>
            </div>

            <div className="sx-card p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Palette className="w-4 h-4 text-[var(--brand)]" />
                <h2 className="text-sm font-semibold text-[var(--ink)]">主题强调色与品牌标识</h2>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {ACCENT_PRESETS.map((p) => {
                  const active = adv.accentColor.toUpperCase() === p.color.toUpperCase()
                  return (
                    <button
                      key={p.color}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setAccentHexDraft(p.color)
                        if (p.color.toUpperCase() !== adv.accentColor.toUpperCase()) {
                          void patchAdvanced({ accentColor: p.color }).catch(() => {
                            setAccentHexDraft(normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).accentColor)
                          })
                        }
                      }}
                      className={`inline-flex items-center gap-1.5 min-h-[var(--ctrl-h)] px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                        active
                          ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand-text)] font-medium'
                          : 'border-[var(--line)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)]'
                      }`}
                    >
                      <span
                        className="w-3 h-3 rounded-full border border-black/10"
                        style={{ backgroundColor: p.color }}
                      />
                      <span>{p.label}</span>
                      {active && <Check className="w-3 h-3" />}
                    </button>
                  )
                })}
                <input
                  type="text"
                  aria-label="自定义强调色 HEX"
                  value={accentHexDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'accentColor'
                  }}
                  onChange={(e) => {
                    const v = e.target.value
                    setAccentHexDraft(v)
                    if (/^#[0-9a-fA-F]{6}$/.test(v.trim()) && v.trim().toUpperCase() !== adv.accentColor.toUpperCase()) {
                      void patchAdvanced({ accentColor: v.trim() }).catch(() => {
                        setAccentHexDraft(normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).accentColor)
                      })
                    }
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    const clean = accentHexDraft.trim()
                    if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
                      if (clean.toUpperCase() !== adv.accentColor.toUpperCase()) {
                        void patchAdvanced({ accentColor: clean }).catch(() => {
                          setAccentHexDraft(normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).accentColor)
                        })
                      }
                    } else {
                      setAccentHexDraft(adv.accentColor)
                    }
                  }}
                  className="sx-input w-[96px] py-1 text-xs font-mono"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="settings-brand-name" className="block text-xs text-[var(--muted)] mb-1">
                    应用标题
                  </label>
                  <input
                    id="settings-brand-name"
                    type="text"
                    className="sx-input text-xs"
                    value={brandNameDraft}
                    onFocus={() => {
                      focusedFieldRef.current = 'brandName'
                    }}
                    onChange={(e) => {
                      const v = e.target.value
                      setBrandNameDraft(v)
                      scheduleBrandCommit(v, brandSubtitleDraft)
                    }}
                    onBlur={() => {
                      focusedFieldRef.current = null
                      flushBrandCommit()
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="settings-brand-subtitle" className="block text-xs text-[var(--muted)] mb-1">
                    顶栏副标题
                  </label>
                  <input
                    id="settings-brand-subtitle"
                    type="text"
                    className="sx-input text-xs"
                    value={brandSubtitleDraft}
                    onFocus={() => {
                      focusedFieldRef.current = 'brandSubtitle'
                    }}
                    onChange={(e) => {
                      const v = e.target.value
                      setBrandSubtitleDraft(v)
                      scheduleBrandCommit(brandNameDraft, v)
                    }}
                    onBlur={() => {
                      focusedFieldRef.current = null
                      flushBrandCommit()
                    }}
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Right Column */}
          <div className="space-y-4">
            <div className="sx-card p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                    <Upload className="w-4 h-4 text-[var(--brand)]" />
                    <span>本地字体导入与管理</span>
                  </h2>
                  <p className="text-xs text-[var(--muted)] mt-0.5">
                    支持导入本地苹方（PingFang SC）或其他 .ttf / .otf / .woff2 单字重文件
                  </p>
                </div>
                <button
                  type="button"
                  className="sx-btn sx-btn-primary text-xs"
                  onClick={() => void handleImportFont()}
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>导入字体文件</span>
                </button>
              </div>

              {(fontInventory?.customFonts ?? []).length === 0 ? (
                <div className="sx-card-subtle p-6 text-center space-y-2 border-dashed">
                  <div className="text-xs font-medium text-[var(--ink-2)]">暂未导入自定义字体</div>
                  <div className="text-[11px] text-[var(--muted)]">
                    点击右上角「导入字体文件」，选择本地 PingFangSC-Regular.ttf / .otf 即可立即启用
                  </div>
                </div>
              ) : (
                <div className="space-y-2 max-h-[260px] overflow-y-auto pr-0.5">
                  {fontInventory!.customFonts.map((f) => {
                    const isActive =
                      settings.font.preference === 'customImported' &&
                      settings.font.customFontId === f.id
                    return (
                      <div
                        key={f.id}
                        className={`sx-card-subtle p-3 flex items-center justify-between gap-3 ${
                          isActive ? 'border-[var(--brand)] bg-[var(--brand-soft)]/50' : ''
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-[var(--ink)] truncate">
                            {f.displayName}
                          </div>
                          <div className="text-[11px] text-[var(--muted)] mt-0.5 num">
                            {f.format.toUpperCase()} · 字重 {f.weight ?? 400} ·{' '}
                            {Math.max(1, Math.round(f.sizeBytes / 1024))} KB
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              safePatchSettings({
                                font: {
                                  ...(useAppStore.getState().settings?.font ?? settings.font),
                                  preference: 'customImported',
                                  customFontId: f.id
                                }
                              })
                            }
                            className={`sx-btn text-[11px] min-h-[26px] px-2.5 py-0.5 ${
                              isActive ? 'sx-btn-primary' : ''
                            }`}
                          >
                            {isActive ? '使用中' : '设为当前'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteCustomFont(f.id, f.displayName)}
                            className="p-1.5 rounded-lg border border-[var(--line)] hover:border-[var(--red)] text-[var(--muted)] hover:text-[var(--red-ink)] transition-colors cursor-pointer"
                            aria-label={`删除字体 ${f.displayName}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="sx-card p-5 space-y-4">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-[var(--brand)]" />
                <h2 className="text-sm font-semibold text-[var(--ink)]">侧边栏样式与宽度</h2>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">高亮胶囊样式</span>
                <SegmentedTabs<'solid' | 'soft'>
                  size="xs"
                  role="group"
                  ariaLabel="侧边栏高亮胶囊样式"
                  value={adv.sidebarStyle}
                  onChange={(v) => safePatchAdvanced({ sidebarStyle: v })}
                  options={[
                    { value: 'solid', label: '实色胶囊' },
                    { value: 'soft', label: '柔和半透' }
                  ]}
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--muted)]">展开宽度</span>
                  <span className="font-mono font-semibold text-[var(--ink)] num">
                    {sidebarWidthDraft} px
                  </span>
                </div>
                <RangeSlider
                  value={sidebarWidthDraft}
                  min={180}
                  max={320}
                  step={4}
                  ariaLabel="侧边栏宽度"
                  onChange={handleSidebarWidthChange}
                />
              </div>

              <div className="flex items-center justify-between gap-3 pt-1 border-t border-[var(--line)]">
                <div>
                  <div className="text-xs font-medium text-[var(--ink)]">显示底部状态卡片</div>
                  <div className="text-[11px] text-[var(--muted)]">展示系统代理、DNS 模式及快捷编辑按钮</div>
                </div>
                <ToggleSwitch
                  checked={adv.showSidebarStatusCard}
                  ariaLabel="显示侧边栏底部状态卡"
                  onChange={(next) => safePatchAdvanced({ showSidebarStatusCard: next })}
                />
              </div>
            </div>

            <div className="sx-card p-5 space-y-3" data-testid="settings-wallpaper-card">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-semibold text-[var(--ink)]">背景壁纸与毛玻璃</div>
                <SegmentedTabs<'none' | 'preset' | 'custom'>
                  size="xs"
                  role="group"
                  ariaLabel="壁纸模式"
                  value={adv.wallpaperMode}
                  onChange={(mode) => safePatchAdvanced({ wallpaperMode: mode })}
                  options={[
                    { value: 'none', label: '关闭' },
                    { value: 'preset', label: '精选预设' },
                    { value: 'custom', label: '自定义' }
                  ]}
                />
              </div>

              {adv.wallpaperMode === 'preset' && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {WALLPAPER_PRESETS.map((wp) => (
                    <button
                      key={wp.id}
                      type="button"
                      aria-pressed={adv.wallpaperPreset === wp.id}
                      onClick={() => safePatchAdvanced({ wallpaperPreset: wp.id })}
                      className={`rounded-xl p-1.5 border cursor-pointer transition-all ${
                        adv.wallpaperPreset === wp.id
                          ? 'border-[var(--brand)] ring-2 ring-[var(--brand)]/25'
                          : 'border-[var(--line)] hover:border-[var(--brand)]/50'
                      }`}
                    >
                      <div
                        className="h-9 rounded-lg w-full"
                        style={{
                          backgroundImage: wp.bg,
                          backgroundSize: wp.id === 'grid' ? '12px 12px' : 'cover'
                        }}
                      />
                      <div className="text-[11px] text-[var(--ink-2)] mt-1">{wp.label}</div>
                    </button>
                  ))}
                </div>
              )}

              {adv.wallpaperMode === 'custom' && (
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="sx-btn text-xs" onClick={() => void handleImportWallpaper()}>
                    <Upload className="w-3.5 h-3.5" />
                    <span>选择本地图片</span>
                  </button>
                  {adv.wallpaperDataPath && (
                    <button
                      type="button"
                      className="sx-btn text-xs text-[var(--red-ink)]"
                      onClick={() => void handleClearWallpaper()}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>清除壁纸</span>
                    </button>
                  )}
                  <span className="text-[11px] text-[var(--muted)]">
                    支持 PNG/JPEG/WebP/GIF/BMP（≤16MB）
                  </span>
                </div>
              )}

              {adv.wallpaperMode !== 'none' && (
                <div className="space-y-3 pt-1">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs text-[var(--ink-2)]">
                      <span>壁纸不透明度</span>
                      <span className="font-mono num">{wallpaperOpacityDraft}%</span>
                    </div>
                    <RangeSlider
                      value={wallpaperOpacityDraft}
                      min={0}
                      max={100}
                      step={1}
                      ariaLabel="壁纸不透明度"
                      onChange={(v) => {
                        setWallpaperOpacityDraft(v)
                        if (wpOpacityTimerRef.current) clearTimeout(wpOpacityTimerRef.current)
                        wpOpacityTimerRef.current = setTimeout(() => {
                          wpOpacityTimerRef.current = null
                          safePatchAdvanced({ wallpaperOpacityPct: v })
                        }, 240)
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs text-[var(--ink-2)]">
                      <span>背景模糊度</span>
                      <span className="font-mono num">{wallpaperBlurDraft}px</span>
                    </div>
                    <RangeSlider
                      value={wallpaperBlurDraft}
                      min={0}
                      max={100}
                      step={1}
                      ariaLabel="壁纸模糊度"
                      onChange={(v) => {
                        setWallpaperBlurDraft(v)
                        if (wpBlurTimerRef.current) clearTimeout(wpBlurTimerRef.current)
                        wpBlurTimerRef.current = setTimeout(() => {
                          wpBlurTimerRef.current = null
                          safePatchAdvanced({ wallpaperBlurPx: v })
                        }, 240)
                      }}
                    />
                  </div>
                </div>
              )}

              <div className="pt-3 border-t border-[var(--line)] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--ink)]">模块卡片穿透与毛玻璃</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[
                      { label: '实色默认', cardOpacityPct: 100, cardBlurPx: 0, shellOpacityPct: 92 },
                      { label: '清透穿透', cardOpacityPct: 58, cardBlurPx: 14, shellOpacityPct: 68 },
                      { label: '磨砂毛玻璃', cardOpacityPct: 76, cardBlurPx: 22, shellOpacityPct: 80 },
                      { label: '深度亚克力', cardOpacityPct: 36, cardBlurPx: 32, shellOpacityPct: 48 }
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => {
                          if (cardOpacityTimerRef.current) clearTimeout(cardOpacityTimerRef.current)
                          if (cardBlurTimerRef.current) clearTimeout(cardBlurTimerRef.current)
                          if (shellOpacityTimerRef.current) clearTimeout(shellOpacityTimerRef.current)
                          cardOpacityTimerRef.current = null
                          cardBlurTimerRef.current = null
                          shellOpacityTimerRef.current = null
                          setCardOpacityDraft(preset.cardOpacityPct)
                          setCardBlurDraft(preset.cardBlurPx)
                          setShellOpacityDraft(preset.shellOpacityPct)
                          safePatchAdvanced({
                            cardOpacityPct: preset.cardOpacityPct,
                            cardBlurPx: preset.cardBlurPx,
                            shellOpacityPct: preset.shellOpacityPct
                          })
                        }}
                        className={`px-2 py-0.5 rounded-md text-[11px] border cursor-pointer transition-colors ${
                          cardOpacityDraft === preset.cardOpacityPct &&
                          cardBlurDraft === preset.cardBlurPx &&
                          shellOpacityDraft === preset.shellOpacityPct
                            ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-medium'
                            : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--brand-line)]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs text-[var(--ink-2)]">
                    <span>卡片不透明度（穿透度）</span>
                    <span className="font-mono num">{cardOpacityDraft}%</span>
                  </div>
                  <RangeSlider
                    value={cardOpacityDraft}
                    min={0}
                    max={100}
                    step={1}
                    ariaLabel="卡片不透明度"
                    onChange={(v) => {
                      setCardOpacityDraft(v)
                      if (typeof document !== 'undefined') {
                        const a = (Math.max(0, Math.min(100, v)) / 100).toFixed(3)
                        document.documentElement.style.setProperty('--card-opacity', a)
                        document.documentElement.style.setProperty('--card-subtle-opacity', a)
                      }
                      if (cardOpacityTimerRef.current) clearTimeout(cardOpacityTimerRef.current)
                      cardOpacityTimerRef.current = setTimeout(() => {
                        cardOpacityTimerRef.current = null
                        safePatchAdvanced({ cardOpacityPct: v })
                      }, 200)
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs text-[var(--ink-2)]">
                    <span>卡片毛玻璃模糊度</span>
                    <span className="font-mono num">{cardBlurDraft}px</span>
                  </div>
                  <RangeSlider
                    value={cardBlurDraft}
                    min={0}
                    max={100}
                    step={1}
                    ariaLabel="卡片毛玻璃模糊度"
                    onChange={(v) => {
                      setCardBlurDraft(v)
                      if (typeof document !== 'undefined') {
                        const b = v > 0 ? `blur(${v}px)` : 'none'
                        document.documentElement.style.setProperty('--card-blur', b)
                        document.documentElement.style.setProperty('--shell-blur', b)
                        document.documentElement.style.setProperty(
                          '--popover-blur',
                          v > 0 ? `blur(${Math.min(24, Math.max(8, v))}px)` : 'none'
                        )
                      }
                      if (cardBlurTimerRef.current) clearTimeout(cardBlurTimerRef.current)
                      cardBlurTimerRef.current = setTimeout(() => {
                        cardBlurTimerRef.current = null
                        safePatchAdvanced({ cardBlurPx: v })
                      }, 200)
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs text-[var(--ink-2)]">
                    <span>侧栏与顶栏不透明度</span>
                    <span className="font-mono num">{shellOpacityDraft}%</span>
                  </div>
                  <RangeSlider
                    value={shellOpacityDraft}
                    min={0}
                    max={100}
                    step={1}
                    ariaLabel="侧栏与顶栏不透明度"
                    onChange={(v) => {
                      setShellOpacityDraft(v)
                      if (typeof document !== 'undefined') {
                        const a = (Math.max(0, Math.min(100, v)) / 100).toFixed(3)
                        document.documentElement.style.setProperty('--shell-opacity', a)
                      }
                      if (shellOpacityTimerRef.current) clearTimeout(shellOpacityTimerRef.current)
                      shellOpacityTimerRef.current = setTimeout(() => {
                        shellOpacityTimerRef.current = null
                        safePatchAdvanced({ shellOpacityPct: v })
                      }, 200)
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: 界面与模块定制 (Balanced 2-Column) */}
      {tab === 'customization' && (
        <div role="tabpanel" aria-label="界面与模块定制" className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {/* Left Column */}
          <div className="space-y-4">
            <div className="sx-card p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                  <LayoutGrid className="w-4 h-4 text-[var(--brand)]" />
                  <span>侧边栏导航排序与显隐</span>
                </h2>
                <span className="text-[11px] text-[var(--muted)]">侧栏也支持长按直接拖拽</span>
              </div>

              <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-0.5">
                {adv.navOrder.map((id, idx) => {
                  const item = NAV_ITEMS.find((n) => n.id === id)
                  if (!item) return null
                  const Icon = item.icon
                  const hidden = id !== 'settings' && adv.hiddenNavItems.includes(id)
                  return (
                    <div
                      key={id}
                      className={`sx-card-subtle px-3 py-2 flex items-center justify-between gap-2 ${
                        hidden ? 'opacity-55' : ''
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Icon className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                        <span className="text-xs font-medium text-[var(--ink)] truncate">
                          {item.label}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveNavOrder(id, -1)}
                          className="p-1 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-25 cursor-pointer"
                          aria-label={`上移 ${item.label}`}
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === adv.navOrder.length - 1}
                          onClick={() => moveNavOrder(id, 1)}
                          className="p-1 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-25 cursor-pointer"
                          aria-label={`下移 ${item.label}`}
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={id === 'settings'}
                          onClick={() => toggleNavHidden(id)}
                          className="p-1 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-30 cursor-pointer"
                          aria-label={`${hidden ? '显示' : '隐藏'} ${item.label}`}
                        >
                          {hidden ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="sx-card p-5 space-y-4">
              <h2 className="text-sm font-semibold text-[var(--ink)]">页面模块显示开关</h2>

              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--ink-2)]">概览页卡片</div>
                <div className="flex flex-wrap gap-1.5">
                  {DASHBOARD_WIDGET_LABELS.map((w) => {
                    const active = adv.dashboardWidgets.includes(w.id)
                    return (
                      <button
                        key={w.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          safePatchAdvanced({
                            dashboardWidgets: toggleStringItem(adv.dashboardWidgets, w.id)
                          })
                        }
                        className={`px-2.5 py-1 rounded-lg border text-[11px] transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-medium'
                            : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--muted)]'
                        }`}
                      >
                        {w.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--ink-2)]">流量统计模块</div>
                <div className="flex flex-wrap gap-1.5">
                  {TRAFFIC_WIDGET_LABELS.map((tw) => {
                    const active = adv.trafficWidgets.includes(tw.id)
                    return (
                      <button
                        key={tw.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          safePatchAdvanced({
                            trafficWidgets: toggleStringItem(adv.trafficWidgets, tw.id)
                          })
                        }
                        className={`px-2.5 py-1 rounded-lg border text-[11px] transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-medium'
                            : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--muted)]'
                        }`}
                      >
                        {tw.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--ink-2)]">订阅卡片默认字段</div>
                <div className="flex flex-wrap gap-1.5">
                  {PROFILE_FIELD_LABELS.map((pf) => {
                    const active = adv.profileCardFields.includes(pf.id)
                    return (
                      <button
                        key={pf.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          safePatchAdvanced({
                            profileCardFields: toggleStringItem(adv.profileCardFields, pf.id)
                          })
                        }
                        className={`px-2.5 py-1 rounded-lg border text-[11px] transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-medium'
                            : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--muted)]'
                        }`}
                      >
                        {pf.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--ink-2)]">网络工具箱模块</div>
                <div className="flex flex-wrap gap-1.5">
                  {TOOLBOX_WIDGET_LABELS.map((tw) => {
                    const active = adv.toolboxWidgets.includes(tw.id)
                    return (
                      <button
                        key={tw.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          safePatchAdvanced({
                            toolboxWidgets: toggleStringItem(adv.toolboxWidgets, tw.id)
                          })
                        }
                        className={`px-2.5 py-1 rounded-lg border text-[11px] transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-medium'
                            : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--muted)]'
                        }`}
                      >
                        {tw.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Right Column */}
          <div className="space-y-4">
            <div className="sx-card p-5 space-y-4">
              <h2 className="text-sm font-semibold text-[var(--ink)]">代理卡片排版与测速参数</h2>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">卡片密度</span>
                <SegmentedTabs<'compact' | 'standard' | 'comfortable'>
                  size="xs"
                  role="group"
                  ariaLabel="代理卡片密度"
                  value={adv.proxyCardDensity}
                  onChange={(v) => safePatchAdvanced({ proxyCardDensity: v })}
                  options={[
                    { value: 'compact', label: '紧凑' },
                    { value: 'standard', label: '标准' },
                    { value: 'comfortable', label: '舒展' }
                  ]}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">默认节点排序</span>
                <SegmentedTabs<'default' | 'delay' | 'name'>
                  size="xs"
                  role="group"
                  ariaLabel="默认节点排序"
                  value={adv.proxySortMode}
                  onChange={(v) => safePatchAdvanced({ proxySortMode: v })}
                  options={[
                    { value: 'default', label: '订阅顺序' },
                    { value: 'delay', label: '延迟优先' },
                    { value: 'name', label: '名称排序' }
                  ]}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[var(--muted)] mb-1">固定列数（0=自适应）</label>
                  <CSelect
                    ariaLabel="固定列数"
                    value={String(adv.proxyColumns)}
                    options={[
                      { value: '0', label: '自适应列宽' },
                      { value: '1', label: '1 列' },
                      { value: '2', label: '2 列' },
                      { value: '3', label: '3 列' },
                      { value: '4', label: '4 列' },
                      { value: '5', label: '5 列' }
                    ]}
                    onChange={(v) => safePatchAdvanced({ proxyColumns: Number(v) })}
                  />
                </div>
                <div>
                  <label className="block text-xs text-[var(--muted)] mb-1">遥测刷新间隔</label>
                  <CSelect
                    ariaLabel="遥测刷新间隔"
                    value={String(adv.telemetryIntervalMs)}
                    options={[
                      { value: '1000', label: '1 秒（流畅）' },
                      { value: '2000', label: '2 秒（均衡）' },
                      { value: '3000', label: '3 秒' },
                      { value: '5000', label: '5 秒（省电）' }
                    ]}
                    onChange={(v) => safePatchAdvanced({ telemetryIntervalMs: Number(v) })}
                  />
                </div>
                <div>
                  <label className="block text-xs text-[var(--muted)] mb-1">测速超时 (ms)</label>
                  <CSelect
                    ariaLabel="测速超时"
                    value={String(adv.delayTestTimeoutMs)}
                    options={[
                      { value: '3000', label: '3000 ms' },
                      { value: '5000', label: '5000 ms' },
                      { value: '8000', label: '8000 ms' }
                    ]}
                    onChange={(v) => safePatchAdvanced({ delayTestTimeoutMs: Number(v) })}
                  />
                </div>
                <div>
                  <label className="block text-xs text-[var(--muted)] mb-1">测速并发数</label>
                  <CSelect
                    ariaLabel="测速并发数"
                    value={String(adv.delayTestConcurrency)}
                    options={[
                      { value: '4', label: '4 并发' },
                      { value: '8', label: '8 并发' },
                      { value: '12', label: '12 并发' },
                      { value: '16', label: '16 并发' }
                    ]}
                    onChange={(v) => safePatchAdvanced({ delayTestConcurrency: Number(v) })}
                  />
                </div>
              </div>
            </div>

            <div className="sx-card p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                  <Code2 className="w-4 h-4 text-[var(--brand)]" />
                  <span>自定义 CSS 样式注入</span>
                </h2>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="sx-btn text-xs min-h-[28px] px-2.5 py-1"
                    onClick={() => {
                      if (!adv.customCss && !customCssDraft) return
                      const prevDraft = customCssDraft
                      setCustomCssDraft('')
                      void patchAdvanced({ customCss: '' })
                        .then(() => notify('ok', '已清空自定义 CSS'))
                        .catch(() => setCustomCssDraft(prevDraft))
                    }}
                  >
                    清空
                  </button>
                  <button
                    type="button"
                    className="sx-btn sx-btn-primary text-xs min-h-[28px] px-2.5 py-1"
                    onClick={() => {
                      if (customCssDraft === adv.customCss) {
                        notify('info', 'CSS 内容未变更')
                        return
                      }
                      void patchAdvanced({ customCss: customCssDraft })
                        .then(() => notify('ok', '已应用自定义 CSS'))
                        .catch(() => undefined)
                    }}
                  >
                    立即应用
                  </button>
                </div>
              </div>
              <CodeEditor
                testId="settings-custom-css-editor"
                ariaLabel="自定义 CSS"
                language="css"
                value={customCssDraft}
                minRows={8}
                maxHeightClass="max-h-[320px]"
                onFocus={() => {
                  focusedFieldRef.current = 'customCss'
                }}
                onChange={(next) => setCustomCssDraft(next)}
                onBlur={() => {
                  focusedFieldRef.current = null
                }}
                placeholder="/* 例如：.sx-card { border-radius: 16px; } */"
              />
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: 代理与内核 (Balanced 2-Column) */}
      {tab === 'proxy_core' && (
        <div role="tabpanel" aria-label="代理与内核" className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {/* Left Column */}
          <div className="space-y-4">
          <div className="sx-card p-5 space-y-4">
            <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
              <Cpu className="w-4 h-4 text-[var(--brand)]" />
              <span>端口与控制器安全</span>
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="settings-mixed-port" className="block text-xs text-[var(--muted)] mb-1">
                  Mixed 代理端口 (HTTP+SOCKS)
                </label>
                <input
                  id="settings-mixed-port"
                  type="text"
                  inputMode="numeric"
                  className={`sx-input text-xs font-mono ${portValidation.mixedError ? 'border-[var(--red)]' : ''}`}
                  value={mixedPortDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'mixedPort'
                  }}
                  onChange={(e) => {
                    const v = e.target.value
                    setMixedPortDraft(v)
                    schedulePortCommit(v, controllerPortDraft)
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    flushPortCommit()
                  }}
                />
                {portValidation.mixedError && (
                  <p role="alert" className="text-[11px] text-[var(--red-ink)] mt-1">{portValidation.mixedError}</p>
                )}
              </div>

              <div>
                <label htmlFor="settings-controller-port" className="block text-xs text-[var(--muted)] mb-1">
                  外部控制器端口
                </label>
                <input
                  id="settings-controller-port"
                  type="text"
                  inputMode="numeric"
                  className={`sx-input text-xs font-mono ${portValidation.controllerError ? 'border-[var(--red)]' : ''}`}
                  value={controllerPortDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'controllerPort'
                  }}
                  onChange={(e) => {
                    const v = e.target.value
                    setControllerPortDraft(v)
                    schedulePortCommit(mixedPortDraft, v)
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    flushPortCommit()
                  }}
                />
                {portValidation.controllerError && (
                  <p role="alert" className="text-[11px] text-[var(--red-ink)] mt-1">{portValidation.controllerError}</p>
                )}
              </div>
            </div>

            <div>
              <label htmlFor="settings-controller-secret" className="block text-xs text-[var(--muted)] mb-1">
                控制器密钥 (Secret，留空仅本机无密钥)
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="settings-controller-secret"
                  type={showSecret ? 'text' : 'password'}
                  className={`sx-input text-xs font-mono flex-1 ${secretError ? 'border-[var(--red)]' : ''}`}
                  value={controllerSecretDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'controllerSecret'
                  }}
                  onChange={(e) => {
                    const v = e.target.value
                    setControllerSecretDraft(v)
                    scheduleSecretCommit(v)
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    flushSecretCommit()
                  }}
                  placeholder="可选 ASCII 密钥"
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  className="sx-btn px-2"
                  aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                >
                  {showSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              {secretError && <p role="alert" className="text-[11px] text-[var(--red-ink)] mt-1">{secretError}</p>}
            </div>

            <div className="space-y-2">
              <label htmlFor="settings-delay-url" className="block text-xs text-[var(--muted)]">
                节点测速 URL（支持快速预设）
              </label>
              <CSelect
                ariaLabel="测速地址预设"
                value={
                  DELAY_URL_PRESETS.some(
                    (o) => o.value !== '__custom__' && o.value === delayTestUrlDraft.trim()
                  )
                    ? delayTestUrlDraft.trim()
                    : '__custom__'
                }
                options={DELAY_URL_PRESETS}
                onChange={(val) => {
                  if (val === '__custom__') {
                    requestAnimationFrame(() => {
                      document.getElementById('settings-delay-url')?.focus()
                    })
                    return
                  }
                  setDelayTestUrlDraft(val)
                  void patchSettings({ delayTestUrl: val }).catch(() => undefined)
                }}
              />
              <input
                id="settings-delay-url"
                type="text"
                className={`sx-input text-xs font-mono ${delayUrlError ? 'border-[var(--red)]' : ''}`}
                value={delayTestUrlDraft}
                onFocus={() => {
                  focusedFieldRef.current = 'delayTestUrl'
                }}
                onChange={(e) => {
                  setDelayTestUrlDraft(e.target.value)
                }}
                onBlur={() => {
                  focusedFieldRef.current = null
                  const clean = delayTestUrlDraft.trim()
                  if (validateDelayUrl(clean)) {
                    return
                  }
                  if (clean !== settings.delayTestUrl) {
                    void patchSettings({ delayTestUrl: clean }).catch(() => {
                      setDelayTestUrlDraft(useAppStore.getState().settings?.delayTestUrl ?? settings.delayTestUrl)
                    })
                  }
                }}
              />
              {delayUrlError && <p role="alert" className="text-[11px] text-[var(--red-ink)] mt-1">{delayUrlError}</p>}
            </div>

            <div className="space-y-2.5 pt-2 border-t border-[var(--line)]">
              {(
                [
                  ['allowLan', '允许局域网设备连接 (allow-lan)'],
                  ['unifiedDelay', '统一延迟计算 (unified-delay)'],
                  ['tcpConcurrent', 'TCP 并发握手 (tcp-concurrent)'],
                  ['autoCloseConnectionsOnSwitch', '切换节点时自动断开旧连接']
                ] as const
              ).map(([key, label]) => (
                <div key={key} className="flex items-center justify-between gap-3">
                  <span className="text-xs text-[var(--ink-2)]">{label}</span>
                  <ToggleSwitch
                    checked={Boolean(adv[key])}
                    ariaLabel={label}
                    onChange={(next) => safePatchAdvanced({ [key]: next })}
                  />
                </div>
              ))}
            </div>
          </div>

            <div className="sx-card p-5 space-y-3" data-testid="settings-lifecycle-card">
              <h2 className="text-sm font-semibold text-[var(--ink)]">桌面启动与托盘行为</h2>
              {(
                [
                  ['launchAtLogin', '开机自动启动 Prismline（HKCU Run）'],
                  ['startMinimized', '启动时最小化到系统托盘'],
                  ['closeToTray', '关闭主窗口时隐藏到托盘而非退出']
                ] as const
              ).map(([key, label]) => (
                <div key={key} className="flex items-center justify-between gap-3">
                  <span className="text-xs text-[var(--ink-2)]">{label}</span>
                  <ToggleSwitch
                    checked={key === 'closeToTray' ? (settings.closeToTray ?? true) : Boolean(settings[key])}
                    ariaLabel={label}
                    onChange={(next) => safePatchSettings({ [key]: next })}
                  />
                </div>
              ))}
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">悬浮流量状态窗（置顶迷你 HUD）</span>
                <ToggleSwitch
                  checked={Boolean(settings.floatingWidgetEnabled)}
                  ariaLabel="悬浮流量状态窗"
                  onChange={(next) => {
                    safePatchSettings({ floatingWidgetEnabled: next })
                  }}
                />
              </div>
              <div className="text-[11px] text-[var(--muted)] border-t border-[var(--line)] pt-2">
                托管内核会随 Prismline 自动启动。系统代理与 TUN 仍由各自独立开关控制。
              </div>
            </div>

            <div className="sx-card p-5 space-y-3.5" data-testid="settings-pac-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                  <Network className="w-4 h-4 text-[var(--brand)]" />
                  <span>系统代理与 PAC 自动脚本</span>
                </h2>
                <span
                  className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
                    effectiveSysProxyMode === 'off'
                      ? 'bg-[var(--surface-2)] text-[var(--muted)]'
                      : coreStatus?.running
                        ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                        : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                  }`}
                >
                  {effectiveSysProxyMode === 'off'
                    ? '未启用'
                    : !coreStatus?.running
                      ? effectiveSysProxyMode === 'pac'
                        ? '待内核启动 (PAC)'
                        : '待内核启动'
                      : effectiveSysProxyMode === 'pac'
                        ? 'PAC 服务已接管'
                        : '手动全局代理'}
                </span>
              </div>

              <div>
                <span className="block text-xs text-[var(--muted)] mb-1.5">系统代理模式</span>
                <SegmentedTabs<SystemProxyMode>
                  fullWidth
                  size="xs"
                  role="group"
                  ariaLabel="系统代理模式"
                  testId="settings-sysproxy-mode"
                  value={effectiveSysProxyMode}
                  onChange={(mode) => {
                    safePatchSettings({
                      systemProxyMode: mode,
                      systemProxyEnabled: mode !== 'off'
                    })
                  }}
                  options={[
                    { value: 'off', label: '关闭' },
                    { value: 'manual', label: '手动代理' },
                    { value: 'pac', label: 'PAC 自动脚本' }
                  ]}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-[130px_1fr] gap-2.5 items-start">
                <div>
                  <label htmlFor="settings-pac-port" className="block text-xs text-[var(--muted)] mb-1">
                    PAC 端口
                  </label>
                  <input
                    id="settings-pac-port"
                    data-testid="settings-pac-port"
                    type="text"
                    inputMode="numeric"
                    aria-invalid={Boolean(pacPortValidation.error)}
                    aria-describedby={pacPortValidation.error ? 'settings-pac-port-err' : undefined}
                    className={`sx-input text-xs font-mono ${pacPortValidation.error ? 'border-[var(--red)]' : ''}`}
                    value={pacPortDraft}
                    onFocus={() => {
                      focusedFieldRef.current = 'pacPort'
                    }}
                    onChange={(e) => {
                      const v = e.target.value
                      setPacPortDraft(v)
                      if (pacPortTimerRef.current) clearTimeout(pacPortTimerRef.current)
                      pacPortTimerRef.current = setTimeout(() => {
                        pacPortTimerRef.current = null
                        void commitPacPortIfValid(v)
                      }, DRAFT_DEBOUNCE_MS)
                    }}
                    onBlur={() => {
                      focusedFieldRef.current = null
                      if (pacPortTimerRef.current) {
                        clearTimeout(pacPortTimerRef.current)
                        pacPortTimerRef.current = null
                      }
                      void commitPacPortIfValid(pacPortDraft)
                    }}
                  />
                  {pacPortValidation.error && (
                    <p
                      id="settings-pac-port-err"
                      role="alert"
                      className="text-[11px] text-[var(--red-ink)] mt-1"
                    >
                      {pacPortValidation.error}
                    </p>
                  )}
                </div>
                <div className="min-w-0">
                  <label htmlFor="settings-pac-url" className="block text-xs text-[var(--muted)] mb-1">
                    本地 PAC 脚本地址
                  </label>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <input
                      id="settings-pac-url"
                      type="text"
                      readOnly
                      className="sx-input text-xs font-mono flex-1 min-w-0 text-[var(--ink-2)]"
                      value={pacUrl}
                    />
                    <button
                      type="button"
                      data-testid="settings-copy-pac-url"
                      className="sx-btn text-xs shrink-0 px-2.5"
                      onClick={() => void handleCopyPacUrl()}
                    >
                      <Copy className="w-3.5 h-3.5" />
                      复制
                    </button>
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--muted)]">自定义直连绕过规则（域名 / 通配 / IPv4 CIDR）</span>
                  <span className="text-[11px] text-[var(--muted)] font-mono">
                    {pacCustomBypass.length} / 64
                  </span>
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <input
                    type="text"
                    data-testid="settings-pac-bypass-input"
                    aria-label="新增 PAC 直连绕过规则"
                    className="sx-input text-xs font-mono flex-1 min-w-0"
                    placeholder="如 *.corp.example 或 198.51.100.0/24"
                    value={pacBypassInput}
                    onChange={(e) => setPacBypassInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleAddPacBypass()
                      }
                    }}
                  />
                  <button
                    type="button"
                    data-testid="settings-pac-bypass-add"
                    className="sx-btn text-xs shrink-0"
                    onClick={handleAddPacBypass}
                  >
                    <Plus className="w-3.5 h-3.5" />
                    添加
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5" data-testid="settings-pac-bypass-list">
                  {pacCustomBypass.length === 0 ? (
                    <span className="text-[11px] text-[var(--muted)]">暂无自定义直连规则（仍自动绕过内网与保留地址）</span>
                  ) : (
                    pacCustomBypass.map((item) => (
                      <span
                        key={item}
                        className="inline-flex items-center gap-1 max-w-full min-w-0 rounded-full bg-[var(--surface-2)] border border-[var(--line)] px-2.5 py-0.5 text-[11px] font-mono text-[var(--ink-2)]"
                      >
                        <span className="break-all min-w-0">{item}</span>
                        <button
                          type="button"
                          aria-label={`移除直连规则 ${item}`}
                          className="shrink-0 cursor-pointer text-[var(--muted)] hover:text-[var(--red-ink)] transition-colors"
                          onClick={() => handleRemovePacBypass(item)}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))
                  )}
                </div>
              </div>

              <div className="pt-2 border-t border-[var(--line)] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid="settings-pac-preview-toggle"
                    aria-expanded={pacPreviewOpen}
                    className="sx-btn text-xs"
                    onClick={() => setPacPreviewOpen((v) => !v)}
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>{pacPreviewOpen ? '收起 PAC 脚本预览' : '预览 PAC 脚本'}</span>
                  </button>
                  {pacPreviewOpen && (
                    <button
                      type="button"
                      disabled={pacPreviewLoading}
                      className="sx-btn text-xs"
                      onClick={() => void loadPacPreview()}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${pacPreviewLoading ? 'animate-spin' : ''}`} />
                      刷新
                    </button>
                  )}
                </div>
                {pacPreviewOpen && (
                  <div className="sx-card-subtle p-3 space-y-2" data-testid="settings-pac-preview-panel">
                    {pacPreviewErr && (
                      <div role="alert" className="text-[11px] text-[var(--red-ink)]">{pacPreviewErr}</div>
                    )}
                    {pacPreview && (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <span className="font-mono text-[var(--muted)] truncate">{pacPreview.pacUrl}</span>
                          <span
                            className={`px-2 py-0.5 rounded-full font-medium ${
                              pacPreview.running
                                ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                                : 'bg-[var(--surface-2)] text-[var(--muted)]'
                            }`}
                          >
                            {pacPreview.running ? '监听中' : '未监听'}
                          </span>
                        </div>
                        <pre
                          data-testid="settings-pac-preview-code"
                          className="text-[11px] font-mono leading-relaxed text-[var(--ink-2)] bg-[var(--surface)] border border-[var(--line)] rounded-lg p-2.5 overflow-x-auto max-h-[220px]"
                        >
                          {pacPreview.script}
                        </pre>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="sx-card p-5 space-y-3" data-testid="settings-hotkeys-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                  <Keyboard className="w-4 h-4 text-[var(--brand)]" />
                  <span>全局快捷键</span>
                </h2>
                <span className="text-[11px] text-[var(--muted)]">默认未绑定 · 支持 Ctrl/Alt/Shift/Win</span>
              </div>
              {hotkeyErr && (
                <p role="alert" className="text-[11px] text-[var(--red-ink)]">
                  {hotkeyErr}
                </p>
              )}
              <div className="space-y-2">
                {HOTKEY_FIELDS.map((field) => {
                  const val = hotkeyCfg[field.key] || ''
                  const isRec = recordingHotkey === field.key
                  return (
                    <div
                      key={field.key}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-2)]/65 border border-[var(--line)] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--ink)]">{field.label}</div>
                        <div className="text-[11px] text-[var(--muted)]">{field.hint}</div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          data-testid={`settings-hotkey-record-${field.key}`}
                          aria-pressed={isRec}
                          className={`sx-btn text-[11px] font-mono min-h-[28px] px-2.5 ${
                            isRec ? 'border-[var(--brand)] text-[var(--brand-text)] bg-[var(--brand-soft)]' : ''
                          }`}
                          onClick={() => {
                            setHotkeyErr(null)
                            setRecordingHotkey((cur) => (cur === field.key ? null : field.key))
                          }}
                        >
                          {isRec ? '请按键 (Esc 取消)' : val || '点击录制'}
                        </button>
                        {val && (
                          <button
                            type="button"
                            data-testid={`settings-hotkey-clear-${field.key}`}
                            aria-label={`清除 ${field.label} 快捷键`}
                            className="sx-btn text-[11px] min-h-[28px] px-2"
                            onClick={() => {
                              setHotkeyErr(null)
                              if (recordingHotkey === field.key) setRecordingHotkey(null)
                              const cur = useAppStore.getState().settings?.hotkeys ?? hotkeyCfg
                              safePatchSettings({ hotkeys: { ...cur, [field.key]: '' } })
                            }}
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="text-[11px] text-[var(--muted)]">
                隔离开发目录或测试模式下自动跳过系统级快捷键注册，不干扰宿主环境。
              </div>
            </div>
          </div>

          {/* Right Column */}
          <div className="space-y-4">
            <div className="sx-card p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)]">分流引擎与 Mihomo 内核</h2>
                <button
                  type="button"
                  data-testid="settings-open-onboarding"
                  onClick={() => setOnboardingOpen(true)}
                  className="sx-btn text-xs min-h-[28px] px-2.5 py-1"
                >
                  新手引导
                </button>
              </div>

              <div>
                <label className="block text-xs text-[var(--muted)] mb-1.5">默认分流引擎模式</label>
                <SegmentedTabs<EngineMode>
                  fullWidth
                  wrap
                  size="xs"
                  role="group"
                  ariaLabel="默认分流引擎模式"
                  value={settings.engineMode === 'onDemandTun' ? 'onDemandTun' : 'ruleInject'}
                  onChange={(v) => {
                    void patchSettings({ engineMode: v })
                      .then(() => refreshCore())
                      .catch(() => undefined)
                  }}
                  options={[
                    { value: 'ruleInject', label: '规则注入 (零驱动)' },
                    { value: 'onDemandTun', label: '按需 TUN' }
                  ]}
                />
              </div>

            <div className="space-y-1.5">
              <label htmlFor="settings-mihomo-path" className="block text-xs text-[var(--muted)]">
                Mihomo 内核可执行文件
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="settings-mihomo-path"
                  type="text"
                  readOnly
                  value={settings.mihomoPath || '自动探测（优先工作目录 / 系统 PATH）'}
                  className="sx-input text-xs font-mono flex-1 text-[var(--ink-2)]"
                />
                <button
                  type="button"
                  onClick={() => void handlePickMihomo()}
                  className="sx-btn text-xs shrink-0"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  浏览
                </button>
                {settings.mihomoPath && (
                  <button
                    type="button"
                    onClick={() => void handleClearMihomoPath()}
                    className="sx-btn text-xs shrink-0"
                  >
                    重置
                  </button>
                )}
              </div>
            </div>

            <div className="sx-card-subtle p-3 space-y-2.5" data-testid="settings-core-update-box">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--ink)]">内核在线版本检查</span>
                <SegmentedTabs<'stable' | 'alpha'>
                  size="xs"
                  role="group"
                  ariaLabel="Mihomo 更新通道"
                  value={updateChannel}
                  onChange={setUpdateChannel}
                  options={[
                    { value: 'stable', label: '正式版' },
                    { value: 'alpha', label: 'Alpha 预览' }
                  ]}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ToggleSwitch
                    checked={updateUseProxy}
                    ariaLabel="通过本地代理检查内核更新"
                    onChange={setUpdateUseProxy}
                  />
                  <span className="text-[11px] text-[var(--ink-2)]">通过本地代理检查</span>
                </div>
                <button
                  type="button"
                  disabled={checkingUpdate}
                  data-testid="settings-check-mihomo-update"
                  className="sx-btn text-xs"
                  onClick={() => {
                    const reqSeq = ++updateCheckSeqRef.current
                    setCheckingUpdate(true)
                    setReleaseCheckErr(null)
                    void api
                      .checkMihomoUpdate(updateChannel, updateUseProxy)
                      .then((res) => {
                        if (!mountedRef.current || reqSeq !== updateCheckSeqRef.current) return
                        setReleaseCheck(res)
                        notify(
                          res.hasUpdate ? 'info' : 'ok',
                          res.hasUpdate
                            ? `发现新版本 ${res.latestVersion}`
                            : res.channel === 'alpha'
                              ? `已获取 Alpha 滚动构建信息 (${res.latestVersion})`
                              : `当前已是最新 (${res.latestVersion})`
                        )
                      })
                      .catch((e) => {
                        if (!mountedRef.current || reqSeq !== updateCheckSeqRef.current) return
                        setReleaseCheckErr(String(e))
                      })
                      .finally(() => {
                        if (mountedRef.current && reqSeq === updateCheckSeqRef.current) {
                          setCheckingUpdate(false)
                        }
                      })
                  }}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                  <span>{checkingUpdate ? '检查中...' : '检查更新'}</span>
                </button>
              </div>
              {releaseCheckErr && (
                <div role="alert" className="text-[11px] text-[var(--red-ink)]">
                  {releaseCheckErr}
                </div>
              )}
              {releaseCheck && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] pt-1 border-t border-[var(--line)]">
                  <span className="text-[var(--ink-2)] font-mono">
                    当前 {releaseCheck.currentVersion || '未运行'} · 最新 {releaseCheck.latestVersion}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`px-2 py-0.5 rounded-full font-medium ${
                        releaseCheck.hasUpdate
                          ? 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                          : releaseCheck.channel === 'alpha'
                            ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                            : 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                      }`}
                    >
                      {releaseCheck.hasUpdate
                        ? '有新版本'
                        : releaseCheck.channel === 'alpha'
                          ? '已获取 Alpha 滚动构建信息'
                          : '已是最新'}
                    </span>
                    {releaseCheck.hasUpdate &&
                      releaseCheck.downloadUrl &&
                      releaseCheck.assetName &&
                      (releaseCheck.assetSha256 || releaseCheck.checksumUrl) && (
                        <button
                          type="button"
                          data-testid="settings-core-verify-update-btn"
                          disabled={updatingCore}
                          className="sx-btn sx-btn-primary text-[11px] min-h-[26px] px-2 py-0.5"
                          onClick={() => {
                            if (!releaseCheck.downloadUrl || !releaseCheck.assetName) return
                            setUpdatingCore(true)
                            setCoreUpdateMsg(null)
                            void api
                              .downloadAndVerifyMihomo({
                                downloadUrl: releaseCheck.downloadUrl,
                                assetName: releaseCheck.assetName,
                                expectedSha256: releaseCheck.assetSha256 ?? null,
                                checksumUrl: releaseCheck.checksumUrl ?? null,
                                useProxy: updateUseProxy
                              })
                              .then((ver) => {
                                if (mountedRef.current) {
                                  setCoreUpdateMsg({ ok: true, text: `已校验并更新内核：${ver}` })
                                }
                                void refreshCore()
                              })
                              .catch((e) => {
                                if (mountedRef.current) {
                                  setCoreUpdateMsg({ ok: false, text: String(e) })
                                }
                              })
                              .finally(() => {
                                if (mountedRef.current) setUpdatingCore(false)
                              })
                          }}
                        >
                          {updatingCore ? '校验更新中...' : '校验并更新内核'}
                        </button>
                      )}
                    <button
                      type="button"
                      className="sx-btn text-[11px] min-h-[26px] px-2 py-0.5"
                      onClick={() => openExternalUrl(releaseCheck.releaseUrl)}
                    >
                      前往 Release 下载
                    </button>
                  </div>
                </div>
              )}
              {coreUpdateMsg && (
                <div
                  role={coreUpdateMsg.ok ? 'status' : 'alert'}
                  data-testid="settings-core-update-status"
                  className={`text-[11px] px-2.5 py-1.5 rounded-lg ${
                    coreUpdateMsg.ok
                      ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                      : 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                  }`}
                >
                  {coreUpdateMsg.text}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-[var(--muted)] mb-1">进程匹配模式 (find-process-mode)</label>
                <CSelect
                  ariaLabel="进程匹配模式"
                  value={adv.findProcessMode}
                  options={[
                    { value: 'always', label: 'always（推荐）' },
                    { value: 'strict', label: 'strict（严格）' },
                    { value: 'off', label: 'off（关闭）' }
                  ]}
                  onChange={(v) =>
                    safePatchAdvanced({ findProcessMode: v as 'always' | 'strict' | 'off' })
                  }
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--muted)] mb-1">内核日志级别 (log-level)</label>
                <CSelect
                  ariaLabel="内核日志级别"
                  value={adv.logLevel}
                  options={[
                    { value: 'debug', label: 'debug' },
                    { value: 'info', label: 'info（默认）' },
                    { value: 'warning', label: 'warning' },
                    { value: 'error', label: 'error' },
                    { value: 'silent', label: 'silent' }
                  ]}
                  onChange={(v) =>
                    safePatchAdvanced({
                      logLevel: v as 'silent' | 'error' | 'warning' | 'info' | 'debug'
                    })
                  }
                />
              </div>
            </div>

            </div>

            <div className="sx-card p-5 space-y-3" data-testid="settings-service-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                  <Shield className="w-4 h-4 text-[var(--brand)]" />
                  <span>系统服务与特权诊断（可选）</span>
                </h2>
                <button
                  type="button"
                  data-testid="settings-service-refresh"
                  disabled={serviceLoading || serviceBusy !== null}
                  onClick={() => void loadServiceStatus()}
                  className="sx-btn text-xs min-h-[28px] px-2.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${serviceLoading ? 'animate-spin' : ''}`} />
                  <span>刷新状态</span>
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span
                  data-testid="settings-service-installed-pill"
                  className={`px-2 py-0.5 rounded-full font-medium ${
                    serviceStatus?.installed
                      ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                      : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                  }`}
                >
                  {serviceStatus === null
                    ? serviceLoading
                      ? '读取中...'
                      : '状态未知'
                    : serviceStatus.installed
                      ? '已安装'
                      : '未安装'}
                </span>
                {serviceStatus && (
                  <>
                    <span
                      className={`px-2 py-0.5 rounded-full font-medium ${
                        serviceStatus.running
                          ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                          : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                      }`}
                    >
                      {serviceStatus.running ? '运行中' : '未运行'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full font-medium ${
                        serviceStatus.pipeReachable
                          ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                          : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                      }`}
                    >
                      {serviceStatus.pipeReachable ? 'IPC 已连通' : 'IPC 未连通'}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-[var(--surface-2)] text-[var(--ink-2)] font-mono num">
                      v{serviceStatus.protocolVersion}
                      {serviceStatus.servicePid ? ` · PID ${serviceStatus.servicePid}` : ''}
                    </span>
                  </>
                )}
              </div>
              {serviceError && (
                <p
                  role="alert"
                  data-testid="settings-service-error"
                  className="text-[11px] text-[var(--red-ink)] leading-relaxed"
                >
                  无法读取或变更系统服务：{serviceError}
                </p>
              )}
              <p className="text-[11px] text-[var(--muted)] leading-relaxed">
                {serviceStatus?.message ?? '默认零权限 RuleInject 无需安装系统服务；按需安装后仅在点击按钮时触发标准 UAC 授权。'}
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {!serviceStatus?.installed ? (
                  <button
                    type="button"
                    data-testid="settings-service-install-btn"
                    disabled={
                      serviceBusy !== null ||
                      serviceLoading ||
                      serviceStatus === null ||
                      !serviceStatus.canManage
                    }
                    onClick={() => setServiceConfirmMode('install')}
                    className="sx-btn sx-btn-primary text-xs disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {serviceBusy === 'install' ? '安装中...' : '安装系统服务 (需 UAC)'}
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="settings-service-uninstall-btn"
                    disabled={
                      serviceBusy !== null ||
                      serviceLoading ||
                      !serviceStatus.canManage
                    }
                    onClick={() => setServiceConfirmMode('uninstall')}
                    className="sx-btn text-xs text-[var(--red-ink)] disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {serviceBusy === 'uninstall' ? '卸载中...' : '卸载系统服务 (需 UAC)'}
                  </button>
                )}
                {serviceStatus?.canManage === false && (
                  <span className="text-[11px] text-[var(--amber-ink)]">隔离数据目录已禁用服务变更</span>
                )}
              </div>
            </div>

            <div className="sx-card p-5 space-y-3" data-testid="settings-portable-scheme-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)]">便携模式与协议关联</h2>
                <span
                  data-testid="settings-portable-badge"
                  className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
                    urlSchemeStatus?.portableMode
                      ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                      : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                  }`}
                >
                  {urlSchemeStatus === null
                    ? '读取中...'
                    : urlSchemeStatus.portableMode
                      ? '便携模式 (exe/data)'
                      : '标准模式'}
                </span>
              </div>
              <div className="text-[11px] font-mono text-[var(--ink-2)] break-all">
                数据目录：{urlSchemeStatus?.dataDir ?? '读取中...'}
              </div>
              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--ink)]">
                    注册 <code className="font-mono text-[11px]">prismline://</code> /{' '}
                    <code className="font-mono text-[11px]">clash://</code> /{' '}
                    <code className="font-mono text-[11px]">mihomo://</code> 协议关联（HKCU · 免提权）
                  </div>
                  <div className="text-[11px] text-[var(--muted)] mt-0.5">
                    仅写入当前用户注册表{' '}
                    <code className="font-mono text-[11px]">HKEY_CURRENT_USER\Software\Classes</code>
                    ，点击订阅导入链接自动唤起 Prismline
                  </div>
                </div>
                <ToggleSwitch
                  checked={Boolean(
                    urlSchemeStatus?.prismlineRegistered &&
                      urlSchemeStatus?.clashRegistered &&
                      urlSchemeStatus?.mihomoRegistered
                  )}
                  disabled={urlSchemeBusy || urlSchemeStatus === null || !urlSchemeStatus.canManage}
                  ariaLabel="注册 prismline、clash 与 mihomo 协议关联"
                  onChange={(next) => void handleToggleUrlScheme(next)}
                />
              </div>
              {urlSchemeErr && (
                <div
                  role="alert"
                  data-testid="settings-url-scheme-error"
                  className="text-[11px] text-[var(--red-ink)] bg-[var(--red-bg)] px-3 py-2 rounded-lg"
                >
                  {urlSchemeErr}
                </div>
              )}
              {urlSchemeStatus?.canManage === false && (
                <div className="text-[11px] text-[var(--amber-ink)]">隔离数据目录已禁用注册表修改</div>
              )}
            </div>

            <div className="sx-card p-5 space-y-3" data-testid="settings-backup-webdav-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--ink)]">本地备份与 WebDAV 云同步</h2>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={backupBusy !== null}
                    onClick={() => void handleExportLocalBackup()}
                    className="sx-btn text-xs py-1 px-2.5"
                  >
                    导出备份
                  </button>
                  <button
                    type="button"
                    disabled={backupBusy !== null}
                    onClick={() => void handleImportLocalBackupFile()}
                    className="sx-btn text-xs py-1 px-2.5"
                  >
                    从文件导入...
                  </button>
                  <button
                    type="button"
                    disabled={backupBusy !== null}
                    onClick={() => setShowRestoreBox((v) => !v)}
                    className="sx-btn text-xs py-1 px-2.5"
                  >
                    粘贴恢复
                  </button>
                </div>
              </div>

              {showRestoreBox && (
                <div className="space-y-2 sx-card-subtle p-3">
                  <textarea
                    rows={4}
                    aria-label="粘贴备份 JSON"
                    className="sx-input font-mono text-[11px]"
                    placeholder="粘贴此前导出的 prismline-backup-*.json（兼容旧版 sparklex-backup-*.json）内容..."
                    value={backupJsonDraft}
                    onChange={(e) => setBackupJsonDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={backupBusy !== null}
                    onClick={() => void handleImportLocalBackup()}
                    className="sx-btn sx-btn-primary text-xs"
                  >
                    确认导入并恢复
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                <input
                  type="text"
                  aria-label="WebDAV 服务器地址"
                  className="sx-input font-mono text-xs"
                  placeholder="https://dav.jianguoyun.com/dav/"
                  value={webdavUrlDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'webdavUrl'
                  }}
                  onChange={(e) => setWebdavUrlDraft(e.target.value)}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    void saveWebDavDraft().catch(() => undefined)
                  }}
                />
                <input
                  type="text"
                  aria-label="WebDAV 备份目录"
                  className="sx-input font-mono text-xs"
                  placeholder="Prismline"
                  value={webdavDirDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'webdavDir'
                  }}
                  onChange={(e) => setWebdavDirDraft(e.target.value)}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    void saveWebDavDraft().catch(() => undefined)
                  }}
                />
                <input
                  type="text"
                  aria-label="WebDAV 账号"
                  className="sx-input text-xs"
                  placeholder="WebDAV 账号 / 邮箱"
                  value={webdavUserDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'webdavUser'
                  }}
                  onChange={(e) => setWebdavUserDraft(e.target.value)}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    void saveWebDavDraft().catch(() => undefined)
                  }}
                />
                <input
                  type="password"
                  aria-label="WebDAV 应用密码"
                  className="sx-input text-xs"
                  placeholder="应用专用密码"
                  value={webdavPassDraft}
                  onFocus={() => {
                    focusedFieldRef.current = 'webdavPass'
                  }}
                  onChange={(e) => setWebdavPassDraft(e.target.value)}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    void saveWebDavDraft().catch(() => undefined)
                  }}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={backupBusy !== null}
                  onClick={() => void handleWebDavUpload()}
                  className="sx-btn sx-btn-primary text-xs"
                >
                  {backupBusy === 'wd-upload' ? '上传中...' : '上传到 WebDAV'}
                </button>
                <button
                  type="button"
                  disabled={backupBusy !== null}
                  onClick={() => void handleWebDavList()}
                  className="sx-btn text-xs"
                >
                  {backupBusy === 'wd-list' ? '读取中...' : '刷新云端列表'}
                </button>
              </div>
              {webdavBackups.length > 0 && (
                <div className="divide-y divide-[var(--line)] border border-[var(--line)] rounded-lg max-h-36 overflow-y-auto">
                  {webdavBackups.map((file) => (
                    <div key={file} className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono truncate">{file}</span>
                      <button
                        type="button"
                        disabled={backupBusy !== null}
                        onClick={() => setWebdavRestoreTarget(file)}
                        className="sx-btn text-[10px] py-0.5 px-2 shrink-0"
                      >
                        恢复
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="sx-card p-5 space-y-2.5" data-testid="settings-about-license-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <img
                    src="/prismline-logo.png"
                    alt=""
                    aria-hidden="true"
                    className="w-8 h-8 shrink-0 object-contain drop-shadow-xs"
                  />
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--ink)]">关于 Prismline 与开源许可</h2>
                    <div className="text-[11px] text-[var(--muted)]">原名 SparkleX · 蓝调棱镜桌面版</div>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-[var(--brand-soft)] text-[var(--brand-text)]">
                  v{pkgMeta.version} · GPL-3.0-or-later
                </span>
              </div>
              <p className="text-xs text-[var(--ink-2)] leading-relaxed">
                Copyright © 2026 <strong className="text-[var(--ink)]">shiranzby</strong>。依据 GNU GPL-3.0 第 7(b) 条款与仓库 <code className="font-mono text-[11px]">NOTICE</code>，任何分发、Fork 或二次开发均须保留原作者署名（shiranzby）与原始仓库地址。
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-testid="settings-check-app-release-btn"
                  disabled={checkingAppRelease}
                  className="sx-btn text-xs"
                  onClick={() => {
                    setCheckingAppRelease(true)
                    setAppReleaseErr(null)
                    void api
                      .checkAppRelease(updateUseProxy)
                      .then((res) => {
                        if (mountedRef.current) setAppReleaseCheck(res)
                      })
                      .catch((e) => {
                        if (mountedRef.current) setAppReleaseErr(String(e))
                      })
                      .finally(() => {
                        if (mountedRef.current) setCheckingAppRelease(false)
                      })
                  }}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${checkingAppRelease ? 'animate-spin' : ''}`} />
                  <span>{checkingAppRelease ? '检查中...' : '检查应用更新'}</span>
                </button>
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-2)]">
                  <ToggleSwitch
                    checked={updateUseProxy}
                    ariaLabel="检查应用更新时通过本地代理"
                    onChange={setUpdateUseProxy}
                  />
                  <span>{updateUseProxy ? '经本地代理' : '直连'}</span>
                </div>
                <button
                  type="button"
                  className="sx-btn text-xs"
                  onClick={() => openExternalUrl('https://github.com/shiranzby/SparkleX')}
                >
                  GitHub 仓库 (shiranzby/SparkleX)
                </button>
                <span className="text-[11px] text-[var(--muted)]">
                  外部 Mihomo 内核遵循 GPL-3.0-only
                </span>
              </div>
              {appReleaseErr && (
                <div role="alert" className="text-[11px] text-[var(--red-ink)]">
                  {appReleaseErr}
                </div>
              )}
              {appReleaseCheck && (
                <div
                  role="status"
                  data-testid="settings-app-release-status"
                  className="text-[11px] text-[var(--ink-2)] flex flex-wrap items-center gap-2 font-mono"
                >
                  <span>
                    当前 v{appReleaseCheck.currentVersion} · 最新 {appReleaseCheck.latestVersion}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full font-sans font-medium ${
                      appReleaseCheck.hasUpdate
                        ? 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                        : 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                    }`}
                  >
                    {appReleaseCheck.hasUpdate ? '发现新版本' : '已是最新'}
                  </span>
                  {appReleaseCheck.hasUpdate && appReleaseCheck.releaseUrl && (
                    <button
                      type="button"
                      data-testid="settings-app-release-link"
                      className="sx-btn text-[11px] min-h-[26px] px-2 py-0.5 font-sans"
                      onClick={() => openExternalUrl(appReleaseCheck.releaseUrl)}
                    >
                      前往 Release 下载
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: 网络与 DNS (Balanced 2-Column) */}
      {tab === 'network_dns' && (
        <div role="tabpanel" aria-label="网络与 DNS" className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {/* Left Column */}
          <div className="space-y-4">
          <div className="sx-card p-5 space-y-4">
            <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
              <Shield className="w-4 h-4 text-[var(--brand)]" />
              <span>DNS 模式与防劫持保护</span>
            </h2>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-[var(--ink-2)]">增强模式 (enhanced-mode)</span>
              <SegmentedTabs<'redir-host' | 'fake-ip'>
                size="xs"
                role="group"
                wrap
                ariaLabel="DNS 增强模式"
                value={settings.dnsEnhancedMode}
                onChange={(v) => safePatchSettings({ dnsEnhancedMode: v })}
                options={[
                  { value: 'redir-host', label: 'redir-host（真实 IP）' },
                  { value: 'fake-ip', label: 'fake-ip（极速）' }
                ]}
              />
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-[var(--ink)]">DNS 覆写保护</div>
                <div className="text-[11px] text-[var(--muted)]">清理订阅内劫持 fallback / policy，防止泄漏</div>
              </div>
              <ToggleSwitch
                checked={settings.dnsOverrideProtection}
                ariaLabel="DNS 覆写保护"
                onChange={(next) => safePatchSettings({ dnsOverrideProtection: next })}
              />
            </div>

            <div>
              <label htmlFor="settings-dns-servers" className="block text-xs text-[var(--muted)] mb-1">
                上游 DNS 服务器（逗号或换行分隔）
              </label>
              <textarea
                id="settings-dns-servers"
                className={`sx-input min-h-[76px] font-mono text-xs resize-y ${
                  dnsValidation.error ? 'border-[var(--red)]' : ''
                }`}
                value={nameserversDraft}
                onFocus={() => {
                  focusedFieldRef.current = 'nameservers'
                }}
                onChange={(e) => {
                  const v = e.target.value
                  setNameserversDraft(v)
                  scheduleDnsCommit(v)
                }}
                onBlur={() => {
                  focusedFieldRef.current = null
                  flushDnsCommit()
                }}
              />
              {dnsValidation.error && (
                <p role="alert" className="text-[11px] text-[var(--red-ink)] mt-1">{dnsValidation.error}</p>
              )}
            </div>

            <div className="space-y-2.5 pt-2 border-t border-[var(--line)]">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">域名协议嗅探 (sniffer)</span>
                <ToggleSwitch
                  checked={adv.snifferEnabled}
                  ariaLabel="域名协议嗅探"
                  onChange={(next) => safePatchAdvanced({ snifferEnabled: next })}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">启用 IPv6 监听与解析</span>
                <ToggleSwitch
                  checked={adv.ipv6}
                  ariaLabel="启用 IPv6"
                  onChange={(next) => safePatchAdvanced({ ipv6: next })}
                />
              </div>
            </div>
          </div>
          </div>

          {/* Right Column */}
          <div className="space-y-4">
            <div className="sx-card p-5 space-y-4">
              <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                <Network className="w-4 h-4 text-[var(--brand)]" />
                <span>TUN 虚拟网卡参数</span>
              </h2>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">启用 TUN 接管流量</span>
                <ToggleSwitch
                  checked={settings.tunEnabled}
                  ariaLabel="启用 TUN 模式"
                  onChange={(next) => {
                    void patchSettings({ tunEnabled: next })
                      .then(() => refreshCore())
                      .catch(() => undefined)
                  }}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[var(--muted)] mb-1">协议栈 (stack)</label>
                  <CSelect
                    ariaLabel="TUN 协议栈"
                    value={adv.tunStack}
                    options={[
                      { value: 'mixed', label: 'mixed（推荐）' },
                      { value: 'system', label: 'system' },
                      { value: 'gvisor', label: 'gvisor' }
                    ]}
                    onChange={(v) =>
                      safePatchAdvanced({ tunStack: v as 'system' | 'gvisor' | 'mixed' })
                    }
                  />
                </div>
                <div>
                  <label htmlFor="sx-tun-mtu" className="block text-xs text-[var(--muted)] mb-1">
                    MTU（576 - 65535）
                  </label>
                  <input
                    id="sx-tun-mtu"
                    type="text"
                    inputMode="numeric"
                    className="sx-input text-xs font-mono"
                    value={tunMtuDraft}
                    onFocus={() => {
                      focusedFieldRef.current = 'tunMtu'
                    }}
                    onChange={(e) => setTunMtuDraft(e.target.value)}
                    onBlur={() => {
                      focusedFieldRef.current = null
                      const trimmed = tunMtuDraft.trim()
                      if (/^\d+$/.test(trimmed)) {
                        const n = Number(trimmed)
                        if (n >= 576 && n <= 65535) {
                          if (n !== adv.tunMtu) {
                            void patchAdvanced({ tunMtu: n }).catch(() => {
                              setTunMtuDraft(String(normalizeAdvancedCustomization(useAppStore.getState().settings?.advanced).tunMtu))
                            })
                          }
                          return
                        }
                      }
                      setTunMtuDraft(String(adv.tunMtu))
                    }}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">TUN 严格路由 (strict-route)</span>
                <ToggleSwitch
                  checked={adv.tunStrictRoute}
                  ariaLabel="TUN 严格路由"
                  onChange={(next) => safePatchAdvanced({ tunStrictRoute: next })}
                />
              </div>
            </div>

            <div className="sx-card p-5 space-y-3">
              <h2 className="text-sm font-semibold text-[var(--ink)]">直连旁路内网白名单</h2>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">自动排除默认网关流量</span>
                <ToggleSwitch
                  checked={settings.directBypassExcludeGateway ?? true}
                  ariaLabel="排除默认网关"
                  onChange={(next) => safePatchSettings({ directBypassExcludeGateway: next })}
                />
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  aria-label="新增内网直连目标"
                  value={lanTargetDraft}
                  onChange={(e) => setLanTargetDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Enter') void addLanBypassTarget()
                  }}
                  placeholder="例如 192.168.50.0/24 或 10.0.0.5"
                  className="sx-input text-xs font-mono flex-1"
                />
                <button type="button" onClick={() => void addLanBypassTarget()} className="sx-btn text-xs shrink-0">
                  <Plus className="w-3.5 h-3.5" />
                  添加
                </button>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {(settings.directBypassLanTargets ?? []).map((item) => (
                  <span
                    key={item}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[var(--surface-2)] border border-[var(--line)] text-xs font-mono text-[var(--ink)]"
                  >
                    <span>{item}</span>
                    <button
                      type="button"
                      onClick={() => removeLanBypassTarget(item)}
                      className="text-[var(--muted)] hover:text-[var(--red-ink)] cursor-pointer"
                      aria-label={`移除 ${item}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                {(settings.directBypassLanTargets ?? []).length === 0 && (
                  <span className="text-[11px] text-[var(--muted)]">暂未配置额外内网直连目标</span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <Modal
        open={resetConfirmOpen}
        title="确认恢复默认定制"
        subtitle="将重置外观缩放、导航顺序、仪表盘模块与高级定制参数为默认值。"
        onClose={() => setResetConfirmOpen(false)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setResetConfirmOpen(false)}>
              取消
            </button>
            <button
              type="button"
              disabled={backupBusy !== null}
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
              onClick={() => {
                setResetConfirmOpen(false)
                if (uiScaleTimerRef.current) {
                  clearTimeout(uiScaleTimerRef.current)
                  uiScaleTimerRef.current = null
                }
                if (fontScaleTimerRef.current) {
                  clearTimeout(fontScaleTimerRef.current)
                  fontScaleTimerRef.current = null
                }
                if (sidebarWidthTimerRef.current) {
                  clearTimeout(sidebarWidthTimerRef.current)
                  sidebarWidthTimerRef.current = null
                }
                if (wpOpacityTimerRef.current) {
                  clearTimeout(wpOpacityTimerRef.current)
                  wpOpacityTimerRef.current = null
                }
                if (wpBlurTimerRef.current) {
                  clearTimeout(wpBlurTimerRef.current)
                  wpBlurTimerRef.current = null
                }
                if (cardOpacityTimerRef.current) {
                  clearTimeout(cardOpacityTimerRef.current)
                  cardOpacityTimerRef.current = null
                }
                if (cardBlurTimerRef.current) {
                  clearTimeout(cardBlurTimerRef.current)
                  cardBlurTimerRef.current = null
                }
                if (shellOpacityTimerRef.current) {
                  clearTimeout(shellOpacityTimerRef.current)
                  shellOpacityTimerRef.current = null
                }
                void patchSettings({ advanced: structuredClone(DEFAULT_ADVANCED_CUSTOMIZATION) })
                  .then(() => notify('ok', '已恢复界面与高级默认参数'))
                  .catch(() => undefined)
              }}
            >
              确认恢复默认
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)] leading-relaxed">
          确认将全部界面排版、侧栏布局、壁纸和自定义高级参数恢复为出厂默认值吗？此操作不会删除订阅与分流规则。
        </p>
      </Modal>

      <Modal
        open={webdavRestoreTarget !== null}
        title="确认从 WebDAV 云端恢复"
        subtitle={webdavRestoreTarget ?? undefined}
        onClose={() => setWebdavRestoreTarget(null)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setWebdavRestoreTarget(null)}>
              取消
            </button>
            <button
              type="button"
              disabled={backupBusy !== null}
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
              onClick={() => {
                if (!webdavRestoreTarget) return
                const file = webdavRestoreTarget
                setWebdavRestoreTarget(null)
                void handleWebDavRestore(file)
              }}
            >
              确认恢复
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)] leading-relaxed">
          恢复云端备份将覆盖当前的设置、订阅列表、应用分流规则与链式配置，并在应用失败时自动回滚。确认继续吗？
        </p>
      </Modal>
      <Modal
        open={serviceConfirmMode !== null}
        title={serviceConfirmMode === 'uninstall' ? '确认卸载 PrismlineService' : '确认安装 PrismlineService'}
        subtitle="该操作需要 Windows 管理员 UAC 授权"
        onClose={() => setServiceConfirmMode(null)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setServiceConfirmMode(null)}>
              取消
            </button>
            <button
              type="button"
              data-testid="settings-service-confirm-submit"
              disabled={serviceBusy !== null}
              className={`sx-btn disabled:opacity-45 disabled:cursor-not-allowed ${
                serviceConfirmMode === 'uninstall'
                  ? 'bg-[var(--red-solid)] text-white border-transparent hover:opacity-90'
                  : 'sx-btn-primary'
              }`}
              onClick={() => void handleConfirmServiceAction()}
            >
              {serviceConfirmMode === 'uninstall' ? '确认卸载' : '确认安装'}
            </button>
          </>
        }
      >
        <div data-testid="settings-service-confirm-modal" className="text-xs text-[var(--ink-2)] leading-relaxed space-y-2">
          {serviceConfirmMode === 'uninstall' ? (
            <p>
              卸载将停止并移除可选的 <code className="font-mono">PrismlineService</code> 系统服务，不会影响默认零权限 RuleInject 模式、订阅或分流规则。
            </p>
          ) : (
            <p>
              安装将注册 <code className="font-mono">PrismlineService</code>（Named Pipe + 64 位随机令牌鉴权，仅允许启动受管目录内的 <code className="font-mono">mihomo.exe</code> 与固定防火墙规则）。默认零权限模式无需安装。
            </p>
          )}
        </div>
      </Modal>
      <OnboardingModal
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        onDismissPermanently={() => {
          setOnboardingOpen(false)
          void patchAdvanced({ onboardingDismissed: true }).catch(() => undefined)
        }}
        hasCoreBinary={Boolean(coreStatus?.mihomoPath)}
        hasProfiles={profiles.profiles.length > 0}
        profileCount={profiles.profiles.length}
        mixedPort={settings.mixedPort}
        controllerPort={settings.controllerPort}
        onGoSettingsCore={() => setTab('proxy_core')}
        onGoProfiles={() => setPage('profiles')}
        onOpenMihomoReleases={() => openExternalUrl('https://github.com/MetaCubeX/mihomo/releases')}
      />
    </div>
  )
}
