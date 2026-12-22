import {
  ArrowDown,
  ArrowUp,
  Check,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  FileCode2,
  GripVertical,
  Link2,
  MoreVertical,
  Plus,
  QrCode,
  RefreshCw,
  Trash2
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CodeEditor } from '../components/CodeEditor'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { FlagText } from '../components/FlagIcon'
import { Modal } from '../components/Modal'
import { ModuleCustomizerPopover } from '../components/ModuleCustomizerPopover'
import { OverridesManagerPanel } from '../components/OverridesManagerPanel'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { api, isTauriEnv } from '../services/api'
import { invalidateExitMatrixCache } from '../services/exitMatrixCache'
import { invalidateAllNodeProbeEntries } from '../services/nodeProbeCache'
import { invalidateEgressCache, invalidateRulesRuntimeCache } from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import {
  DEFAULT_ADVANCED_CUSTOMIZATION,
  normalizeAdvancedCustomization,
  type ProfileMeta
} from '../types/sparklex'
import {
  consumePendingDeepLinkUrl,
  normalizeImportUrlInput,
  subscribePendingDeepLink
} from '../utils/deepLink'
import { copyTextWithFallback } from '../utils/clipboard'
import { openExternalUrl } from '../utils/openExternalUrl'
import { encodeQrSvgMatrix } from '../utils/qrSvg'

const UPDATE_INTERVAL_OPTIONS: CSelectOption[] = [
  { value: '6', label: '6 小时' },
  { value: '12', label: '12 小时' },
  { value: '24', label: '1 天' },
  { value: '72', label: '3 天' },
  { value: '168', label: '7 天' }
]

const PROFILE_CARD_FIELD_DEFS = [
  { id: 'name', label: '订阅名称' },
  { id: 'updateBtn', label: '更新按钮' },
  { id: 'deleteBtn', label: '删除按钮' },
  { id: 'moreMenu', label: '更多操作菜单' },
  { id: 'url', label: '订阅链接' },
  { id: 'counts', label: '代理组/节点/链式/规则' },
  { id: 'trafficText', label: '流量数值文本' },
  { id: 'updatedAt', label: '更新时间 / 到期时间' },
  { id: 'progressBar', label: '流量进度条' }
] as const

function formatQuotaBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  return `${(bytes / 1024 ** 4).toFixed(2)} TB`
}

function formatExpiryText(expireTs: number | null): { text: string; expired: boolean } | null {
  if (expireTs === null || expireTs === undefined) return null
  if (expireTs <= 0) return { text: '长期有效', expired: false }
  const d = new Date(expireTs * 1000)
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
  const expired = expireTs * 1000 < Date.now()
  return { text: expired ? `已到期 (${dateStr})` : `到期 ${dateStr}`, expired }
}

function formatRelativeUpdated(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '已更新'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚更新'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function SparkleProfileMeter({
  profile,
  isCurrent,
  showUpdated,
  showTrafficText,
  showUpdatedAt,
  showProgressBar,
  reverseInline = false,
  onToggleDateMode
}: {
  profile: ProfileMeta
  isCurrent: boolean
  showUpdated: boolean
  showTrafficText: boolean
  showUpdatedAt: boolean
  showProgressBar: boolean
  reverseInline?: boolean
  onToggleDateMode: () => void
}) {
  const hasTraffic =
    profile.uploadBytes !== null ||
    profile.downloadBytes !== null ||
    profile.totalBytes !== null
  const expiry = formatExpiryText(profile.expireTs)
  const used = (profile.uploadBytes ?? 0) + (profile.downloadBytes ?? 0)
  const total = profile.totalBytes ?? 0
  if (!showTrafficText && !showUpdatedAt && (!showProgressBar || total <= 0)) return null
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0

  const dateText = showUpdated
    ? formatRelativeUpdated(profile.updatedAt)
    : expiry
      ? expiry.text
      : formatRelativeUpdated(profile.updatedAt)

  const trafficNode = showTrafficText ? (
    <span key="traffic" className="truncate">
      {hasTraffic
        ? total > 0
          ? `流量 ${formatQuotaBytes(used)} / ${formatQuotaBytes(total)} (${pct}%)`
          : `已用流量 ${formatQuotaBytes(used)}`
        : '本地 / 无限流量'}
    </span>
  ) : null

  const dateNode = showUpdatedAt
    ? expiry
      ? (
          <button
            key="date"
            type="button"
            data-reorder-ignore="true"
            onClick={(e) => {
              e.stopPropagation()
              onToggleDateMode()
            }}
            title="点击切换 到期时间 / 更新时间"
            className={`shrink-0 px-2 py-0.5 rounded-md text-[13px] border-0 cursor-pointer transition-colors ${
              isCurrent
                ? 'bg-[var(--brand-ink)]/15 hover:bg-[var(--brand-ink)]/25 text-[var(--brand-ink)]'
                : expiry.expired && !showUpdated
                  ? 'bg-[var(--red-bg)] text-[var(--red-ink)] font-medium'
                  : 'bg-[var(--surface-2)] hover:bg-[var(--soft)] text-[var(--ink-2)]'
            }`}
          >
            {dateText}
          </button>
        )
      : (
          <span
            key="date"
            className={`shrink-0 px-2 py-0.5 rounded-md text-[13px] ${
              isCurrent
                ? 'bg-[var(--brand-ink)]/15 text-[var(--brand-ink)]'
                : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
            }`}
          >
            {dateText}
          </span>
        )
    : null

  return (
    <div className="space-y-2.5 text-[13px] font-medium num">
      {(showTrafficText || showUpdatedAt) && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 ${
            isCurrent ? 'text-[var(--brand-ink)]' : 'text-[var(--ink-2)]'
          }`}
        >
          {reverseInline ? [dateNode, trafficNode] : [trafficNode, dateNode]}
        </div>
      )}

      {/* Enlarged 8px Meter */}
      {showProgressBar && total > 0 && (
        <div
          className={`w-full h-[8px] rounded-full overflow-hidden ${
            isCurrent ? 'bg-white/25' : 'bg-[var(--surface-2)]'
          }`}
        >
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${
              isCurrent
                ? 'bg-white'
                : pct >= 90
                  ? 'bg-[var(--red)]'
                  : pct >= 75
                    ? 'bg-[var(--amber)]'
                    : 'bg-[var(--brand)]'
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
    </div>
  )
}

export function ProfilesPage() {
  const { settings, profiles, patchAdvanced, refreshProfiles, refreshProxies, refreshCore, notify } = useAppStore()
  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )
  const cardFields = adv.profileCardFields
  const fieldSet = useMemo(() => new Set(cardFields), [cardFields])

  // Sticky quick URL import bar state
  const [quickUrl, setQuickUrl] = useState('')
  const [quickName, setQuickName] = useState('')
  const [useProxyFetch, setUseProxyFetch] = useState(false)
  const [quickAutoUpdate, setQuickAutoUpdate] = useState(true)
  const [quickIntervalHours, setQuickIntervalHours] = useState('24')

  // Modal import state
  const [importOpen, setImportOpen] = useState(false)
  const [importMode, setImportMode] = useState<'url' | 'yaml'>('yaml')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [yamlText, setYamlText] = useState('')

  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  busyRef.current = busy
  const [importingQuick, setImportingQuick] = useState(false)
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null)
  const [showUpdatedMap, setShowUpdatedMap] = useState<Record<string, boolean>>({})

  const syncAfterProfileMutation = async () => {
    invalidateRulesRuntimeCache()
    invalidateEgressCache()
    invalidateExitMatrixCache()
    invalidateAllNodeProbeEntries()
    await Promise.all([refreshProfiles(), refreshCore()])
  }

  // Shared pointer reorder hook (CF Monitor-style translucent floating clone + FLIP siblings)
  const profileIds = useMemo(() => profiles.profiles.map((p) => p.id), [profiles.profiles])
  const profileById = useMemo(
    () => new Map(profiles.profiles.map((p) => [p.id, p])),
    [profiles.profiles]
  )
  const commitReorderRef = useRef<(next: string[]) => Promise<void>>(async () => undefined)
  const profileReorder = usePointerReorder<string>({
    groupId: 'profile-cards',
    items: profileIds,
    disabled: busy || profileIds.length < 2,
    slopPx: 4,
    onReorder: (next) => {
      void commitReorderRef.current(next)
    }
  })
  const renderedProfiles = useMemo(() => {
    const ids = profileReorder.previewOrder ?? profileIds
    return ids.map((id) => profileById.get(id)).filter((p): p is ProfileMeta => Boolean(p))
  }, [profileReorder.previewOrder, profileIds, profileById])

  // Editors / modals
  const [editId, setEditId] = useState<string | null>(null)
  const [editYaml, setEditYaml] = useState('')
  const saveEditRef = useRef<() => Promise<void>>(async () => undefined)
  useEffect(() => {
    if (editId === null) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey) return
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (!busyRef.current) void saveEditRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editId])
  const [editInfoTarget, setEditInfoTarget] = useState<ProfileMeta | null>(null)
  const [editInfoName, setEditInfoName] = useState('')
  const [editInfoUrl, setEditInfoUrl] = useState('')
  const [editInfoInterval, setEditInfoInterval] = useState('')
  const [editInfoAutoUpdate, setEditInfoAutoUpdate] = useState(true)
  const [editInfoUseProxy, setEditInfoUseProxy] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ProfileMeta | null>(null)
  const [updatingAll, setUpdatingAll] = useState(false)
  const [qrProfile, setQrProfile] = useState<ProfileMeta | null>(null)

  useEffect(() => {
    const unsubDeepLink = subscribePendingDeepLink(() => {
      const deepUrl = consumePendingDeepLinkUrl()
      if (deepUrl) {
        setQuickUrl(deepUrl)
        notify('info', '已从深链接填入订阅地址，确认后点击导入')
      }
    })
    if (!isTauriEnv()) return unsubDeepLink
    let cancelled = false
    let unlisten: (() => void) | null = null
    void api
      .subscribeDragDrop((ev) => {
        if (ev.type === 'drop') {
          if (cancelled || busyRef.current) return
          const yamlPath = ev.paths.find((fp) => /\.(ya?ml)$/i.test(fp))
          if (!yamlPath) {
            notify('info', '仅支持拖入 .yaml 或 .yml 配置文件')
            return
          }
          busyRef.current = true
          setBusy(true)
          void api
            .importLocalProfileFile(yamlPath)
            .then(async () => {
              await syncAfterProfileMutation()
              if (!cancelled) notify('ok', '已通过拖拽导入本地 YAML 配置')
            })
            .catch((e) => {
              if (!cancelled) notify('err', String(e))
            })
            .finally(() => {
              busyRef.current = false
              if (!cancelled) setBusy(false)
            })
        }
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      unsubDeepLink()
      if (unlisten) unlisten()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [runtimePreview, setRuntimePreview] = useState<string | null>(null)

  const activeMenuRef = useRef<HTMLDivElement | null>(null)
  const activeMenuPanelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!openMenuId) return
    const handleOutside = (e: MouseEvent) => {
      const t = e.target as Node
      if (
        (!activeMenuRef.current || !activeMenuRef.current.contains(t)) &&
        (!activeMenuPanelRef.current || !activeMenuPanelRef.current.contains(t))
      ) {
        setOpenMenuId(null)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') setOpenMenuId(null)
    }
    document.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [openMenuId])

  const qrMatrix = useMemo(() => {
    if (!qrProfile?.url) return null
    return encodeQrSvgMatrix(qrProfile.url)
  }, [qrProfile?.url])

  const handleQuickImportUrl = async () => {
    const trimmedUrl = normalizeImportUrlInput(quickUrl)
    if (!trimmedUrl || busyRef.current) return
    busyRef.current = true
    setImportingQuick(true)
    setBusy(true)
    try {
      await api.importProfileUrl(
        quickName.trim(),
        trimmedUrl,
        useProxyFetch,
        quickAutoUpdate,
        Number(quickIntervalHours) || 24
      )
      await syncAfterProfileMutation()
      setQuickUrl('')
      setQuickName('')
      notify('ok', '远程订阅导入成功（已自动解析标题与流量信息）')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setImportingQuick(false)
      setBusy(false)
    }
  }

  const handlePasteQuickUrl = async () => {
    try {
      const clip = await navigator.clipboard.readText()
      if (clip.trim()) {
        setQuickUrl(normalizeImportUrlInput(clip))
      }
    } catch {
      notify('info', '未能读取剪贴板，请直接粘贴订阅链接')
    }
  }

  const handleImportLocalFile = async () => {
    if (!isTauriEnv()) {
      setImportMode('yaml')
      setImportOpen(true)
      return
    }
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const selected = await open({
        multiple: false,
        filters: [{ name: 'Clash / Mihomo YAML', extensions: ['yaml', 'yml'] }]
      })
      const filePath = typeof selected === 'string' ? selected : null
      if (!filePath) return
      await api.importLocalProfileFile(filePath)
      await syncAfterProfileMutation()
      notify('ok', '本地 YAML 配置导入成功')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const handleUpdateAllRemote = async () => {
    const remotes = profiles.profiles.filter((p) => Boolean(p.url))
    if (remotes.length === 0 || busyRef.current) return
    busyRef.current = true
    setUpdatingAll(true)
    setBusy(true)
    try {
      const results = await Promise.allSettled(
        remotes.map((p) => api.updateProfileUrl(p.id, undefined))
      )
      await syncAfterProfileMutation()
      const ok = results.filter((r) => r.status === 'fulfilled').length
      const firstErr = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (ok === remotes.length) {
        notify('ok', `远程订阅已更新 ${ok} / ${remotes.length}`)
      } else if (ok === 0) {
        notify(
          'err',
          `远程订阅全部更新失败（0 / ${remotes.length}）：${firstErr ? String(firstErr.reason) : '未知错误'}`
        )
      } else {
        notify(
          'info',
          `远程订阅已更新 ${ok} / ${remotes.length}（首个失败：${firstErr ? String(firstErr.reason) : '未知错误'}）`
        )
      }
    } catch (e) {
      notify('err', `刷新订阅列表失败：${String(e)}`)
    } finally {
      busyRef.current = false
      setUpdatingAll(false)
      setBusy(false)
    }
  }

  const handleImport = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      if (importMode === 'url') {
        await api.importProfileUrl(
          name,
          normalizeImportUrlInput(url),
          useProxyFetch,
          quickAutoUpdate,
          Number(quickIntervalHours) || 24
        )
      } else {
        await api.importProfileYaml(name, yamlText)
      }
      await syncAfterProfileMutation()
      setImportOpen(false)
      setName('')
      setUrl('')
      setYamlText('')
      notify('ok', '订阅导入成功，已完整保留原分组与链式关系')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const handleActivate = async (id: string) => {
    setOpenMenuId(null)
    if (busyRef.current || profiles.activeId === id) return
    busyRef.current = true
    setBusy(true)
    try {
      await api.activateProfile(id)
      await syncAfterProfileMutation()
      notify('ok', '配置已通过安全校验并热加载生效')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const handleUpdateUrl = async (id: string) => {
    if (busyRef.current) return
    const before = profiles.profiles.find((p) => p.id === id)
    busyRef.current = true
    setUpdatingId(id)
    setBusy(true)
    try {
      const updatedStore = await api.updateProfileUrl(id, undefined)
      await syncAfterProfileMutation()
      const after = updatedStore?.profiles.find((p) => p.id === id)
      if (before && after) {
        const fmtDelta = (label: string, cur: number, prev: number) => {
          const d = cur - prev
          return d === 0 ? `${label} ${cur}` : `${label} ${cur} (${d > 0 ? `+${d}` : d})`
        }
        notify(
          'ok',
          `订阅更新成功：${fmtDelta('节点', after.proxyCount, before.proxyCount)} · ${fmtDelta('策略组', after.groupCount, before.groupCount)} · ${fmtDelta('规则', after.ruleCount, before.ruleCount)}`
        )
      } else {
        notify('ok', '订阅更新成功')
      }
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setUpdatingId(null)
      setBusy(false)
    }
  }

  const handleDelete = async (id: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setOpenMenuId(null)
    try {
      await api.deleteProfile(id)
      await syncAfterProfileMutation()
      notify('info', '已删除订阅配置')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const openEditor = async (id: string) => {
    setOpenMenuId(null)
    try {
      const content = await api.getProfileYaml(id)
      setEditId(id)
      setEditYaml(content)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const saveEdit = async () => {
    if (!editId || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await api.saveProfileYaml(editId, editYaml)
      await syncAfterProfileMutation()
      setEditId(null)
      notify('ok', '订阅 YAML 已校验保存并生效')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  saveEditRef.current = saveEdit

  const openInfoEditor = (p: ProfileMeta) => {
    setOpenMenuId(null)
    setEditInfoTarget(p)
    setEditInfoName(p.name)
    setEditInfoUrl(p.url || '')
    setEditInfoInterval(p.updateIntervalHours ? String(p.updateIntervalHours) : p.url ? '24' : '')
    setEditInfoAutoUpdate(Boolean(p.url) && p.autoUpdate !== false)
    setEditInfoUseProxy(Boolean(p.url) && Boolean(p.useProxy))
  }

  const saveEditInfo = async () => {
    if (!editInfoTarget || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const parsedInterval = Number(editInfoInterval.trim())
      const interval =
        editInfoInterval.trim() && Number.isFinite(parsedInterval) && parsedInterval > 0
          ? Math.round(parsedInterval)
          : null
      await api.updateProfileInfo(
        editInfoTarget.id,
        editInfoName,
        editInfoUrl.trim() || null,
        interval,
        editInfoAutoUpdate,
        Boolean(editInfoUrl.trim()) && editInfoUseProxy
      )
      await refreshProfiles()
      setEditInfoTarget(null)
      notify('ok', '订阅信息已保存')
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const handleCopyUrl = async (subUrl: string | null) => {
    setOpenMenuId(null)
    if (!subUrl) return
    const ok = await copyTextWithFallback(subUrl)
    if (ok) {
      notify('ok', '订阅链接已复制')
    } else {
      notify('err', '复制失败，请在「编辑订阅信息」中手动复制')
    }
  }

  const handleCopyDeepLink = async (p: ProfileMeta) => {
    setOpenMenuId(null)
    if (!p.url) return
    const deep = `prismline://install-config?url=${encodeURIComponent(p.url)}&name=${encodeURIComponent(p.name)}`
    const ok = await copyTextWithFallback(deep)
    if (ok) {
      notify('ok', '已复制 prismline:// 深链接')
    } else {
      notify('err', '复制失败，请在「编辑订阅信息」中手动复制')
    }
  }

  const handleCloneProfile = async (p: ProfileMeta) => {
    setOpenMenuId(null)
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const yamlContent = await api.getProfileYaml(p.id)
      await api.importProfileYaml(`${p.name} (副本)`, yamlContent)
      await refreshProfiles()
      await refreshProxies()
      notify('ok', `已克隆订阅副本「${p.name} (副本)」`)
    } catch (e) {
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const handleExportYaml = async (p: ProfileMeta) => {
    setOpenMenuId(null)
    if (!isTauriEnv()) {
      notify('info', '导出 YAML 文件仅在桌面端支持')
      return
    }
    try {
      const safeName =
        p.name.replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '_').replace(/\.+$/g, '').trim() || 'profile'
      const { save } = await import('@tauri-apps/plugin-dialog')
      const targetPath = await save({
        defaultPath: `${safeName}.yaml`,
        filters: [{ name: 'Clash / Mihomo YAML', extensions: ['yaml', 'yml'] }]
      })
      if (!targetPath) return
      const saved = await api.exportProfileYamlToFile(p.id, targetPath)
      notify('ok', `YAML 已导出：${saved}`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleOpenWebPage = async (pageUrl: string) => {
    setOpenMenuId(null)
    const trimmed = pageUrl.trim()
    try {
      const parsed = new URL(trimmed)
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
        notify('err', '仅支持打开 http 或 https 服务商网站')
        return
      }
      openExternalUrl(parsed.toString())
    } catch {
      notify('err', '仅支持打开 http 或 https 服务商网站')
    }
  }

  const commitReorderIds = async (next: string[]) => {
    if (busyRef.current) return
    const prevProfiles = useAppStore.getState().profiles
    const byId = new Map(prevProfiles.profiles.map((p) => [p.id, p]))
    const hasUniqueFullSet =
      new Set(next).size === next.length && next.length === prevProfiles.profiles.length
    const reordered = hasUniqueFullSet
      ? next.map((id) => byId.get(id)).filter((p): p is NonNullable<typeof p> => Boolean(p))
      : []
    if (reordered.length === prevProfiles.profiles.length) {
      useAppStore.setState({ profiles: { ...prevProfiles, profiles: reordered } })
    }
    busyRef.current = true
    setBusy(true)
    try {
      await api.reorderProfiles(next)
      await refreshProfiles()
    } catch (e) {
      await refreshProfiles().catch(() => undefined)
      notify('err', String(e))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  commitReorderRef.current = commitReorderIds

  const moveProfileByOffset = async (id: string, delta: -1 | 1) => {
    setOpenMenuId(null)
    const ids = profiles.profiles.map((p) => p.id)
    const idx = ids.indexOf(id)
    const nextIdx = idx + delta
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return
    const next = [...ids]
    const [moved] = next.splice(idx, 1)
    next.splice(nextIdx, 0, moved)
    await commitReorderIds(next)
  }

  const openRuntimePreview = async () => {
    try {
      const txt = await api.getRuntimeYaml()
      setRuntimePreview(txt)
    } catch (e) {
      notify('err', String(e))
    }
  }

  return (
    <div className="space-y-4">
      {/* Sparkle Sticky Top Quick-Import Header */}
      <div className="sticky top-0 z-10 sx-card !bg-[var(--popover-surface)] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-semibold text-[var(--ink)]">订阅配置管理</div>
            <div className="text-[11px] text-[var(--muted)]">
              自动提取响应头订阅名称与配额，支持拖拽排序与安全预校验（失败绝不覆写坏配置）
            </div>
          </div>
          <div className="flex items-center gap-2">
            <ModuleCustomizerPopover
              buttonLabel="卡片显示项"
              title="订阅卡片字段显示与排序"
              items={PROFILE_CARD_FIELD_DEFS}
              orderedIds={cardFields}
              visibleIds={cardFields}
              onChangeVisible={(next) => {
                void patchAdvanced({ profileCardFields: next }).catch(() => undefined)
              }}
              onChangeOrder={(next) => {
                const visibleOnly = next.filter((id) => fieldSet.has(id))
                void patchAdvanced({ profileCardFields: visibleOnly }).catch(() => undefined)
              }}
              onReset={() => {
                void patchAdvanced({
                  profileCardFields: [...DEFAULT_ADVANCED_CUSTOMIZATION.profileCardFields]
                }).catch(() => undefined)
              }}
              testId="profiles-field-customizer"
            />
            <button type="button" className="sx-btn text-xs" onClick={() => void openRuntimePreview()}>
              <Eye className="w-3.5 h-3.5" />
              <span>运行时配置</span>
            </button>
            <button
              type="button"
              disabled={busy || updatingAll || !profiles.profiles.some((p) => Boolean(p.url))}
              className="sx-btn text-xs"
              onClick={() => void handleUpdateAllRemote()}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${updatingAll ? 'animate-spin' : ''}`} />
              <span>全部更新</span>
            </button>
            <button
              type="button"
              disabled={busy}
              className="sx-btn text-xs"
              onClick={() => void handleImportLocalFile()}
            >
              <FileCode2 className="w-3.5 h-3.5" />
              <span>选择文件</span>
            </button>
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => {
                setImportMode('yaml')
                setImportOpen(true)
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>导入 YAML</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[180px]">
            <input
              type="text"
              className="sx-input pr-9"
              placeholder="输入或粘贴订阅链接（支持 prismline://、clash://、mihomo://、sparklex://）..."
              value={quickUrl}
              onChange={(e) => setQuickUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && quickUrl.trim()) {
                  void handleQuickImportUrl()
                }
              }}
            />
            <button
              type="button"
              title="从剪贴板粘贴订阅链接"
              aria-label="粘贴订阅链接"
              onClick={() => void handlePasteQuickUrl()}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded hover:bg-[var(--soft)] text-[var(--muted)] bg-transparent border-0 cursor-pointer"
            >
              <ClipboardPaste className="w-3.5 h-3.5" />
            </button>
          </div>

          <input
            type="text"
            className="sx-input w-56 sm:w-64 shrink-0"
            placeholder="订阅名称（留空自动解析）"
            value={quickName}
            onChange={(e) => setQuickName(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter' && quickUrl.trim()) {
                void handleQuickImportUrl()
              }
            }}
          />

          <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border bg-[var(--surface-2)] text-xs text-[var(--ink-2)] shrink-0">
            <ToggleSwitch
              checked={quickAutoUpdate}
              onChange={setQuickAutoUpdate}
              ariaLabel="自动更新订阅"
              testId="profile-auto-update-toggle"
            />
            <span>自动更新</span>
          </div>

          <div className="w-28 shrink-0">
            <CSelect
              value={quickIntervalHours}
              ariaLabel="更新间隔"
              options={UPDATE_INTERVAL_OPTIONS}
              onChange={setQuickIntervalHours}
              disabled={!quickAutoUpdate}
            />
          </div>

          <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border bg-[var(--surface-2)] text-xs text-[var(--ink-2)] shrink-0">
            <ToggleSwitch
              checked={useProxyFetch}
              onChange={setUseProxyFetch}
              ariaLabel="通过代理拉取"
              testId="profile-use-proxy-toggle"
            />
            <span>代理拉取</span>
          </div>

          <button
            type="button"
            disabled={busy || !quickUrl.trim()}
            className="sx-btn sx-btn-primary text-xs"
            onClick={() => void handleQuickImportUrl()}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{importingQuick ? '导入中...' : '导入'}</span>
          </button>
        </div>
      </div>

      {/* Sparkle ProfileItem Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
        {renderedProfiles.map((p, idx) => {
          const active = profiles.activeId === p.id
          const isUpdating = updatingId === p.id
          const showUpdated = !!showUpdatedMap[p.id]
          const dragProps = profileReorder.bindDragSource(p.id)

          return (
            <div
              key={p.id}
              {...dragProps}
              data-testid={`profile-card-${p.id}`}
              onClick={() => {
                if (profileReorder.shouldSuppressClick(p.id)) return
                void handleActivate(p.id)
              }}
              className={`sx-pressable relative h-full flex flex-col justify-between rounded-[var(--radius-lg)] border p-4 space-y-3 transition-colors cursor-pointer ${
                active
                  ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-transparent shadow-md'
                  : 'sx-card hover:border-[var(--brand-line)]'
              }`}
            >
              {/* Unified single-pass cardFields renderer: all 9 fields reorder & cross-zone cleanly */}
              {(() => {
                const isHeaderField = (f: string) =>
                  f === 'name' || f === 'updateBtn' || f === 'deleteBtn' || f === 'moreMenu'

                const dragGripBtn = (
                  <button
                    key="grip"
                    type="button"
                    aria-label={`拖拽排序 ${p.name}`}
                    onClick={(e) => e.stopPropagation()}
                    className={`cursor-grab active:cursor-grabbing shrink-0 p-0.5 rounded border-0 bg-transparent touch-none ${
                      active ? 'text-[var(--brand-ink)]/85 hover:text-[var(--brand-ink)]' : 'text-[var(--muted)] hover:text-[var(--ink)]'
                    }`}
                    title="按住拖拽调整排序"
                  >
                    <GripVertical className="w-3.5 h-3.5" />
                  </button>
                )

                const renderActionBtn = (fid: string, menuAlignLeft: boolean): ReactNode => {
                  if (fid === 'updateBtn' && p.url) {
                    return (
                      <button
                        key={fid}
                        type="button"
                        data-reorder-ignore="true"
                        disabled={busy}
                        aria-label={`更新订阅 ${p.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleUpdateUrl(p.id)
                        }}
                        className={`w-8 h-8 inline-flex items-center justify-center rounded-lg border-0 cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--brand-ink)]/15 hover:bg-[var(--brand-ink)]/25 text-[var(--brand-ink)]'
                            : 'bg-[var(--surface-2)] hover:bg-[var(--soft)] text-[var(--ink-2)]'
                        }`}
                        title="更新订阅"
                      >
                        <RefreshCw className={`w-4 h-4 ${isUpdating ? 'animate-spin' : ''}`} />
                      </button>
                    )
                  }
                  if (fid === 'deleteBtn') {
                    return (
                      <button
                        key={fid}
                        type="button"
                        data-reorder-ignore="true"
                        disabled={busy}
                        aria-label={`删除订阅 ${p.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          setOpenMenuId(null)
                          setDeleteTarget(p)
                        }}
                        className={`w-8 h-8 flex items-center justify-center rounded-lg border-0 cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--brand-ink)]/15 hover:bg-[var(--brand-ink)]/25 text-[var(--brand-ink)]'
                            : 'bg-transparent hover:bg-[var(--red-bg)] text-[var(--red-ink)]'
                        }`}
                        title="删除订阅"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )
                  }
                  if (fid === 'moreMenu') {
                    return (
                      <div
                        key={fid}
                        data-reorder-ignore="true"
                        className="relative"
                        ref={openMenuId === p.id ? activeMenuRef : undefined}
                      >
                        <button
                          type="button"
                          aria-label={`更多操作 ${p.name}`}
                          onClick={(e) => {
                            const nextId = openMenuId === p.id ? null : p.id
                            if (nextId) {
                              const rect = e.currentTarget.getBoundingClientRect()
                              const vw = window.innerWidth || 1200
                              const vh = window.innerHeight || 800
                              const width = 196
                              const left = menuAlignLeft
                                ? Math.max(8, Math.min(rect.left, vw - width - 8))
                                : Math.max(8, Math.min(rect.right - width, vw - width - 8))
                              const flipUp = vh - rect.bottom < 260 && rect.top > 260
                              setMenuPos(flipUp ? { left, bottom: vh - rect.top + 4 } : { left, top: rect.bottom + 4 })
                            }
                            setOpenMenuId(nextId)
                          }}
                          className={`w-8 h-8 flex items-center justify-center rounded-lg border-0 cursor-pointer transition-colors ${
                            active
                              ? 'bg-white/15 hover:bg-white/25 text-[var(--brand-ink)]'
                              : 'bg-transparent hover:bg-[var(--soft)] text-[var(--muted)]'
                          }`}
                          title="更多操作"
                        >
                          <MoreVertical className="w-4 h-4" />
                        </button>

                        {openMenuId === p.id && menuPos && typeof document !== 'undefined' && createPortal(
                          <div
                            ref={activeMenuPanelRef}
                            style={{
                              position: 'fixed',
                              left: `${menuPos.left}px`,
                              top: menuPos.top !== undefined ? `${menuPos.top}px` : 'auto',
                              bottom: menuPos.bottom !== undefined ? `${menuPos.bottom}px` : 'auto',
                              zIndex: 'var(--z-select-menu)' as unknown as number,
                              backdropFilter: 'var(--popover-blur)',
                              WebkitBackdropFilter: 'var(--popover-blur)'
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="min-w-48 rounded-xl border border-[var(--line-strong)] bg-[var(--popover-surface)] text-[var(--ink)] shadow-lg py-1 text-xs"
                          >
                            {!active && (
                              <button
                                type="button"
                                className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                                onClick={() => {
                                  setOpenMenuId(null)
                                  void handleActivate(p.id)
                                }}
                              >
                                <Check className="w-3.5 h-3.5 text-[var(--brand)]" />
                                <span>设为当前使用</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                              onClick={() => openInfoEditor(p)}
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                              <span>编辑订阅信息</span>
                            </button>
                            <button
                              type="button"
                              className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                              onClick={() => void openEditor(p.id)}
                            >
                              <FileCode2 className="w-3.5 h-3.5" />
                              <span>编辑 YAML</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 whitespace-nowrap border-0 bg-transparent text-inherit cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                              onClick={() => void handleCloneProfile(p)}
                            >
                              <CopyPlus className="w-3.5 h-3.5 shrink-0" />
                              <span>克隆副本</span>
                            </button>
                            <button
                              type="button"
                              className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 whitespace-nowrap border-0 bg-transparent text-inherit cursor-pointer"
                              onClick={() => void handleExportYaml(p)}
                            >
                              <Download className="w-3.5 h-3.5 shrink-0" />
                              <span>导出 YAML 文件</span>
                            </button>
                            {p.url && (
                              <>
                                <button
                                  type="button"
                                  className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                                  onClick={() => {
                                    setOpenMenuId(null)
                                    setQrProfile(p)
                                  }}
                                >
                                  <QrCode className="w-3.5 h-3.5" />
                                  <span>显示二维码</span>
                                </button>
                                <button
                                  type="button"
                                  className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                                  onClick={() => void handleCopyUrl(p.url)}
                                >
                                  <Copy className="w-3.5 h-3.5" />
                                  <span>复制订阅链接</span>
                                </button>
                                <button
                                  type="button"
                                  className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 whitespace-nowrap border-0 bg-transparent text-inherit cursor-pointer"
                                  onClick={() => void handleCopyDeepLink(p)}
                                >
                                  <Link2 className="w-3.5 h-3.5 shrink-0" />
                                  <span>复制 prismline:// 深链接</span>
                                </button>
                              </>
                            )}
                            {p.webPageUrl && (
                              <button
                                type="button"
                                className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                                onClick={() => void handleOpenWebPage(p.webPageUrl!)}
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                                <span>打开服务商官网</span>
                              </button>
                            )}
                            {profiles.profiles.length > 1 && (
                              <div className="my-1 border-t border-[var(--line)]" />
                            )}
                            {idx > 0 && (
                              <button
                                type="button"
                                className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                                onClick={() => void moveProfileByOffset(p.id, -1)}
                              >
                                <ArrowUp className="w-3.5 h-3.5" />
                                <span>上移一位</span>
                              </button>
                            )}
                            {idx < profiles.profiles.length - 1 && (
                              <button
                                type="button"
                                className="w-full px-3 py-2 text-left hover:bg-[var(--soft)] flex items-center gap-2 border-0 bg-transparent text-inherit cursor-pointer"
                                onClick={() => void moveProfileByOffset(p.id, 1)}
                              >
                                <ArrowDown className="w-3.5 h-3.5" />
                                <span>下移一位</span>
                              </button>
                            )}
                          </div>,
                          document.body
                        )}
                      </div>
                    )
                  }
                  return null
                }

                const sections: ReactNode[] = []
                let gripRendered = false

                for (let i = 0; i < cardFields.length; i++) {
                  const fid = cardFields[i]
                  if (isHeaderField(fid)) {
                    const run: string[] = [fid]
                    while (i + 1 < cardFields.length && isHeaderField(cardFields[i + 1])) {
                      i += 1
                      run.push(cardFields[i])
                    }
                    const attachGrip = !gripRendered
                    if (attachGrip) gripRendered = true

                    const rowChildren: ReactNode[] = []
                    let k = 0
                    while (k < run.length) {
                      const item = run[k]
                      if (item === 'name') {
                        rowChildren.push(
                          <div key="name-group" className="flex items-center gap-1.5 min-w-0">
                            {attachGrip && k === 0 && dragGripBtn}
                            <h3 className="min-w-0">
                              <button
                                type="button"
                                aria-pressed={active}
                                title={p.name}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  if (profileReorder.shouldSuppressClick(p.id)) return
                                  void handleActivate(p.id)
                                }}
                                className={`font-bold text-[16px] leading-snug truncate max-w-full text-left bg-transparent border-0 p-0 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 ${
                                  active
                                    ? 'text-[var(--brand-ink)] focus-visible:ring-[var(--brand-ink)]/90'
                                    : 'text-[var(--ink)] focus-visible:ring-[var(--brand)]'
                                }`}
                              >
                                <FlagText text={p.name} inferMissingFlag size="sm" />
                              </button>
                            </h3>
                            {active && (
                              <span className="inline-flex items-center leading-none text-[11px] px-2 py-0.5 rounded-full bg-[var(--brand-ink)]/20 text-[var(--brand-ink)] font-semibold shrink-0">
                                当前使用
                              </span>
                            )}
                            {p.url && p.useProxy && (
                              <span
                                className={`inline-flex items-center leading-none text-[10px] px-1.5 py-0.5 rounded-full shrink-0 ${
                                  active
                                    ? 'bg-[var(--brand-ink)]/15 text-[var(--brand-ink)]'
                                    : 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                                }`}
                                title="此订阅更新时将通过本地代理拉取"
                              >
                                代理更新
                              </span>
                            )}
                          </div>
                        )
                        k += 1
                      } else {
                        const actionGroup: ReactNode[] = []
                        const startK = k
                        while (k < run.length && run[k] !== 'name') {
                          const node = renderActionBtn(run[k], startK === 0)
                          if (node !== null) actionGroup.push(node)
                          k += 1
                        }
                        const showGrip = attachGrip && startK === 0
                        if (showGrip || actionGroup.length > 0) {
                          rowChildren.push(
                            <div
                              key={`actions-${startK}`}
                              className="flex items-center gap-1.5 shrink-0"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {showGrip && dragGripBtn}
                              {actionGroup}
                            </div>
                          )
                        }
                      }
                    }

                    if (rowChildren.length > 0) {
                      sections.push(
                        <div key={`hdr-${i}`} className="flex items-start justify-between gap-2">
                          {rowChildren}
                        </div>
                      )
                    }
                  } else if (fid === 'url') {
                    sections.push(
                      <div
                        key={fid}
                        className={`text-xs truncate ${
                          active ? 'text-[var(--brand-ink)]/90' : 'text-[var(--muted)]'
                        }`}
                      >
                        {p.url || '本地 YAML 导入'}
                      </div>
                    )
                  } else if (fid === 'counts') {
                    sections.push(
                      <div
                        key={fid}
                        className={`rounded-lg px-2.5 py-1.5 flex flex-wrap gap-2.5 text-xs num ${
                          active
                            ? 'bg-[var(--brand-ink)]/15 text-[var(--brand-ink)]'
                            : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                        }`}
                      >
                        <span>代理组 {p.groupCount}</span>
                        <span>节点 {p.proxyCount}</span>
                        <span>链式 {p.chainedCount}</span>
                        <span>规则 {p.ruleCount}</span>
                      </div>
                    )
                  } else if (fid === 'trafficText' || fid === 'updatedAt') {
                    const nextFid = cardFields[i + 1]
                    const pairInline =
                      (fid === 'trafficText' && nextFid === 'updatedAt') ||
                      (fid === 'updatedAt' && nextFid === 'trafficText')
                    if (pairInline) {
                      sections.push(
                        <SparkleProfileMeter
                          key={`${fid}+${nextFid}`}
                          profile={p}
                          isCurrent={active}
                          showUpdated={showUpdated}
                          showTrafficText
                          showUpdatedAt
                          showProgressBar={false}
                          reverseInline={fid === 'updatedAt'}
                          onToggleDateMode={() =>
                            setShowUpdatedMap((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                          }
                        />
                      )
                      i += 1
                    } else {
                      sections.push(
                        <SparkleProfileMeter
                          key={fid}
                          profile={p}
                          isCurrent={active}
                          showUpdated={showUpdated}
                          showTrafficText={fid === 'trafficText'}
                          showUpdatedAt={fid === 'updatedAt'}
                          showProgressBar={false}
                          onToggleDateMode={() =>
                            setShowUpdatedMap((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                          }
                        />
                      )
                    }
                  } else if (fid === 'progressBar') {
                    sections.push(
                      <SparkleProfileMeter
                        key={fid}
                        profile={p}
                        isCurrent={active}
                        showUpdated={showUpdated}
                        showTrafficText={false}
                        showUpdatedAt={false}
                        showProgressBar
                        onToggleDateMode={() =>
                          setShowUpdatedMap((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                        }
                      />
                    )
                  }
                }

                if (!gripRendered) {
                  sections.unshift(
                    <div key="grip-bar" className="flex items-center justify-between gap-2">
                      {dragGripBtn}
                      {active && (
                        <span className="inline-flex items-center leading-none text-[11px] px-2 py-0.5 rounded-full bg-[var(--brand-ink)]/20 text-[var(--brand-ink)] font-semibold shrink-0">
                          当前使用
                        </span>
                      )}
                    </div>
                  )
                }

                return sections
              })()}
            </div>
          )
        })}
      </div>

      {/* Runtime Overrides Manager (YAML Merge / Sandboxed JS) */}
      <OverridesManagerPanel
        activeProfileId={profiles.activeId}
        profiles={profiles.profiles}
        onApplied={syncAfterProfileMutation}
      />

      {/* YAML / URL Import Modal */}
      <Modal
        open={importOpen}
        title="导入 Clash / Mihomo 订阅"
        onClose={() => setImportOpen(false)}
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setImportOpen(false)}>
              取消
            </button>
            <button
              type="submit"
              form="profile-import-form"
              disabled={busy}
              className="sx-btn sx-btn-primary"
            >
              {busy ? '导入校验中...' : '确认导入'}
            </button>
          </>
        }
      >
        <form
          id="profile-import-form"
          onSubmit={(e) => {
            e.preventDefault()
            void handleImport()
          }}
          className="space-y-3"
        >
          <SegmentedTabs<'url' | 'yaml'>
            role="group"
            ariaLabel="订阅导入方式"
            value={importMode}
            onChange={setImportMode}
            options={[
              { value: 'url', label: '远程订阅链接' },
              { value: 'yaml', label: '粘贴 YAML 内容' }
            ]}
          />

          <div>
            <label htmlFor="profile-import-name" className="block text-xs text-[var(--muted)] mb-1">订阅名称（留空自动解析）</label>
            <input
              id="profile-import-name"
              type="text"
              className="sx-input"
              placeholder="例如：主用新加坡订阅"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          {importMode === 'url' ? (
            <div className="space-y-3">
              <div>
                <label htmlFor="profile-import-url" className="block text-xs text-[var(--muted)] mb-1">订阅 URL</label>
                <input
                  id="profile-import-url"
                  type="text"
                  className="sx-input"
                  placeholder="https://example.com/sub"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </div>
              <div className="flex items-center justify-between px-3 py-2 rounded-lg border bg-[var(--surface-2)]">
                <span className="text-xs text-[var(--ink-2)]">通过当前代理拉取订阅</span>
                <ToggleSwitch
                  checked={useProxyFetch}
                  ariaLabel="弹窗通过代理拉取订阅"
                  onChange={setUseProxyFetch}
                />
              </div>
            </div>
          ) : (
            <div>
              <label htmlFor="profile-import-yaml" className="block text-xs text-[var(--muted)] mb-1">Clash YAML 内容</label>
              <textarea
                id="profile-import-yaml"
                rows={10}
                className="sx-input font-mono text-xs"
                placeholder={'proxies:\n  - name: "SG-VPS"\n    type: ss\n...'}
                value={yamlText}
                onChange={(e) => setYamlText(e.target.value)}
              />
            </div>
          )}
        </form>
      </Modal>

      {/* Edit Profile Info Modal */}
      <Modal
        open={editInfoTarget !== null}
        title="编辑订阅信息"
        onClose={() => setEditInfoTarget(null)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setEditInfoTarget(null)}>
              取消
            </button>
            <button
              type="submit"
              form="profile-edit-info-form"
              disabled={busy || !editInfoName.trim()}
              className="sx-btn sx-btn-primary"
            >
              保存信息
            </button>
          </>
        }
      >
        <form
          id="profile-edit-info-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (editInfoName.trim()) void saveEditInfo()
          }}
          className="space-y-3"
        >
          <div>
            <label htmlFor="profile-edit-name" className="block text-xs text-[var(--muted)] mb-1">订阅名称</label>
            <input
              id="profile-edit-name"
              type="text"
              className="sx-input"
              value={editInfoName}
              onChange={(e) => setEditInfoName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="profile-edit-url" className="block text-xs text-[var(--muted)] mb-1">订阅地址（可选）</label>
            <input
              id="profile-edit-url"
              type="text"
              className="sx-input font-mono text-xs"
              value={editInfoUrl}
              onChange={(e) => setEditInfoUrl(e.target.value)}
            />
          </div>
          <div className="flex items-center justify-between px-3 py-2 rounded-lg border bg-[var(--surface-2)]">
            <span className="text-xs text-[var(--ink-2)]">启用定时自动更新</span>
            <ToggleSwitch
              checked={editInfoAutoUpdate}
              ariaLabel="编辑弹窗自动更新"
              onChange={setEditInfoAutoUpdate}
            />
          </div>
          <div className="flex items-center justify-between px-3 py-2 rounded-lg border bg-[var(--surface-2)]">
            <span className="text-xs text-[var(--ink-2)]">通过本地代理拉取更新</span>
            <ToggleSwitch
              checked={Boolean(editInfoUrl.trim()) && editInfoUseProxy}
              disabled={!editInfoUrl.trim()}
              ariaLabel="编辑弹窗通过本地代理更新"
              onChange={setEditInfoUseProxy}
            />
          </div>
          <div>
            <label htmlFor="profile-edit-interval" className="block text-xs text-[var(--muted)] mb-1">
              自动更新周期（小时，可选）
            </label>
            <input
              id="profile-edit-interval"
              type="text"
              disabled={!editInfoAutoUpdate}
              className="sx-input font-mono text-xs disabled:opacity-50"
              placeholder="例如 24"
              value={editInfoInterval}
              onChange={(e) => setEditInfoInterval(e.target.value)}
            />
          </div>
        </form>
      </Modal>

      {/* Offline SVG QR Code Modal */}
      <Modal
        open={qrProfile !== null}
        title={`订阅二维码 · ${qrProfile?.name ?? ''}`}
        subtitle="纯离线本地生成，安全无外部请求"
        onClose={() => setQrProfile(null)}
        widthClass="max-w-sm"
      >
        {qrMatrix && qrProfile?.url && (
          <div className="flex flex-col items-center gap-3 py-2">
            <div className="p-3 bg-white rounded-2xl border shadow-xs">
              <svg
                width={208}
                height={208}
                viewBox={`-2 -2 ${qrMatrix.size + 4} ${qrMatrix.size + 4}`}
                shapeRendering="crispEdges"
                aria-label="订阅二维码"
              >
                <rect x={-2} y={-2} width={qrMatrix.size + 4} height={qrMatrix.size + 4} fill="#fff" />
                {qrMatrix.modules.map((row, r) =>
                  row.map((on, c) =>
                    on ? <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#111" /> : null
                  )
                )}
              </svg>
            </div>
            {qrMatrix.truncated && (
              <div className="text-[11px] text-[var(--amber-ink)]">
                链接超出 V15 容量，二维码仅编码前段 URL
              </div>
            )}
            <div className="w-full text-[11px] font-mono text-[var(--muted)] break-all bg-[var(--surface-2)] rounded-lg p-2.5 max-h-24 overflow-y-auto">
              {qrProfile.url}
            </div>
          </div>
        )}
      </Modal>

      {/* Edit YAML Modal */}
      <Modal
        open={editId !== null}
        title="编辑订阅 YAML（保存前会以 mihomo -t 预校验）"
        onClose={() => setEditId(null)}
        widthClass="max-w-4xl"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setEditId(null)}>
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              className="sx-btn sx-btn-primary"
              onClick={() => void saveEdit()}
            >
              保存并热加载
            </button>
          </>
        }
      >
        <CodeEditor
          testId="profile-yaml-editor"
          ariaLabel="编辑订阅 YAML"
          language="yaml"
          value={editYaml}
          minRows={16}
          maxHeightClass="max-h-[55vh]"
          onChange={setEditYaml}
        />
      </Modal>

      {/* Runtime Merged Preview Modal */}
      <Modal
        open={runtimePreview !== null}
        title="合并后最终运行时配置（runtime-config.yaml）"
        subtitle="包含原订阅 proxy-groups、合成链式节点与注入进程分流规则"
        onClose={() => setRuntimePreview(null)}
        widthClass="max-w-4xl"
      >
        <pre className="text-xs font-mono leading-relaxed whitespace-pre-wrap break-all text-[var(--ink-2)] bg-[var(--surface-2)] p-3 rounded-[var(--radius)]">
          {runtimePreview}
        </pre>
      </Modal>

      {/* Delete Confirmation Modal */}
      <Modal
        open={deleteTarget !== null}
        title="确认删除订阅配置"
        subtitle={deleteTarget ? `即将移除「${deleteTarget.name}」及其本地 YAML 文件` : undefined}
        onClose={() => {
          if (!busy) setDeleteTarget(null)
        }}
        closeDisabled={busy}
        widthClass="max-w-sm"
        footer={
          <>
            <button
              type="button"
              disabled={busy}
              className="sx-btn disabled:opacity-45"
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              className="sx-btn sx-pressable bg-[var(--red-solid)] text-white border-transparent hover:opacity-90"
              onClick={() => {
                if (!deleteTarget) return
                const id = deleteTarget.id
                setDeleteTarget(null)
                void handleDelete(id)
              }}
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)]">
          删除后无法恢复；若为当前激活订阅，将自动切换并校验剩余配置。
        </p>
      </Modal>
    </div>
  )
}
