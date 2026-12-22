import {
  AlertTriangle,
  AppWindow,
  ChevronDown,
  ChevronRight,
  Code2,
  Cpu,
  Edit3,
  FileUp,
  Gamepad2,
  Globe,
  LayoutGrid,
  List,
  MessageSquare,
  Music,
  Network,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Trash2,
  UploadCloud,
  Zap
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CascadeRoutePicker, formatRouteTargetSummary } from '../components/CascadeRoutePicker'
import { CSelect } from '../components/CSelect'
import { Modal } from '../components/Modal'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api } from '../services/api'
import {
  clearCachedTelemetry,
  getCachedAppPicker,
  invalidateEgressCache,
  invalidateRulesRuntimeCache,
  setCachedAppPicker
} from '../services/runtimeWarmCache'
import { invalidateExitMatrixCache } from '../services/exitMatrixCache'
import { useAppStore } from '../store/useAppStore'
import type {
  AppProxyRule,
  EngineMode,
  InstalledAppInfo,
  MatchKind,
  RouteTarget,
  RunningProcessInfo
} from '../types/sparklex'
import {
  buildDeterministicAppRuleId,
  inspectRouteTargetHealth,
  normalizeWindowsPath
} from '../utils/appRouting'
import { orderQuickSwitchGroups, pickPrimaryProxyGroup } from '../utils/proxyGroups'

type AppCategory = 'browser' | 'dev' | 'chat' | 'game' | 'media' | 'custom'

const GENERIC_PARENT_STEMS = new Set([
  'explorer',
  'svchost',
  'services',
  'wininit',
  'sihost',
  'runtimebroker',
  'taskhostw',
  'cmd',
  'powershell',
  'pwsh',
  'conhost',
  'rundll32',
  'msiexec'
])

function isGenericParentProcess(name: string): boolean {
  const stem = name.trim().toLowerCase().replace(/\.exe$/i, '')
  return !stem || GENERIC_PARENT_STEMS.has(stem)
}
type CategoryFilter = 'all' | AppCategory | 'running'
type ViewMode = 'list' | 'card'
type QuickPolicy = 'rule' | 'proxy' | 'direct' | 'reject'

function classifyAppCategory(name: string, procName: string, exePath?: string | null): AppCategory {
  const hay = `${name} ${procName} ${exePath ?? ''}`.toLowerCase()
  if (/(chrome|edge|msedge|firefox|brave|opera|arc|vivaldi|safari|browser|firefox)/.test(hay)) {
    return 'browser'
  }
  if (
    /(code|cursor|antigravity|idea|pycharm|webstorm|goland|rustrover|clion|windsurf|zed|terminal|powershell|pwsh|cmd\.exe|git|node|python|cargo|docker|wsl|obsidian)/.test(
      hay
    )
  ) {
    return 'dev'
  }
  if (/(wechat|weixin|qq|telegram|discord|slack|lark|feishu|dingtalk|teams|zoom)/.test(hay)) {
    return 'chat'
  }
  if (
    /(steam|epic|valorant|riot|genshin|starrail|game|unity|unreal|battlenet|league|cs2|dota|minecraft)/.test(
      hay
    )
  ) {
    return 'game'
  }
  if (/(spotify|vlc|potplayer|music|video|netflix|youtube|bilibili|douyin|foobar|mpv|media)/.test(hay)) {
    return 'media'
  }
  return 'custom'
}

function categoryMeta(cat: AppCategory): { label: string; Icon: typeof Globe } {
  switch (cat) {
    case 'browser':
      return { label: '浏览器', Icon: Globe }
    case 'dev':
      return { label: '开发工具', Icon: Code2 }
    case 'chat':
      return { label: '聊天', Icon: MessageSquare }
    case 'game':
      return { label: '游戏', Icon: Gamepad2 }
    case 'media':
      return { label: '媒体', Icon: Music }
    default:
      return { label: '通用', Icon: AppWindow }
  }
}

function formatAppSourceLabel(source: string): string {
  switch (source) {
    case 'Registry':
      return '注册表'
    case 'StartMenu':
      return '开始菜单'
    case 'MSIX':
      return '商店应用'
    case 'Running':
      return '运行中'
    default:
      return source
  }
}

function AppIconThumb({
  iconDataUrl,
  fallbackName,
  sizeClass = 'w-8 h-8'
}: {
  iconDataUrl: string | null
  fallbackName?: string
  sizeClass?: string
}) {
  const letter = (fallbackName?.trim() || 'A').charAt(0).toUpperCase()
  return (
    <div
      className={`${sizeClass} rounded-lg bg-[var(--surface)] border border-[var(--line)] flex items-center justify-center shrink-0 overflow-hidden`}
    >
      {iconDataUrl ? (
        <img src={iconDataUrl} alt="" className="w-full h-full object-contain p-0.5" />
      ) : fallbackName ? (
        <span className="text-xs font-semibold text-[var(--brand-text)]">{letter}</span>
      ) : (
        <AppWindow className="w-4 h-4 text-[var(--muted)]" />
      )}
    </div>
  )
}

interface CatalogRow {
  key: string
  displayName: string
  processName: string
  exePath: string | null
  source: string
  publisher: string | null
  iconDataUrl: string | null
  parentName?: string | null
  category: AppCategory
  isRunning: boolean
  pids: number[]
  rule: AppProxyRule | null
}

function getPolicyFromRule(rule: AppProxyRule | null): QuickPolicy {
  if (!rule || !rule.enabled) return 'rule'
  if (rule.target.kind === 'followRules') return 'rule'
  if (rule.target.kind === 'direct') return 'direct'
  if (rule.target.kind === 'reject') return 'reject'
  return 'proxy'
}

export function AppProxyPage() {
  const {
    settings,
    patchSettings,
    appRules,
    chains,
    proxies,
    winDivert,
    pageFilterIntent,
    consumePageFilterIntent,
    navigateWithFilter,
    refreshRulesAndChains,
    refreshProxies,
    refreshCore,
    notify
  } = useAppStore()

  // Main catalog state
  const [installedApps, setInstalledApps] = useState<InstalledAppInfo[]>(
    () => getCachedAppPicker()?.installedApps ?? []
  )
  const [runningProcs, setRunningProcs] = useState<RunningProcessInfo[]>(
    () => getCachedAppPicker()?.runningProcs ?? []
  )
  const installedAppsRef = useRef(installedApps)
  installedAppsRef.current = installedApps
  const runningProcsRef = useRef(runningProcs)
  runningProcsRef.current = runningProcs
  const [scanning, setScanning] = useState(false)
  const [catalogQuery, setCatalogQuery] = useState('')
  useEffect(() => {
    if (pageFilterIntent?.page === 'apps') {
      const q = consumePageFilterIntent('apps')
      if (q !== null) {
        setCatalogQuery(q)
        setCategoryFilter('all')
        setConfiguredOnly(false)
      }
    }
  }, [pageFilterIntent, consumePageFilterIntent])
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  const [configuredOnly, setConfiguredOnly] = useState(false)
  const [sortBy, setSortBy] = useState<'default' | 'hits' | 'running'>('default')
  const [deleteConfirmRule, setDeleteConfirmRule] = useState<AppProxyRule | null>(null)
  const [viewMode, setViewMode] = useState<ViewMode>('list')
  const [showPreview, setShowPreview] = useState(false)
  const [previewLines, setPreviewLines] = useState<string[]>([])

  // Add/Edit rule modal state
  const [modalOpen, setModalOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<AppProxyRule | null>(null)
  const [pickerTab, setPickerTab] = useState<'installed' | 'running' | 'manual'>('installed')
  const [selectedProcPid, setSelectedProcPid] = useState<number | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [dragHover, setDragHover] = useState(false)

  // Rule form fields
  const [ruleName, setRuleName] = useState('')
  const [matchKind, setMatchKind] = useState<MatchKind>('installedApp')
  const [matchValue, setMatchValue] = useState('')
  const [exePath, setExePath] = useState('')
  const [iconDataUrl, setIconDataUrl] = useState<string | null>(null)
  const [includeChildren, setIncludeChildren] = useState(true)
  const [killSwitch, setKillSwitch] = useState(false)
  const [allowQuic, setAllowQuic] = useState(true)
  const [bypassTailscale, setBypassTailscale] = useState(false)
  const [bypassLanDirect, setBypassLanDirect] = useState(false)
  const [showAdvancedNet, setShowAdvancedNet] = useState(false)
  const [lanTargetsDraft, setLanTargetsDraft] = useState('')
  const [cmdlinePattern, setCmdlinePattern] = useState('')
  const [uploadLimitDraft, setUploadLimitDraft] = useState('')
  const [downloadLimitDraft, setDownloadLimitDraft] = useState('')
  const [target, setTarget] = useState<RouteTarget>(() =>
    proxies.groups[0] ? { kind: 'proxyGroup', group: proxies.groups[0].name } : { kind: 'direct' }
  )

  const modalOpenRef = useRef(modalOpen)
  modalOpenRef.current = modalOpen
  const editingRuleRef = useRef(editingRule)
  editingRuleRef.current = editingRule
  const ruleNameRef = useRef(ruleName)
  ruleNameRef.current = ruleName
  const iconReqSeqRef = useRef(0)
  const [autoSaveState, setAutoSaveState] = useState<'idle' | 'saving' | 'saved' | 'error' | 'dirty'>('idle')
  const autoSaveQueueRef = useRef<Promise<void>>(Promise.resolve())
  const autoSaveSeqRef = useRef(0)
  const pendingAutoSaveOverridesRef = useRef<Partial<AppProxyRule>>({})
  const modalSessionRef = useRef(0)

  const markManualDirty = useCallback(() => {
    if (editingRuleRef.current) {
      setAutoSaveState((prev) => (prev === 'saving' ? prev : 'dirty'))
    }
  }, [])

  const splitEnabled = settings?.appSplitEnabled ?? true
  const splitMode = settings?.appSplitMode ?? 'auto'
  const tunStrictAvailable =
    Boolean(settings?.tunEnabled) || settings?.engineMode === 'onDemandTun'
  const defaultProxyGroup = useMemo(
    () =>
      pickPrimaryProxyGroup(
        proxies.groups,
        proxies.nodes,
        settings?.appDefaultProxyGroup
      )?.name ?? 'PROXY',
    [proxies.groups, proxies.nodes, settings?.appDefaultProxyGroup]
  )
  const tunIntegration = settings?.appTunIntegration ?? false

  const defaultTarget = useCallback((): RouteTarget => {
    return defaultProxyGroup ? { kind: 'proxyGroup', group: defaultProxyGroup } : { kind: 'direct' }
  }, [defaultProxyGroup])

  const resetRuleModalForm = useCallback(
    (overrides?: {
      ruleName?: string
      matchKind?: MatchKind
      matchValue?: string
      exePath?: string
      iconDataUrl?: string | null
      selectedProcPid?: number | null
      pickerTab?: 'installed' | 'running' | 'manual'
    }) => {
      iconReqSeqRef.current += 1
      modalSessionRef.current += 1
      pendingAutoSaveOverridesRef.current = {}
      setAutoSaveState('idle')
      setEditingRule(null)
      setRuleName(overrides?.ruleName ?? '')
      setMatchKind(overrides?.matchKind ?? 'installedApp')
      setMatchValue(overrides?.matchValue ?? '')
      setExePath(overrides?.exePath ?? '')
      setIconDataUrl(overrides?.iconDataUrl ?? null)
      setIncludeChildren(true)
      setKillSwitch(false)
      setAllowQuic(true)
      setBypassTailscale(false)
      setBypassLanDirect(false)
      setShowAdvancedNet(false)
      setLanTargetsDraft((settings?.directBypassLanTargets ?? []).join('\n'))
      setCmdlinePattern('')
      setUploadLimitDraft('')
      setDownloadLimitDraft('')
      setTarget(defaultTarget())
      setSelectedProcPid(overrides?.selectedProcPid ?? null)
      setSearchQuery('')
      setPickerTab(overrides?.pickerTab ?? 'manual')
    },
    [defaultTarget, settings?.directBypassLanTargets]
  )

  const loadPickerData = useCallback(
    async (silent = false) => {
      const hasWarmData =
        installedAppsRef.current.length > 0 || runningProcsRef.current.length > 0
      if (!silent || !hasWarmData) {
        setScanning(true)
      }
      try {
        const [apps, procs] = await Promise.all([
          api.scanInstalledApps(),
          api.scanRunningProcesses()
        ])
        setCachedAppPicker(apps, procs)
        setInstalledApps(apps)
        setRunningProcs(procs)
      } catch (e) {
        if (!silent) notify('err', String(e))
      } finally {
        setScanning(false)
      }
    },
    [notify]
  )

  const refreshInjectedPreview = useCallback(async () => {
    try {
      const lines = await api.previewAppInjectedRules()
      setPreviewLines(lines)
    } catch {
      setPreviewLines([])
    }
  }, [])

  useEffect(() => {
    void loadPickerData(true)
  }, [loadPickerData])

  useEffect(() => {
    if (showPreview) {
      void refreshInjectedPreview()
    }
  }, [showPreview, appRules, settings?.appSplitEnabled, settings?.appSplitMode, settings?.appDefaultProxyGroup, refreshInjectedPreview])

  const refreshIconAsync = useCallback((binaryPath: string | null | undefined) => {
    const seq = ++iconReqSeqRef.current
    const trimmed = binaryPath?.trim()
    if (!trimmed) return
    void api
      .extractAppIcon(trimmed)
      .then((icon) => {
        if (iconReqSeqRef.current === seq && icon) {
          setIconDataUrl(icon)
        }
      })
      .catch(() => undefined)
  }, [])

  const applyLocalBinaryPath = useCallback(
    async (rawPath: string) => {
      try {
        const resolved = await api.resolveShortcut(rawPath)
        const fileName = resolved.split(/[\\/]/).pop() || resolved
        const stem = fileName.replace(/\.exe$/i, '')
        const kind: MatchKind = rawPath.toLowerCase().endsWith('.lnk') ? 'shortcut' : 'exePath'
        const icon = await api.extractAppIcon(resolved).catch(() => null)

        if (!modalOpenRef.current) {
          resetRuleModalForm({
            ruleName: stem,
            matchKind: kind,
            matchValue: fileName,
            exePath: resolved,
            iconDataUrl: icon,
            pickerTab: 'manual'
          })
          setModalOpen(true)
        } else {
          setExePath(resolved)
          setMatchValue(fileName)
          setMatchKind(kind)
          setSelectedProcPid(null)
          if (icon) setIconDataUrl(icon)
          if (!editingRuleRef.current || !ruleNameRef.current.trim()) {
            setRuleName(stem)
          }
          setPickerTab('manual')
        }
        notify('ok', `已载入应用：${fileName}`)
      } catch (e) {
        notify('err', String(e))
      }
    },
    [defaultTarget, notify, settings?.directBypassLanTargets]
  )

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    void api
      .subscribeDragDrop((ev) => {
        if (disposed) return
        if (ev.type === 'enter' || ev.type === 'over') {
          setDragHover(true)
        } else if (ev.type === 'leave') {
          setDragHover(false)
        } else if (ev.type === 'drop') {
          setDragHover(false)
          const matched = ev.paths.find((p) => /\.(exe|lnk)$/i.test(p.trim()))
          if (!matched) {
            if (ev.paths.length > 0) {
              notify('err', '仅支持拖入 .exe 可执行文件或 .lnk 快捷方式')
            }
            return
          }
          void applyLocalBinaryPath(matched)
        }
      })
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch(() => undefined)

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [applyLocalBinaryPath, notify])

  // Merge configured rules + installed apps + running processes without artificial 30-item cap
  const catalogRows = useMemo<CatalogRow[]>(() => {
    const runningByProc = new Map<string, RunningProcessInfo[]>()
    for (const p of runningProcs) {
      const k = p.name.trim().toLowerCase()
      if (!k) continue
      const arr = runningByProc.get(k) ?? []
      arr.push(p)
      runningByProc.set(k, arr)
    }

    const rowMap = new Map<string, CatalogRow>()
    const normKey = (procName: string, exe?: string | null) => {
      const p = normalizeWindowsPath(exe)
      return p || procName.trim().toLowerCase()
    }

    // 1. Seed installed apps
    for (const app of installedApps) {
      const procName = app.exePath.split(/[\\/]/).pop() || app.name
      const k = normKey(procName, app.exePath)
      if (!k) continue
      const runList = runningByProc.get(procName.trim().toLowerCase()) ?? []
      rowMap.set(k, {
        key: k,
        displayName: app.name,
        processName: procName,
        exePath: app.exePath,
        source: app.source,
        publisher: app.publisher,
        iconDataUrl: app.iconDataUrl,
        category: classifyAppCategory(app.name, procName, app.exePath),
        isRunning: runList.length > 0,
        pids: runList.map((r) => r.pid),
        rule: null
      })
    }

    // 2. Fold in remaining running processes not already mapped by exePath
    for (const proc of runningProcs) {
      const k = normKey(proc.name, proc.exePath)
      if (!k) continue
      const existing = rowMap.get(k)
      if (existing) {
        if (!existing.pids.includes(proc.pid)) {
          existing.pids.push(proc.pid)
          existing.isRunning = true
        }
        if (!existing.iconDataUrl && proc.iconDataUrl) {
          existing.iconDataUrl = proc.iconDataUrl
        }
        if (!existing.parentName && proc.parentName) {
          existing.parentName = proc.parentName
        }
      } else {
        rowMap.set(k, {
          key: k,
          displayName: proc.name.replace(/\.exe$/i, ''),
          processName: proc.name,
          exePath: proc.exePath || null,
          source: 'Running',
          publisher: null,
          iconDataUrl: proc.iconDataUrl ?? null,
          parentName: proc.parentName ?? null,
          category: classifyAppCategory(proc.name, proc.name, proc.exePath),
          isRunning: true,
          pids: [proc.pid],
          rule: null
        })
      }
    }

    // 3. Attach saved AppProxyRules (prefer exact path match, fallback to processName match, else create row)
    for (const rule of appRules) {
      const k = normKey(rule.matchValue, rule.exePath)
      const byPath = rowMap.get(k)
      if (byPath && !byPath.rule) {
        byPath.rule = rule
        byPath.displayName = rule.name || byPath.displayName
        if (rule.iconDataUrl) byPath.iconDataUrl = rule.iconDataUrl
        continue
      }
      const procLow = rule.matchValue.trim().toLowerCase()
      const byProc = Array.from(rowMap.values()).find(
        (r) => !r.rule && r.processName.trim().toLowerCase() === procLow
      )
      if (byProc && !rule.exePath) {
        byProc.rule = rule
        byProc.displayName = rule.name || byProc.displayName
        if (rule.iconDataUrl) byProc.iconDataUrl = rule.iconDataUrl
        continue
      }

      const uniqueKey = rule.exePath
        ? `${normKey(rule.matchValue, rule.exePath)}::${rule.id}`
        : `${rule.matchValue.toLowerCase()}::${rule.id}`
      const runList = runningByProc.get(procLow) ?? []
      rowMap.set(uniqueKey, {
        key: uniqueKey,
        displayName: rule.name,
        processName: rule.matchValue,
        exePath: rule.exePath,
        source: rule.exePath ? 'Registry' : '手动添加',
        publisher: null,
        iconDataUrl: rule.iconDataUrl,
        category: (rule.category as AppCategory) || classifyAppCategory(rule.name, rule.matchValue, rule.exePath),
        isRunning: runList.length > 0,
        pids: runList.map((r) => r.pid),
        rule
      })
    }

    const list = Array.from(rowMap.values())
    list.sort((a, b) => {
      const aConf = a.rule ? 0 : 1
      const bConf = b.rule ? 0 : 1
      if (aConf !== bConf) return aConf - bConf
      const aRun = a.isRunning ? 0 : 1
      const bRun = b.isRunning ? 0 : 1
      if (aRun !== bRun) return aRun - bRun
      return a.displayName.localeCompare(b.displayName, 'zh-CN')
    })
    return list
  }, [appRules, installedApps, runningProcs])

  const staleHealthByRuleId = useMemo(() => {
    const map = new Map<string, string>()
    if (splitMode === 'blacklist') return map
    for (const rule of appRules) {
      if (!rule.enabled) continue
      const health = inspectRouteTargetHealth(rule.target, proxies, chains)
      if (!health.healthy) {
        map.set(rule.id, health.reason || '目标节点或策略组已失效')
      }
    }
    return map
  }, [appRules, chains, proxies, splitMode])

  const firstStaleRule = useMemo(
    () => appRules.find((r) => staleHealthByRuleId.has(r.id)) ?? null,
    [appRules, staleHealthByRuleId]
  )

  const visibleRows = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase()
    const filtered = catalogRows.filter((row) => {
      if (configuredOnly && !row.rule) return false
      if (categoryFilter === 'running' && !row.isRunning) return false
      if (
        categoryFilter !== 'all' &&
        categoryFilter !== 'running' &&
        row.category !== categoryFilter
      ) {
        return false
      }
      if (!q) return true
      return (
        row.displayName.toLowerCase().includes(q) ||
        row.processName.toLowerCase().includes(q) ||
        (row.exePath && row.exePath.toLowerCase().includes(q)) ||
        (row.publisher && row.publisher.toLowerCase().includes(q))
      )
    })
    if (sortBy === 'hits') {
      return [...filtered].sort((a, b) => {
        const ha = a.rule?.verifiedHits ?? -1
        const hb = b.rule?.verifiedHits ?? -1
        if (ha !== hb) return hb - ha
        return a.displayName.localeCompare(b.displayName, 'zh-CN')
      })
    }
    if (sortBy === 'running') {
      return [...filtered].sort((a, b) => {
        const ra = a.isRunning ? 0 : 1
        const rb = b.isRunning ? 0 : 1
        if (ra !== rb) return ra - rb
        const ca = a.rule ? 0 : 1
        const cb = b.rule ? 0 : 1
        if (ca !== cb) return ca - cb
        return a.displayName.localeCompare(b.displayName, 'zh-CN')
      })
    }
    return filtered
  }, [catalogRows, catalogQuery, categoryFilter, configuredOnly, sortBy])

  const openCreateModal = async () => {
    iconReqSeqRef.current += 1
    modalSessionRef.current += 1
    pendingAutoSaveOverridesRef.current = {}
    setAutoSaveState('idle')
    setEditingRule(null)
    setRuleName('')
    setMatchKind('installedApp')
    setMatchValue('')
    setExePath('')
    setIconDataUrl(null)
    setSelectedProcPid(null)
    setIncludeChildren(true)
    setKillSwitch(false)
    setAllowQuic(true)
    setBypassTailscale(false)
    setBypassLanDirect(false)
    setShowAdvancedNet(false)
    setLanTargetsDraft((settings?.directBypassLanTargets ?? []).join('\n'))
    setCmdlinePattern('')
    setUploadLimitDraft('')
    setDownloadLimitDraft('')
    setTarget(defaultTarget())
    setSearchQuery('')
    setPickerTab('installed')
    setModalOpen(true)
    await loadPickerData()
  }

  const openEditModal = async (rule: AppProxyRule) => {
    iconReqSeqRef.current += 1
    modalSessionRef.current += 1
    pendingAutoSaveOverridesRef.current = {}
    setAutoSaveState('idle')
    setEditingRule(rule)
    setRuleName(rule.name)
    setMatchKind(rule.matchKind)
    setMatchValue(rule.matchValue)
    setExePath(rule.exePath || '')
    setIconDataUrl(rule.iconDataUrl ?? null)
    setSelectedProcPid(null)
    setIncludeChildren(rule.includeChildren)
    setKillSwitch(Boolean(rule.killSwitch))
    setAllowQuic(rule.allowQuic ?? true)
    setBypassTailscale(Boolean(rule.bypassTailscale))
    setBypassLanDirect(Boolean(rule.bypassLanDirect))
    const hasAdv =
      (rule.allowQuic !== undefined && !rule.allowQuic) ||
      Boolean(rule.bypassTailscale) ||
      Boolean(rule.bypassLanDirect)
    setShowAdvancedNet(hasAdv)
    setLanTargetsDraft((settings?.directBypassLanTargets ?? []).join('\n'))
    setCmdlinePattern(rule.cmdlinePattern || '')
    setUploadLimitDraft(rule.uploadLimitKbps ? String(rule.uploadLimitKbps) : '')
    setDownloadLimitDraft(rule.downloadLimitKbps ? String(rule.downloadLimitKbps) : '')
    setTarget(rule.target)
    setPickerTab('manual')
    setModalOpen(true)
  }

  const filteredApps = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return installedApps
    return installedApps.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.exePath.toLowerCase().includes(q) ||
        a.source.toLowerCase().includes(q) ||
        (a.publisher && a.publisher.toLowerCase().includes(q))
    )
  }, [installedApps, searchQuery])

  const filteredProcs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return runningProcs
    return runningProcs.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        String(p.pid).includes(q) ||
        (p.exePath && p.exePath.toLowerCase().includes(q)) ||
        (p.cmdline && p.cmdline.toLowerCase().includes(q))
    )
  }, [runningProcs, searchQuery])

  const selectInstalledApp = (app: InstalledAppInfo) => {
    iconReqSeqRef.current += 1
    const exeName = app.exePath.split(/[\\/]/).pop() || app.name
    setRuleName(app.name)
    setMatchKind('installedApp')
    setMatchValue(exeName)
    setExePath(app.exePath)
    setIconDataUrl(app.iconDataUrl ?? null)
    setSelectedProcPid(null)
    if (!app.iconDataUrl) {
      refreshIconAsync(app.exePath)
    }
  }

  const selectRunningProc = (proc: RunningProcessInfo) => {
    iconReqSeqRef.current += 1
    setSelectedProcPid(proc.pid)
    setRuleName(proc.name.replace(/\.exe$/i, ''))
    setMatchKind('runningProcess')
    setMatchValue(proc.name)
    setExePath(proc.exePath || '')
    if (!editingRule) setIconDataUrl(proc.iconDataUrl ?? null)
    if (!proc.iconDataUrl) {
      refreshIconAsync(proc.exePath)
    }
  }

  const handlePickLocalExeOrLnk = async () => {
    if (api.isDesktop()) {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const selected = await open({
        multiple: false,
        filters: [{ name: '应用程序或快捷方式', extensions: ['exe', 'lnk'] }]
      })
      if (typeof selected === 'string') {
        await applyLocalBinaryPath(selected)
      }
    }
  }

  const handleQuickPolicy = async (row: CatalogRow, policy: QuickPolicy) => {
    const currentPolicy = getPolicyFromRule(row.rule)
    if (policy === currentPolicy) {
      return
    }
    if (policy === 'rule' && row.rule) {
      try {
        await api.deleteAppRule(row.rule.id)
        await refreshRulesAndChains()
        notify('info', `「${row.displayName}」已恢复走订阅规则`)
      } catch (e) {
        notify('err', String(e))
      }
      return
    }

    const nextTarget: RouteTarget =
      policy === 'direct'
        ? { kind: 'direct' }
        : policy === 'reject'
          ? { kind: 'reject' }
          : { kind: 'proxyGroup', group: defaultProxyGroup }

    const nextRule: AppProxyRule = row.rule
      ? {
          ...row.rule,
          enabled: true,
          target: nextTarget,
          killSwitch: nextTarget.kind === 'direct' ? false : row.rule.killSwitch
        }
      : {
          id: buildDeterministicAppRuleId(row.processName, row.exePath),
          name: row.displayName,
          enabled: true,
          matchKind: row.exePath ? 'exePath' : 'processName',
          matchValue: row.processName,
          exePath: row.exePath,
          iconDataUrl: row.iconDataUrl,
          includeChildren: true,
          cmdlinePattern: null,
          target: nextTarget,
          verifiedHits: 0,
          lastExitIp: null,
          killSwitch: false,
          allowQuic: true,
          bypassTailscale: false,
          bypassLanDirect: false,
          category: row.category
        }

    try {
      await api.saveAppRule(nextRule)
      invalidateRulesRuntimeCache()
      clearCachedTelemetry()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      await refreshRulesAndChains()
      notify('ok', `已更新「${nextRule.name}」分流策略`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleModeToggleSwitch = async (row: CatalogRow, enabledForMode: boolean) => {
    if (splitMode === 'whitelist') {
      await handleQuickPolicy(row, enabledForMode ? 'proxy' : 'rule')
    } else if (splitMode === 'blacklist') {
      await handleQuickPolicy(row, enabledForMode ? 'direct' : 'rule')
    }
  }

  const buildRuleDraft = useCallback(
    (overrides?: Partial<AppProxyRule>): AppProxyRule | null => {
      const baseName = (overrides?.name ?? ruleName).trim()
      const baseMatch = (overrides?.matchValue ?? matchValue).trim()
      const baseExe = (overrides?.exePath ?? exePath).trim()
      if (!baseName || (!baseMatch && !baseExe)) return null
      const nextTarget = overrides?.target ?? target
      const nextKillSwitch =
        nextTarget.kind === 'direct' || !tunStrictAvailable
          ? false
          : (overrides?.killSwitch ?? killSwitch)
      const currentEditing = editingRuleRef.current
      return {
        id: currentEditing ? currentEditing.id : `app-${Date.now()}`,
        name: baseName,
        enabled: currentEditing ? currentEditing.enabled : true,
        matchKind: overrides?.matchKind ?? matchKind,
        matchValue: baseMatch || baseExe.split(/[\\/]/).pop() || baseName,
        exePath: baseExe || null,
        iconDataUrl: overrides?.iconDataUrl ?? iconDataUrl ?? currentEditing?.iconDataUrl ?? null,
        includeChildren: overrides?.includeChildren ?? includeChildren,
        cmdlinePattern:
          overrides?.cmdlinePattern !== undefined
            ? overrides.cmdlinePattern
            : cmdlinePattern.trim() || null,
        target: nextTarget,
        verifiedHits: currentEditing ? currentEditing.verifiedHits : 0,
        lastExitIp: currentEditing ? currentEditing.lastExitIp : null,
        killSwitch: nextKillSwitch,
        allowQuic: overrides?.allowQuic ?? allowQuic,
        bypassTailscale: overrides?.bypassTailscale ?? bypassTailscale,
        bypassLanDirect: overrides?.bypassLanDirect ?? bypassLanDirect,
        category: currentEditing?.category ?? classifyAppCategory(baseName, baseMatch, baseExe),
        uploadLimitKbps:
          overrides?.uploadLimitKbps !== undefined
            ? overrides.uploadLimitKbps
            : (() => {
                const n = Number(uploadLimitDraft.trim())
                return Number.isFinite(n) && n > 0 ? Math.round(n) : null
              })(),
        downloadLimitKbps:
          overrides?.downloadLimitKbps !== undefined
            ? overrides.downloadLimitKbps
            : (() => {
                const n = Number(downloadLimitDraft.trim())
                return Number.isFinite(n) && n > 0 ? Math.round(n) : null
              })()
      }
    },
    [
      allowQuic,
      bypassLanDirect,
      bypassTailscale,
      cmdlinePattern,
      downloadLimitDraft,
      exePath,
      iconDataUrl,
      includeChildren,
      killSwitch,
      matchKind,
      matchValue,
      ruleName,
      target,
      tunStrictAvailable,
      uploadLimitDraft
    ]
  )

  const enqueueAutoSave = useCallback(
    (overrides: Partial<AppProxyRule>) => {
      if (!editingRuleRef.current) return
      const mergedOverrides: Partial<AppProxyRule> = {
        ...pendingAutoSaveOverridesRef.current,
        ...overrides
      }
      const draft = buildRuleDraft(mergedOverrides)
      if (!draft) return
      pendingAutoSaveOverridesRef.current = mergedOverrides
      const session = modalSessionRef.current
      const seq = ++autoSaveSeqRef.current
      setAutoSaveState('saving')
      const task = autoSaveQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          try {
            await api.saveAppRule(draft)
            invalidateRulesRuntimeCache()
            clearCachedTelemetry()
            if (modalSessionRef.current === session) {
              editingRuleRef.current = draft
              setEditingRule(draft)
            }
            await refreshRulesAndChains()
            if (modalSessionRef.current === session && autoSaveSeqRef.current === seq) {
              pendingAutoSaveOverridesRef.current = {}
              setAutoSaveState('saved')
            }
          } catch (e) {
            if (modalSessionRef.current === session && autoSaveSeqRef.current === seq) {
              setAutoSaveState('error')
            }
            notify('err', `自动保存失败: ${String(e)}`)
          }
        })
      autoSaveQueueRef.current = task
    },
    [buildRuleDraft, notify, refreshRulesAndChains]
  )

  const closeRuleModal = useCallback(() => {
    modalSessionRef.current += 1
    pendingAutoSaveOverridesRef.current = {}
    setAutoSaveState('idle')
    setModalOpen(false)
  }, [])

  const handleSaveRule = async () => {
    const latestOverrides = { ...pendingAutoSaveOverridesRef.current }
    await autoSaveQueueRef.current.catch(() => undefined)
    if (!ruleName.trim() || (!matchValue.trim() && !exePath.trim())) {
      notify('err', '请先选择应用或填写进程名称/可执行文件路径')
      return
    }
    const cleanLanTargets = lanTargetsDraft
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 32)

    if (
      bypassLanDirect &&
      settings &&
      JSON.stringify(cleanLanTargets) !== JSON.stringify(settings.directBypassLanTargets ?? [])
    ) {
      try {
        await patchSettings({ directBypassLanTargets: cleanLanTargets })
      } catch {
        return
      }
    }

    const rule = buildRuleDraft(latestOverrides)
    if (!rule) {
      notify('err', '请先选择应用或填写进程名称/可执行文件路径')
      return
    }
    try {
      await api.saveAppRule(rule)
      invalidateRulesRuntimeCache()
      clearCachedTelemetry()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      pendingAutoSaveOverridesRef.current = {}
      await refreshRulesAndChains()
      closeRuleModal()
      notify('ok', `已保存并热重载应用分流规则「${rule.name}」`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleDeleteRule = async (id: string) => {
    try {
      await api.deleteAppRule(id)
      invalidateRulesRuntimeCache()
      clearCachedTelemetry()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      await refreshRulesAndChains()
      notify('info', '已移除分流规则')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const switchEngineMode = async (mode: EngineMode) => {
    if (!settings) return
    try {
      await patchSettings({ engineMode: mode })
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      await refreshCore()
      notify('ok', `分流引擎已切换为 ${mode}`)
    } catch {
      // error toast already surfaced by commitSettingsSerialized
    }
  }

  const isRuleInject = (settings?.engineMode ?? 'ruleInject') !== 'onDemandTun'
  const activeKillSwitch = killSwitch && tunStrictAvailable
  const showRuleInjectBoundaryHint =
    isRuleInject && (includeChildren || cmdlinePattern.trim().length > 0 || activeKillSwitch)

  const groupOptions = useMemo(() => {
    const ordered = orderQuickSwitchGroups(
      proxies.groups.filter((g) => !g.hidden && g.name !== 'GLOBAL'),
      proxies.nodes
    ).map((g) => g.name)
    const configured = settings?.appDefaultProxyGroup?.trim()
    if (configured && !ordered.includes(configured)) {
      ordered.unshift(configured)
    }
    if (ordered.length === 0) ordered.push('PROXY')
    return Array.from(new Set(ordered)).map((name) => ({ value: name, label: name }))
  }, [proxies.groups, proxies.nodes, settings?.appDefaultProxyGroup])

  const activeAdvancedCount =
    (allowQuic ? 0 : 1) + (bypassTailscale ? 1 : 0) + (bypassLanDirect ? 1 : 0)

  return (
    <div className="space-y-4">
      {/* Engine Selector Bar */}
      <div className="sx-card p-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
            <Shield className="w-4 h-4 text-[var(--brand)]" />
            <span>分流拦截引擎</span>
          </div>
          <div className="text-xs text-[var(--muted)] mt-1">
            {winDivert?.message ||
              '规则置顶注入保持物理网卡路由零侵入；如需接管忽略系统代理的子进程或系统级阻断，请切换为按需 TUN。'}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <SegmentedTabs<EngineMode>
            size="xs"
            role="group"
            ariaLabel="分流拦截引擎"
            value={settings?.engineMode === 'onDemandTun' ? 'onDemandTun' : 'ruleInject'}
            onChange={(m) => void switchEngineMode(m)}
            options={[
              { value: 'ruleInject', label: '规则置顶注入' },
              { value: 'onDemandTun', label: '按需 TUN' }
            ]}
          />

          <button type="button" className="sx-btn sx-btn-primary text-xs" onClick={openCreateModal}>
            <Plus className="w-3.5 h-3.5" />
            <span>新建应用规则</span>
          </button>
        </div>
      </div>

      {/* Mode Warning if global/direct */}
      {settings && settings.proxyMode !== 'rule' && (
        <div className="sx-card-subtle px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 border border-[var(--amber)]/40 bg-[var(--amber-bg)] text-xs text-[var(--amber-ink)]">
          <span>
            当前全局运行模式为「{settings.proxyMode}」，建议切换至 Rule 规则模式使按应用分流生效。
          </span>
          <button
            type="button"
            className="sx-btn-sm text-xs"
            onClick={() =>
              void patchSettings({ proxyMode: 'rule' })
                .then(() => {
                  invalidateEgressCache(['auto', 'proxy'])
                  invalidateExitMatrixCache()
                  return refreshProxies()
                })
                .catch(() => undefined)
            }
          >
            切换为规则模式
          </button>
        </div>
      )}

      {/* Clash App Proxy Global Mode + TUN Integration + Live Preview */}
      <div className="sx-card p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <ToggleSwitch
              checked={splitEnabled}
              ariaLabel="启用应用分流"
              testId="app-split-enabled-toggle"
              onChange={(checked) =>
                void patchSettings({ appSplitEnabled: checked })
                  .then(() => {
                    invalidateRulesRuntimeCache()
                    invalidateEgressCache(['auto', 'proxy'])
                    invalidateExitMatrixCache()
                  })
                  .catch(() => undefined)
              }
            />
            <div>
              <div className="text-sm font-semibold text-[var(--ink)]">应用分流模式</div>
              <div className="text-[11px] text-[var(--muted)]">
                自动保留本机回环直连保护，并按需生成 PROCESS-NAME / PROCESS-PATH 规则
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="w-44">
              <CSelect
                value={defaultProxyGroup}
                options={groupOptions}
                ariaLabel="默认代理组"
                onChange={(val) =>
                  void patchSettings({ appDefaultProxyGroup: val })
                    .then(() => invalidateRulesRuntimeCache())
                    .catch(() => undefined)
                }
              />
            </div>
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg border bg-[var(--surface-2)] text-xs">
              <span>TUN 集成</span>
              <ToggleSwitch
                checked={tunIntegration}
                ariaLabel="同步写入 TUN 进程列表"
                onChange={(checked) =>
                  void patchSettings({ appTunIntegration: checked })
                    .then(() => invalidateRulesRuntimeCache())
                    .catch(() => undefined)
                }
              />
            </div>
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => setShowPreview((v) => !v)}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>{showPreview ? '收起规则预览' : '注入规则预览'}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {(
            [
              {
                id: 'auto',
                title: '自动模式（按规则覆写）',
                desc: '其余流量按订阅规则分流，仅对已配置的应用执行代理 / 直连 / 拦截覆写'
              },
              {
                id: 'whitelist',
                title: '白名单模式（仅所选走代理）',
                desc: '仅列表中启用的应用走代理出站，其余所有应用和未知流量统一兜底直连'
              },
              {
                id: 'blacklist',
                title: '黑名单模式（所选强制直连）',
                desc: '列表中勾选的应用强制走 DIRECT 直连，未勾选的应用正常按订阅规则分流'
              }
            ] as const
          ).map((modeOpt) => {
            const active = splitMode === modeOpt.id
            return (
              <button
                key={modeOpt.id}
                type="button"
                data-testid={`split-mode-${modeOpt.id}`}
                onClick={() =>
                  void patchSettings({ appSplitMode: modeOpt.id })
                    .then(() => {
                      invalidateRulesRuntimeCache()
                      invalidateEgressCache(['auto', 'proxy'])
                      invalidateExitMatrixCache()
                    })
                    .catch(() => undefined)
                }
                className={`h-full flex flex-col justify-start text-left p-3 rounded-[var(--radius)] border transition-colors cursor-pointer ${
                  active
                    ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--ink)]'
                    : 'bg-[var(--surface-2)] hover:bg-[var(--soft)] text-[var(--ink)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{modeOpt.title}</span>
                  {active && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand)] text-[var(--brand-ink)]">
                      当前
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[var(--muted)] mt-1 leading-relaxed">
                  {modeOpt.desc}
                </div>
              </button>
            )
          })}
        </div>

        {showPreview && (
          <div className="sx-card-subtle p-3 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
              <span>runtime-config.yaml 顶部实际注入预览（{previewLines.length} 条）</span>
              <button
                type="button"
                className="sx-btn py-0.5 px-2 text-[11px]"
                onClick={() => void refreshInjectedPreview()}
              >
                <RefreshCw className="w-3 h-3" />
                <span>刷新预览</span>
              </button>
            </div>
            {previewLines.length === 0 ? (
              <div className="text-xs text-[var(--muted)] font-mono">
                当前未注入额外进程分流规则
              </div>
            ) : (
              <div className="max-h-40 overflow-y-auto font-mono text-[11px] space-y-0.5 text-[var(--ink-2)]">
                {previewLines.map((line, i) => (
                  <div key={i} className="break-all">
                    {line}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Drag & Drop Quick Add Strip */}
      <div
        data-testid="app-dropzone"
        className={`sx-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 border-dashed transition-colors ${
          dragHover
            ? 'border-[var(--brand)] bg-[var(--brand-soft)]'
            : 'border-[var(--line-strong)]'
        }`}
      >
        <div className="flex items-center gap-2.5 text-xs text-[var(--ink-2)]">
          <UploadCloud
            className={`w-4 h-4 shrink-0 ${dragHover ? 'text-[var(--brand)]' : 'text-[var(--muted)]'}`}
          />
          <span>
            {dragHover
              ? '松手即可识别该程序主路径与图标，并打开分流规则表单'
              : '支持将 .exe / .lnk 快捷方式直接拖入窗口快速建规'}
          </span>
        </div>
        <button
          type="button"
          className="sx-btn text-xs py-1"
          onClick={() => void handlePickLocalExeOrLnk()}
        >
          <FileUp className="w-3.5 h-3.5" />
          <span>选择本地可执行文件</span>
        </button>
      </div>

      {/* Full Scrollable App & Rules Workbench (Zero 30-item truncation!) */}
      <div className="sx-card p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 flex-1 min-w-[240px]">
            <div className="relative flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                data-page-search="true"
                className="sx-input pl-8"
                placeholder="搜索已配规则、已安装应用、进程名或路径..."
                value={catalogQuery}
                onChange={(e) => setCatalogQuery(e.target.value)}
              />
            </div>
            <span className="text-xs text-[var(--muted)] num shrink-0">
              共 {visibleRows.length} 个应用 · 已配 {appRules.length} 条
            </span>
          </div>

          <div className="flex flex-col items-end gap-1.5 shrink-0">
            <button
              type="button"
              className="sx-btn text-xs"
              disabled={scanning}
              onClick={() => void loadPickerData()}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              <span>刷新应用</span>
            </button>

            {/* Routa-style List / Card View Switcher + Sort below Refresh */}
            <div className="flex items-center gap-2">
              <div className="w-[144px]">
                <CSelect
                  value={sortBy}
                  ariaLabel="应用列表排序"
                  options={[
                    { value: 'default', label: '默认顺序' },
                    { value: 'hits', label: '命中次数优先' },
                    { value: 'running', label: '运行中优先' }
                  ]}
                  onChange={(v) => setSortBy(v as 'default' | 'hits' | 'running')}
                />
              </div>
              <SegmentedTabs<ViewMode>
                size="xs"
                role="group"
                ariaLabel="视图排版"
                value={viewMode}
                onChange={setViewMode}
                options={[
                  { value: 'list', label: '列表', icon: List, ariaLabel: '列表视图' },
                  { value: 'card', label: '卡片', icon: LayoutGrid, ariaLabel: '卡片视图' }
                ]}
              />
            </div>
          </div>
        </div>

        {/* Category Filter Pills (Clash App Proxy style) */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'browser', label: '浏览器' },
              { id: 'dev', label: '开发工具' },
              { id: 'chat', label: '聊天' },
              { id: 'game', label: '游戏' },
              { id: 'media', label: '媒体' },
              { id: 'running', label: '运行中' }
            ] as const
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              aria-pressed={categoryFilter === pill.id}
              onClick={() => setCategoryFilter(pill.id)}
              className={`px-2.5 py-1 rounded-full text-xs border cursor-pointer transition-colors ${
                categoryFilter === pill.id
                  ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-transparent font-medium'
                  : 'bg-[var(--surface-2)] hover:bg-[var(--soft)] text-[var(--ink-2)]'
              }`}
            >
              {pill.label}
            </button>
          ))}

          <span className="h-4 w-px bg-[var(--line)] mx-1" />

          <button
            type="button"
            aria-pressed={configuredOnly}
            onClick={() => setConfiguredOnly((v) => !v)}
            className={`px-2.5 py-1 rounded-full text-xs border cursor-pointer transition-colors ${
              configuredOnly
                ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] border-[var(--brand-line)] font-medium'
                : 'bg-[var(--surface-2)] hover:bg-[var(--soft)] text-[var(--ink-2)]'
            }`}
          >
            仅显示已配置
          </button>
        </div>

        {/* Stale Route Target Health Banner */}
        {staleHealthByRuleId.size > 0 && (
          <div className="px-3.5 py-2.5 rounded-[var(--radius)] bg-[var(--amber-bg)] text-[var(--amber-ink)] border border-[var(--amber)]/35 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                检测到 <strong className="num">{staleHealthByRuleId.size}</strong> 条已启用应用规则的目标节点、策略组或链式代理在当前订阅中已失效
              </span>
            </div>
            {firstStaleRule && (
              <button
                type="button"
                className="sx-btn text-xs bg-[var(--surface)] text-[var(--amber-ink)] border-[var(--amber)]/40"
                onClick={() => void openEditModal(firstStaleRule)}
              >
                修复首个失效规则
              </button>
            )}
          </div>
        )}

        {/* Full Uncapped Scrollable List / Cards */}
        {visibleRows.length === 0 ? (
          <div className="py-10 text-center text-sm text-[var(--muted)]">
            {scanning ? '正在扫描已安装应用与运行中进程...' : '没有匹配的应用或规则，可点击右上角「新建应用规则」'}
          </div>
        ) : (
          <div
            data-testid="app-catalog-container"
            className={
              viewMode === 'card'
                ? 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 max-h-[min(65vh,760px)] overflow-y-auto pr-1'
                : 'space-y-2 max-h-[min(65vh,760px)] overflow-y-auto pr-1'
            }
          >
            {visibleRows.map((row) => {
              const policy = getPolicyFromRule(row.rule)
              const { label: catLabel } = categoryMeta(row.category)
              const rule = row.rule

              return (
                <div
                  key={row.key}
                  style={{ contentVisibility: 'auto', containIntrinsicSize: '68px' }}
                  className={`sx-card-subtle h-full px-3.5 py-3 flex ${
                    viewMode === 'card'
                      ? 'flex-col justify-between gap-2.5'
                      : 'flex-wrap items-center justify-between gap-3'
                  }`}
                >
                  <div className="min-w-0 flex-1 flex items-center gap-3">
                    <AppIconThumb
                      iconDataUrl={row.iconDataUrl}
                      fallbackName={row.displayName}
                      sizeClass="w-9 h-9"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-sm text-[var(--ink)] truncate">
                          {row.displayName}
                        </span>
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--surface)] text-[var(--muted)] font-mono">
                          {row.processName}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface)] text-[var(--muted)]">
                          {catLabel}
                        </span>
                        {row.isRunning && (
                          <span
                            title={row.pids[0] ? `PID ${row.pids[0]}` : '运行中'}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--green-bg)] text-[var(--green-ink)] num"
                          >
                            运行中{row.pids[0] ? ` #${row.pids[0]}` : ''}
                          </span>
                        )}
                        {row.parentName &&
                          row.parentName.toLowerCase() !== row.processName.toLowerCase() &&
                          !isGenericParentProcess(row.parentName) && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--ink-2)] font-mono">
                              父进程: {row.parentName}
                            </span>
                          )}
                        {rule?.includeChildren && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)]">
                            子进程继承
                          </span>
                        )}
                        {rule?.cmdlinePattern && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--amber-bg)] text-[var(--amber-ink)] font-mono">
                            cmd: {rule.cmdlinePattern}
                            {isRuleInject ? '（规则注入模式不匹配命令行）' : ''}
                          </span>
                        )}
                        {rule && ((rule.uploadLimitKbps ?? 0) > 0 || (rule.downloadLimitKbps ?? 0) > 0) && (
                          <span
                            data-testid={`app-rate-badge-${rule.id}`}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-mono num"
                          >
                            限速
                            {(rule.uploadLimitKbps ?? 0) > 0 ? ` ↑${rule.uploadLimitKbps}KB/s` : ''}
                            {(rule.downloadLimitKbps ?? 0) > 0 ? ` ↓${rule.downloadLimitKbps}KB/s` : ''}
                          </span>
                        )}
                        {rule && rule.verifiedHits > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--green-bg)] text-[var(--green-ink)] num">
                            命中 {rule.verifiedHits} 次
                          </span>
                        )}
                        {rule && staleHealthByRuleId.has(rule.id) && (
                          <span
                            title={staleHealthByRuleId.get(rule.id)}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--amber-bg)] text-[var(--amber-ink)] font-medium inline-flex items-center gap-1"
                          >
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>目标已失效</span>
                          </span>
                        )}
                      </div>

                      <div className="text-xs text-[var(--muted)] mt-1 flex flex-wrap items-center gap-2">
                        {rule ? (
                          <span className="text-[var(--brand-text)] font-medium">
                            {splitMode === 'blacklist' && rule.enabled
                              ? '出口：黑名单强制直连 (DIRECT)'
                              : `出口：${formatRouteTargetSummary(rule.target, chains)}`}
                          </span>
                        ) : (
                          <span>默认：{splitMode === 'whitelist' ? '直连 (未加白名单)' : '走订阅规则'}</span>
                        )}
                        {rule?.lastExitIp && (
                          <span className="font-mono text-[11px] text-[var(--ink-2)]">
                            · 出口 IP {rule.lastExitIp}
                          </span>
                        )}
                        {row.exePath && (
                          <span className="truncate max-w-[340px] opacity-75 font-mono text-[11px]">
                            · {row.exePath}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Policy Actions & Edit/Delete */}
                  <div
                    className={`flex flex-wrap items-center gap-2 shrink-0 ${
                      viewMode === 'card' ? 'w-full justify-end' : ''
                    }`}
                  >
                    {splitMode === 'auto' ? (
                      <div className={viewMode === 'card' ? 'w-full' : ''}>
                      <SegmentedTabs<QuickPolicy>
                        size="xs"
                        fullWidth={viewMode === 'card'}
                        role="group"
                        ariaLabel={`${row.displayName} 分流策略`}
                        value={policy}
                        onChange={(next) => void handleQuickPolicy(row, next)}
                        options={[
                          { value: 'rule', label: '走规则' },
                          { value: 'proxy', label: '强制代理' },
                          { value: 'direct', label: '强制直连' },
                          { value: 'reject', label: '拦截' }
                        ]}
                      />
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 text-xs px-2 py-1 rounded-lg bg-[var(--surface)] border">
                        <span>{splitMode === 'whitelist' ? '通过代理' : '强制直连'}</span>
                        <ToggleSwitch
                          checked={
                            splitMode === 'whitelist'
                              ? Boolean(rule?.enabled && policy !== 'direct' && policy !== 'reject')
                              : Boolean(rule?.enabled)
                          }
                          ariaLabel={`${row.displayName} ${splitMode === 'whitelist' ? '通过代理' : '强制直连'}`}
                          onChange={(checked) => void handleModeToggleSwitch(row, checked)}
                        />
                      </div>
                    )}

                    {(rule || row.isRunning) && (
                      <button
                        type="button"
                        className="px-2 py-1 rounded-full text-[11px] border border-[var(--line)] bg-[var(--surface)] hover:border-[var(--brand)] hover:text-[var(--brand-text)] cursor-pointer transition-colors"
                        aria-label={`查看 ${row.displayName} 实时连接`}
                        onClick={() => navigateWithFilter('connections', row.processName)}
                        title="在实时连接中过滤此进程"
                      >
                        连接
                      </button>
                    )}
                    {rule && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            void api
                              .saveAppRule({ ...rule, enabled: !rule.enabled })
                              .then(() => {
                                invalidateRulesRuntimeCache()
                                clearCachedTelemetry()
                                invalidateEgressCache(['auto', 'proxy'])
                                invalidateExitMatrixCache()
                                return refreshRulesAndChains()
                              })
                              .catch((e) => notify('err', String(e)))
                          }
                          className={`px-2 py-1 rounded-full text-[11px] font-medium border-0 cursor-pointer ${
                            rule.enabled
                              ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                              : 'bg-[var(--surface)] text-[var(--muted)]'
                          }`}
                        >
                          {rule.enabled ? '启用中' : '已停用'}
                        </button>
                        <button
                          type="button"
                          className="w-7 h-7 rounded-lg inline-flex items-center justify-center border-0 bg-transparent text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                          aria-label={`编辑规则 ${rule.name}`}
                          onClick={() => void openEditModal(rule)}
                          title="编辑规则"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        {staleHealthByRuleId.has(rule.id) && (
                          <button
                            type="button"
                            className="px-2 py-1 rounded-full text-[11px] font-medium bg-[var(--amber-bg)] text-[var(--amber-ink)] border border-[var(--amber)]/35 cursor-pointer"
                            onClick={() => void openEditModal(rule)}
                          >
                            修复目标
                          </button>
                        )}
                        <button
                          type="button"
                          className="w-7 h-7 rounded-lg inline-flex items-center justify-center border-0 bg-transparent text-[var(--muted)] hover:text-[var(--red-ink)] hover:bg-[var(--red-bg)] cursor-pointer transition-colors"
                          aria-label={`删除规则 ${rule.name}`}
                          onClick={() => setDeleteConfirmRule(rule)}
                          title="删除规则"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    {!rule && (
                      <button
                        type="button"
                        className="w-7 h-7 rounded-lg inline-flex items-center justify-center border-0 bg-transparent text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                        aria-label={`高级配置 ${row.displayName}`}
                        onClick={() => {
                          resetRuleModalForm({
                            ruleName: row.displayName,
                            matchKind: row.exePath ? 'exePath' : 'processName',
                            matchValue: row.processName,
                            exePath: row.exePath ?? '',
                            iconDataUrl: row.iconDataUrl,
                            selectedProcPid: row.pids[0] ?? null,
                            pickerTab: 'manual'
                          })
                          setModalOpen(true)
                        }}
                        title="高级配置该应用"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Add/Edit App Rule Modal */}
      <Modal
        open={modalOpen}
        title={editingRule ? '编辑应用分流规则' : '新建应用分流规则'}
        subtitle="覆盖注册表、开始菜单快捷方式、商店应用与运行中进程，完整滚动列表无需截断"
        onClose={closeRuleModal}
        footer={
          <>
            <button type="button" className="sx-btn" onClick={closeRuleModal}>
              {editingRule && autoSaveState === 'saved' ? '关闭' : '取消'}
            </button>
            <button type="button" className="sx-btn sx-btn-primary" onClick={() => void handleSaveRule()}>
              保存并热重载
            </button>
          </>
        }
      >
        <div className="space-y-4">
          {/* App Picker Tabs */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SegmentedTabs<'installed' | 'running' | 'manual'>
                size="xs"
                role="group"
                ariaLabel="应用来源选择"
                value={pickerTab}
                onChange={setPickerTab}
                options={[
                  { value: 'installed', label: `已安装应用 (${installedApps.length})`, icon: AppWindow },
                  { value: 'running', label: `运行中进程 (${runningProcs.length})`, icon: Cpu },
                  { value: 'manual', label: '手动 / .exe / .lnk', icon: FileUp }
                ]}
              />

              {pickerTab !== 'manual' && (
                <button type="button" className="sx-btn text-xs py-1" onClick={() => void loadPickerData()}>
                  {scanning ? '扫描中...' : '重新扫描'}
                </button>
              )}
            </div>

            {pickerTab !== 'manual' && (
              <>
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    className="sx-input pl-8"
                    placeholder={
                      pickerTab === 'installed'
                        ? '搜索已安装应用名称、路径、来源或发行商...'
                        : '搜索运行中进程名、PID、命令行...'
                    }
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>

                {/* Complete Scrollable Picker List (NO 30-item truncation!) */}
                <div className="sx-card-subtle p-1.5 space-y-1 max-h-64 overflow-y-auto">
                  {pickerTab === 'installed'
                    ? filteredApps.map((app) => {
                        const isSelected =
                          exePath.trim().toLowerCase() === app.exePath.trim().toLowerCase()
                        return (
                          <button
                            key={app.id + app.exePath}
                            type="button"
                            style={{ contentVisibility: 'auto', containIntrinsicSize: '48px' }}
                            onClick={() => selectInstalledApp(app)}
                            data-selected={isSelected ? 'true' : 'false'}
                            className={`w-full text-left px-3 py-2 rounded-lg border-0 cursor-pointer flex items-center justify-between gap-2.5 ${
                              isSelected
                                ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                                : 'bg-transparent hover:bg-[var(--soft)] text-[var(--ink)]'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2.5">
                              <AppIconThumb iconDataUrl={app.iconDataUrl} sizeClass="w-7 h-7" />
                              <div className="min-w-0">
                                <div className="text-xs font-semibold truncate">{app.name}</div>
                                <div className="text-[11px] text-[var(--muted)] truncate font-mono">
                                  {app.exePath}
                                </div>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface)] text-[var(--muted)]">
                                {formatAppSourceLabel(app.source)}
                              </span>
                              {app.publisher && (
                                <span className="text-[10px] text-[var(--muted)] max-w-[110px] truncate">
                                  {app.publisher}
                                </span>
                              )}
                            </div>
                          </button>
                        )
                      })
                    : filteredProcs.map((proc) => {
                        const isSelected = selectedProcPid === proc.pid
                        return (
                          <button
                            key={proc.pid}
                            type="button"
                            style={{ contentVisibility: 'auto', containIntrinsicSize: '44px' }}
                            onClick={() => selectRunningProc(proc)}
                            data-pid={proc.pid}
                            data-selected={isSelected ? 'true' : 'false'}
                            aria-pressed={isSelected}
                            className={`w-full text-left px-3 py-2 rounded-lg border-0 cursor-pointer flex items-center justify-between gap-2 ${
                              isSelected
                                ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                                : 'bg-transparent hover:bg-[var(--soft)] text-[var(--ink)]'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2.5">
                              <AppIconThumb
                                iconDataUrl={proc.iconDataUrl ?? null}
                                fallbackName={proc.name}
                                sizeClass="w-7 h-7"
                              />
                              <div className="min-w-0">
                                <div className="text-xs font-semibold truncate flex flex-wrap items-center gap-1.5">
                                  <span>{proc.name}</span>
                                  <span className="text-[10px] text-[var(--muted)] num">
                                    PID {proc.pid}
                                  </span>
                                  {proc.parentName &&
                                    proc.parentName.toLowerCase() !== proc.name.toLowerCase() &&
                                    !isGenericParentProcess(proc.parentName) && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface)] text-[var(--ink-2)] font-mono">
                                        父进程: {proc.parentName}
                                      </span>
                                    )}
                                </div>
                                <div className="text-[11px] text-[var(--muted)] truncate font-mono">
                                  {proc.cmdline || proc.exePath || '系统进程'}
                                </div>
                              </div>
                            </div>
                            {isSelected && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface)] text-[var(--brand-text)] font-medium shrink-0">
                                已选 PID
                              </span>
                            )}
                          </button>
                        )
                      })}
                </div>
              </>
            )}

            {pickerTab === 'manual' && (
              <div
                className={`sx-card-subtle p-3 flex items-center justify-between gap-3 border border-dashed transition-colors ${
                  dragHover ? 'border-[var(--brand)] bg-[var(--brand-soft)]' : 'border-[var(--line-strong)]'
                }`}
              >
                <div className="text-xs text-[var(--muted)]">
                  可浏览或直接将 <code className="font-mono">.exe</code> /{' '}
                  <code className="font-mono">.lnk</code> 文件拖入本窗口（自动原生解析真实目标并提取应用图标）。
                </div>
                <button
                  type="button"
                  className="sx-btn text-xs shrink-0"
                  onClick={() => void handlePickLocalExeOrLnk()}
                >
                  浏览文件
                </button>
              </div>
            )}
          </div>

          {/* Rule Name & Process Fields */}
          <div className="flex items-center gap-3 sx-card-subtle px-3 py-2">
            <AppIconThumb iconDataUrl={iconDataUrl} sizeClass="w-9 h-9" />
            <div className="min-w-0 flex-1 text-xs">
              <div className="font-medium text-[var(--ink)] truncate">
                {ruleName.trim() || '未选择应用'}
              </div>
              <div className="text-[11px] text-[var(--muted)] truncate font-mono">
                {exePath.trim() || matchValue.trim() || '等待选择应用或拖入 .exe / .lnk'}
              </div>
            </div>
            {editingRule && (
              <div className="text-[11px] text-[var(--muted)] shrink-0 num">
                {editingRule.enabled ? '状态: 启用' : '状态: 停用'} · 命中 {editingRule.verifiedHits} 次
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] text-[var(--muted)] mb-1">规则显示名称</label>
              <input
                type="text"
                className="sx-input"
                placeholder="例如：Google Antigravity"
                value={ruleName}
                onChange={(e) => {
                  setRuleName(e.target.value)
                  markManualDirty()
                }}
              />
            </div>
            <div>
              <label className="block text-[11px] text-[var(--muted)] mb-1">进程名（PROCESS-NAME）</label>
              <input
                type="text"
                className="sx-input font-mono"
                placeholder="例如：Antigravity.exe"
                value={matchValue}
                onChange={(e) => {
                  setMatchValue(e.target.value)
                  setSelectedProcPid(null)
                  markManualDirty()
                }}
              />
            </div>
            <div className="md:col-span-2">
              <label className="block text-[11px] text-[var(--muted)] mb-1">
                完整程序路径（PROCESS-PATH，优先于进程名匹配）
              </label>
              <input
                type="text"
                className="sx-input font-mono"
                placeholder="可选，留空则按进程名匹配"
                value={exePath}
                onChange={(e) => {
                  setExePath(e.target.value)
                  setSelectedProcPid(null)
                  markManualDirty()
                }}
              />
            </div>
          </div>

          {/* Two-Stage Cascade Route Picker */}
          <div className="sx-card-subtle p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <div className="text-xs font-semibold text-[var(--ink)]">
                目标代理线路（先选代理组 → 再选组内节点）
              </div>
              {editingRule && autoSaveState !== 'idle' && (
                <span
                  data-testid="app-rule-autosave-badge"
                  className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                    autoSaveState === 'saving'
                      ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                      : autoSaveState === 'saved'
                        ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                        : autoSaveState === 'dirty'
                          ? 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                          : 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                  }`}
                >
                  {autoSaveState === 'saving'
                    ? '自动保存中...'
                    : autoSaveState === 'saved'
                      ? '已自动保存并热重载'
                      : autoSaveState === 'dirty'
                        ? '有未保存的文本或限速修改'
                        : '自动保存失败'}
                </span>
              )}
            </div>
            <CascadeRoutePicker
              value={target}
              onChange={(nextTarget) => {
                setTarget(nextTarget)
                const nextKill = nextTarget.kind === 'direct' ? false : killSwitch
                if (nextTarget.kind === 'direct') {
                  setKillSwitch(false)
                }
                if (editingRuleRef.current) {
                  enqueueAutoSave({ target: nextTarget, killSwitch: nextKill })
                }
              }}
              proxies={proxies}
              chains={chains}
            />
          </div>

          {/* Antlane Core Protection & Collapsible Advanced Network Options */}
          <div className="space-y-2.5">
            <div className="sx-card-subtle p-3 space-y-2.5">
              <div className="text-xs font-semibold text-[var(--ink)]">核心保护</div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs">
                  <Cpu className="w-4 h-4 text-[var(--brand)] shrink-0 mt-0.5" />
                  <div>
                    <div className="font-medium text-[var(--ink)]">覆盖子进程与衍生工具</div>
                    <div className="text-[11px] text-[var(--muted)]">
                      自动接管该应用拉起的 CLI、脚本或辅助子进程
                    </div>
                  </div>
                </div>
                <ToggleSwitch
                  checked={includeChildren}
                  onChange={(next) => {
                    setIncludeChildren(next)
                    if (editingRuleRef.current) {
                      enqueueAutoSave({ includeChildren: next })
                    }
                  }}
                  ariaLabel="覆盖子进程与衍生工具"
                  testId="include-children-toggle"
                />
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--line)]">
                <div className="flex items-start gap-2.5 text-xs">
                  <ShieldAlert className="w-4 h-4 text-[var(--green-ink)] shrink-0 mt-0.5" />
                  <div>
                    <div className="font-medium text-[var(--ink)]">
                      阻断降级保护（需开启 TUN 严格路由）
                    </div>
                    <div className="text-[11px] text-[var(--muted)]">
                      {tunStrictAvailable
                        ? '已启用 TUN，可配合严格路由防止直连泄漏'
                        : '当前未启用 TUN，切换为「按需 TUN」或开启 TUN 后生效'}
                    </div>
                  </div>
                </div>
                <ToggleSwitch
                  checked={activeKillSwitch}
                  disabled={target.kind === 'direct' || !tunStrictAvailable}
                  onChange={(next) => {
                    setKillSwitch(next)
                    if (editingRuleRef.current) {
                      enqueueAutoSave({ killSwitch: next })
                    }
                  }}
                  ariaLabel="阻断降级保护"
                  testId="kill-switch-toggle"
                />
              </div>
            </div>

            {target.kind !== 'direct' && target.kind !== 'reject' && (
              <div className="sx-card-subtle overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowAdvancedNet((v) => !v)}
                  className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-xs bg-transparent border-0 cursor-pointer text-[var(--ink)] hover:bg-[var(--soft)]"
                >
                  <span className="flex items-center gap-2 font-medium">
                    {showAdvancedNet ? (
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--muted)]" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-[var(--muted)]" />
                    )}
                    <span>高级网络选项 · QUIC / Tailscale / 局域网直连</span>
                  </span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-[var(--surface)] text-[var(--muted)]">
                    {activeAdvancedCount > 0 ? `已定制 ${activeAdvancedCount} 项` : '默认'}
                  </span>
                </button>

                {showAdvancedNet && (
                  <div className="px-3 pb-3 pt-1 space-y-2.5 border-t border-[var(--line)]">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-start gap-2.5 text-xs">
                        <Zap className="w-4 h-4 text-[var(--amber-ink)] shrink-0 mt-0.5" />
                        <div>
                          <div className="font-medium text-[var(--ink)]">允许 QUIC / HTTP3 流量</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            关闭时将拦截 UDP/443 以强制降级为 TCP 提高分流稳定度
                          </div>
                        </div>
                      </div>
                      <ToggleSwitch
                        checked={allowQuic}
                        onChange={(next) => {
                          setAllowQuic(next)
                          if (editingRuleRef.current) {
                            enqueueAutoSave({ allowQuic: next })
                          }
                        }}
                        ariaLabel="允许 QUIC HTTP3 流量"
                        testId="allow-quic-toggle"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--line)]">
                      <div className="flex items-start gap-2.5 text-xs">
                        <Network className="w-4 h-4 text-[var(--brand)] shrink-0 mt-0.5" />
                        <div>
                          <div className="font-medium text-[var(--ink)]">Tailscale / 虚拟局域网直连</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            发往 100.64.0.0/10 的虚拟组网流量直连，53/853 DNS 端口仍受控
                          </div>
                        </div>
                      </div>
                      <ToggleSwitch
                        checked={bypassTailscale}
                        onChange={(next) => {
                          setBypassTailscale(next)
                          if (editingRuleRef.current) {
                            enqueueAutoSave({ bypassTailscale: next })
                          }
                        }}
                        ariaLabel="Tailscale 虚拟局域网直连"
                        testId="bypass-tailscale-toggle"
                      />
                    </div>

                    <div className="space-y-2 pt-2 border-t border-[var(--line)]">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-start gap-2.5 text-xs">
                          <Globe className="w-4 h-4 text-[var(--muted)] shrink-0 mt-0.5" />
                          <div>
                            <div className="font-medium text-[var(--ink)]">局域网自定义目标直连</div>
                            <div className="text-[11px] text-[var(--muted)]">
                              发往内网白名单网段/NAS（192.168.x.x / 10.x.x.x）的流量直连不经代理
                            </div>
                          </div>
                        </div>
                        <ToggleSwitch
                          checked={bypassLanDirect}
                          onChange={(next) => {
                            setBypassLanDirect(next)
                            if (editingRuleRef.current) {
                              enqueueAutoSave({ bypassLanDirect: next })
                            }
                          }}
                          ariaLabel="局域网自定义目标直连"
                          testId="bypass-lan-toggle"
                        />
                      </div>

                      {bypassLanDirect && (
                        <div>
                          <label className="block text-[11px] text-[var(--muted)] mb-1">
                            内网白名单网段（每行一个，仅允许私有 IP/CIDR）
                          </label>
                          <textarea
                            rows={2}
                            className="sx-input font-mono text-xs"
                            placeholder="192.168.10.0/24"
                            value={lanTargetsDraft}
                            onChange={(e) => {
                              setLanTargetsDraft(e.target.value)
                              markManualDirty()
                            }}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div>
              <input
                type="text"
                className="sx-input font-mono text-xs"
                placeholder="命令行关键词过滤（如 codex-mcp）"
                value={cmdlinePattern}
                onChange={(e) => {
                  setCmdlinePattern(e.target.value)
                  markManualDirty()
                }}
              />
            </div>

            <div className="sx-card-subtle p-3 space-y-2.5">
              <div className="text-xs font-semibold text-[var(--ink)]">
                应用总带宽限速（共享令牌桶 · 留空或 0 为不限速）
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="space-y-1.5">
                  <label className="text-[var(--muted)] block">上行总限速 (KB/s)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="上行总限速 KB/s"
                    className="sx-input font-mono text-xs"
                    placeholder="不限速"
                    value={uploadLimitDraft}
                    onChange={(e) => {
                      setUploadLimitDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 9))
                      markManualDirty()
                    }}
                  />
                  <div className="flex flex-wrap gap-1">
                    {[
                      { label: '不限速', val: '' },
                      { label: '512K', val: '512' },
                      { label: '1M', val: '1024' },
                      { label: '2M', val: '2048' },
                      { label: '5M', val: '5120' },
                      { label: '10M', val: '10240' }
                    ].map((p) => {
                      const activeChip =
                        p.val === ''
                          ? uploadLimitDraft === '' || uploadLimitDraft === '0'
                          : uploadLimitDraft === p.val
                      return (
                      <button
                        key={`up-${p.label}`}
                        type="button"
                        onClick={() => {
                          setUploadLimitDraft(p.val)
                          markManualDirty()
                        }}
                        className={`px-2 py-0.5 rounded-full text-[10px] border cursor-pointer ${
                          activeChip
                            ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-[var(--brand)]'
                            : 'bg-[var(--surface)] text-[var(--ink-2)] border-[var(--line)]'
                        }`}
                      >
                        {p.label}
                      </button>
                      )
                    })}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label className="text-[var(--muted)] block">下行总限速 (KB/s)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="下行总限速 KB/s"
                    className="sx-input font-mono text-xs"
                    placeholder="不限速"
                    value={downloadLimitDraft}
                    onChange={(e) => {
                      setDownloadLimitDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 9))
                      markManualDirty()
                    }}
                  />
                  <div className="flex flex-wrap gap-1">
                    {[
                      { label: '不限速', val: '' },
                      { label: '512K', val: '512' },
                      { label: '1M', val: '1024' },
                      { label: '2M', val: '2048' },
                      { label: '5M', val: '5120' },
                      { label: '10M', val: '10240' }
                    ].map((p) => {
                      const activeChip =
                        p.val === ''
                          ? downloadLimitDraft === '' || downloadLimitDraft === '0'
                          : downloadLimitDraft === p.val
                      return (
                      <button
                        key={`down-${p.label}`}
                        type="button"
                        onClick={() => {
                          setDownloadLimitDraft(p.val)
                          markManualDirty()
                        }}
                        className={`px-2 py-0.5 rounded-full text-[10px] border cursor-pointer ${
                          activeChip
                            ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-[var(--brand)]'
                            : 'bg-[var(--surface)] text-[var(--ink-2)] border-[var(--line)]'
                        }`}
                      >
                        {p.label}
                      </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            </div>

            {showRuleInjectBoundaryHint && (
              <div
                data-testid="rule-inject-boundary-hint"
                className="px-3 py-2.5 rounded-[var(--radius)] bg-[var(--amber-bg)] text-[var(--amber-ink)] text-xs space-y-1 border border-[var(--amber)]/30"
              >
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>当前为「规则置顶注入 (RuleInject)」模式 · 作用域边界提示</span>
                </div>
                {cmdlinePattern.trim().length > 0 && (
                  <div>
                    • 命令行过滤（<span className="font-mono">{cmdlinePattern.trim()}</span>）在 RuleInject 模式下不会生效：Mihomo 原生 PROCESS-* 规则仅识别可执行文件名/路径，仅保留该字段供未来驱动后端使用。
                  </div>
                )}
                {includeChildren && (
                  <div>
                    • 子进程继承在 RuleInject 模式下仅匹配同进程名或同路径的连接；跨二进制子进程可切换按需 TUN 或在列表中按需勾选关联进程。
                  </div>
                )}
                {activeKillSwitch && (
                  <div>
                    • 内核底层 Kill Switch 仅在按需 TUN 模式下提供系统级阻断兜底。
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(deleteConfirmRule)}
        title="确认删除应用分流规则"
        subtitle={deleteConfirmRule ? `${deleteConfirmRule.name}（${deleteConfirmRule.matchValue}）` : undefined}
        onClose={() => setDeleteConfirmRule(null)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setDeleteConfirmRule(null)}>
              取消
            </button>
            <button
              type="button"
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90"
              onClick={() => {
                if (!deleteConfirmRule) return
                const id = deleteConfirmRule.id
                setDeleteConfirmRule(null)
                void handleDeleteRule(id)
              }}
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)] leading-relaxed">
          删除后该应用将恢复遵循默认分流模式或订阅规则，并同步热重载生效。确认删除吗？
        </p>
      </Modal>
    </div>
  )
}
