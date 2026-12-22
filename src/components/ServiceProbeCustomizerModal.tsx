import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { Modal } from './Modal'
import { SegmentedTabs } from './SegmentedTabs'
import { ServiceBrandIcon } from './ServiceBrandIcon'
import { ToggleSwitch } from './ToggleSwitch'
import { api } from '../services/api'
import { useAppStore } from '../store/useAppStore'
import {
  BUILTIN_SERVICE_PROBES,
  DEFAULT_DASHBOARD_PROBE_IDS,
  DEFAULT_TOOLBOX_PROBE_IDS,
  normalizeAdvancedCustomization,
  type CustomServiceProbe
} from '../types/sparklex'

export interface ServiceProbeCustomizerModalProps {
  open: boolean
  scope: 'dashboard' | 'toolbox'
  onClose: () => void
}

type ProbeCategory = 'ai' | 'dev' | 'infra' | 'media'

const CATEGORY_LABELS: Record<ProbeCategory, string> = {
  ai: 'AI',
  dev: '开发',
  infra: '基础',
  media: '流媒体'
}

const MAX_ACTIVE = {
  dashboard: 16,
  toolbox: 24
} as const

const MAX_CUSTOM = 40

export function ServiceProbeCustomizerModal({
  open,
  scope,
  onClose
}: ServiceProbeCustomizerModalProps) {
  const { settings, patchAdvanced, notify } = useAppStore()
  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )

  const activeIds = scope === 'dashboard' ? adv.dashboardProbeIds : adv.toolboxProbeIds
  const customProbes = adv.customServiceProbes
  const maxActive = MAX_ACTIVE[scope]

  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [iconUrl, setIconUrl] = useState('')
  const [category, setCategory] = useState<ProbeCategory>('ai')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setFormError(null)
    }
  }, [open])

  const allDefs = useMemo(() => {
    const map = new Map<
      string,
      { id: string; label: string; url: string; iconUrl?: string | null; category: string; isCustom: boolean }
    >()
    for (const b of BUILTIN_SERVICE_PROBES) {
      map.set(b.id, {
        id: b.id,
        label: scope === 'toolbox' ? b.toolboxLabel : b.label,
        url: b.url,
        iconUrl: null,
        category: b.category,
        isCustom: false
      })
    }
    for (const c of customProbes) {
      map.set(c.id, {
        id: c.id,
        label: c.name,
        url: c.url,
        iconUrl: c.iconUrl ?? null,
        category: c.category ?? 'ai',
        isCustom: true
      })
    }
    return map
  }, [customProbes, scope])

  const activeSet = useMemo(() => new Set(activeIds), [activeIds])
  const validActiveIds = useMemo(
    () => activeIds.filter((id) => allDefs.has(id)),
    [activeIds, allDefs]
  )
  const inactiveDefs = useMemo(
    () => Array.from(allDefs.values()).filter((d) => !activeSet.has(d.id)),
    [allDefs, activeSet]
  )

  const commitActiveIds = async (next: string[]) => {
    const trimmed = next.slice(0, maxActive)
    if (scope === 'dashboard') {
      await patchAdvanced({ dashboardProbeIds: trimmed })
    } else {
      await patchAdvanced({ toolboxProbeIds: trimmed })
    }
  }

  const handleToggle = (id: string, checked: boolean) => {
    if (checked) {
      if (activeSet.has(id)) return
      if (validActiveIds.length >= maxActive) {
        setFormError(`最多启用 ${maxActive} 项检测目标`)
        return
      }
      setFormError(null)
      void commitActiveIds([...validActiveIds, id]).catch((e) => notify('err', String(e)))
    } else {
      if (validActiveIds.length <= 1) {
        setFormError('至少保留 1 项检测目标')
        return
      }
      setFormError(null)
      void commitActiveIds(validActiveIds.filter((item) => item !== id)).catch((e) =>
        notify('err', String(e))
      )
    }
  }

  const handleMove = (id: string, delta: -1 | 1) => {
    const idx = validActiveIds.indexOf(id)
    if (idx < 0) return
    const target = idx + delta
    if (target < 0 || target >= validActiveIds.length) return
    const next = [...validActiveIds]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item)
    void commitActiveIds(next).catch((e) => notify('err', String(e)))
  }

  const handleResetDefaults = () => {
    setFormError(null)
    const defaults =
      scope === 'dashboard' ? [...DEFAULT_DASHBOARD_PROBE_IDS] : [...DEFAULT_TOOLBOX_PROBE_IDS]
    void commitActiveIds(defaults)
      .then(() => notify('ok', '已恢复默认检测目标'))
      .catch((e) => notify('err', String(e)))
  }

  const handleAddCustom = async () => {
    const cleanName = name.trim()
    const cleanUrl = url.trim()
    const cleanIcon = iconUrl.trim()
    if (!cleanName) {
      setFormError('请填写自定义站点名称')
      return
    }
    if (!cleanUrl) {
      setFormError('请填写目标 HTTPS/HTTP 地址')
      return
    }
    if (customProbes.length >= MAX_CUSTOM) {
      setFormError(`最多保存 ${MAX_CUSTOM} 个自定义检测目标`)
      return
    }
    setSaving(true)
    setFormError(null)
    try {
      const validatedUrl = await api.validateCustomProbeUrl(cleanUrl)
      let validatedIcon: string | null = null
      if (cleanIcon) {
        validatedIcon = await api.validateCustomProbeUrl(cleanIcon)
      }
      const slug = cleanName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24)
      const id = `custom-${slug || 'site'}-${Date.now().toString(36)}`
      const entry: CustomServiceProbe = {
        id,
        name: cleanName.slice(0, 48),
        url: validatedUrl,
        iconUrl: validatedIcon,
        category
      }
      const nextCustom = [...customProbes, entry]
      const autoEnabled = validActiveIds.length < maxActive
      const nextActive = autoEnabled ? [...validActiveIds, id] : [...validActiveIds]
      await patchAdvanced(
        scope === 'dashboard'
          ? { customServiceProbes: nextCustom, dashboardProbeIds: nextActive }
          : { customServiceProbes: nextCustom, toolboxProbeIds: nextActive }
      )
      setName('')
      setUrl('')
      setIconUrl('')
      notify(
        'ok',
        autoEnabled
          ? `已添加并启用自定义检测目标「${entry.name}」`
          : `已添加自定义目标「${entry.name}」（当前已达 ${maxActive} 项上限，未自动启用）`
      )
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteCustom = (id: string, label: string) => {
    const nextCustom = customProbes.filter((c) => c.id !== id)
    const nextDash = adv.dashboardProbeIds.filter((x) => x !== id)
    const nextTool = adv.toolboxProbeIds.filter((x) => x !== id)
    void patchAdvanced({
      customServiceProbes: nextCustom,
      dashboardProbeIds: nextDash.length > 0 ? nextDash : [...DEFAULT_DASHBOARD_PROBE_IDS],
      toolboxProbeIds: nextTool.length > 0 ? nextTool : [...DEFAULT_TOOLBOX_PROBE_IDS]
    })
      .then(() => notify('ok', `已移除自定义目标「${label}」`))
      .catch((e) => notify('err', String(e)))
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={scope === 'dashboard' ? '自定义概览探测目标' : '自定义实测站点矩阵'}
      subtitle={`已启用 ${validActiveIds.length} / ${maxActive} 项 · 支持 14 项内置服务与 SSRF 防护自定义 URL`}
      widthClass="max-w-2xl"
      footer={
        <div className="flex items-center justify-between gap-2 w-full">
          <button
            type="button"
            onClick={handleResetDefaults}
            data-testid="probe-customizer-reset"
            className="sx-btn px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>恢复默认</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs rounded-[9px] bg-[var(--brand)] text-[var(--brand-ink)] cursor-pointer border-0"
          >
            完成
          </button>
        </div>
      }
    >
      <div className="space-y-4" data-testid="service-probe-customizer-modal">
        {/* Active ordered targets */}
        <section className="space-y-2">
          <div className="text-xs font-semibold text-[var(--ink)]">
            已启用目标（按展示顺序）
          </div>
          <div className="space-y-1.5 max-h-[190px] overflow-y-auto pr-1">
            {validActiveIds.map((id, idx) => {
              const def = allDefs.get(id)
              if (!def) return null
              return (
                <div
                  key={id}
                  data-testid={`probe-active-row-${id}`}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/60 px-2.5 py-2"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <ServiceBrandIcon
                      serviceId={def.id}
                      label={def.label}
                      iconUrl={def.iconUrl}
                      size="sm"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--ink)] truncate flex items-center gap-1.5">
                        <span className="truncate">{def.label}</span>
                        <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)] text-[10px] text-[var(--muted)] shrink-0">
                          {CATEGORY_LABELS[(def.category as ProbeCategory) || 'ai'] ?? def.category}
                        </span>
                        {def.isCustom && (
                          <span className="px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] text-[10px] shrink-0">
                            自定义
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-mono text-[var(--muted)] truncate">
                        {def.url}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => handleMove(id, -1)}
                      aria-label={`上移 ${def.label}`}
                      className="p-1 rounded-md hover:bg-[var(--soft)] text-[var(--muted)] disabled:opacity-35 cursor-pointer border-0 bg-transparent"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === validActiveIds.length - 1}
                      onClick={() => handleMove(id, 1)}
                      aria-label={`下移 ${def.label}`}
                      className="p-1 rounded-md hover:bg-[var(--soft)] text-[var(--muted)] disabled:opacity-35 cursor-pointer border-0 bg-transparent"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                    {def.isCustom && (
                      <button
                        type="button"
                        onClick={() => handleDeleteCustom(def.id, def.label)}
                        aria-label={`删除自定义目标 ${def.label}`}
                        className="p-1 rounded-md hover:bg-[var(--red-bg)] text-[var(--red-ink)] cursor-pointer border-0 bg-transparent"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <ToggleSwitch
                      checked
                      ariaLabel={`启用 ${def.label}`}
                      testId={`probe-toggle-${id}`}
                      onChange={(next) => handleToggle(id, next)}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </section>

        {/* Inactive catalog items */}
        {inactiveDefs.length > 0 && (
          <section className="space-y-2">
            <div className="text-xs font-semibold text-[var(--ink)]">可添加目标</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[168px] overflow-y-auto pr-1">
              {inactiveDefs.map((def) => (
                <div
                  key={def.id}
                  data-testid={`probe-inactive-row-${def.id}`}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-[var(--surface)]/70 px-2.5 py-1.5"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <ServiceBrandIcon
                      serviceId={def.id}
                      label={def.label}
                      iconUrl={def.iconUrl}
                      size="sm"
                    />
                    <span className="text-xs text-[var(--ink-2)] truncate">{def.label}</span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {def.isCustom && (
                      <button
                        type="button"
                        onClick={() => handleDeleteCustom(def.id, def.label)}
                        aria-label={`删除自定义目标 ${def.label}`}
                        className="p-1 rounded-md hover:bg-[var(--red-bg)] text-[var(--red-ink)] cursor-pointer border-0 bg-transparent"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <ToggleSwitch
                      checked={false}
                      ariaLabel={`启用 ${def.label}`}
                      testId={`probe-toggle-${def.id}`}
                      onChange={(next) => handleToggle(def.id, next)}
                    />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Add custom probe */}
        <section className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/50 p-3 space-y-2.5">
          {formError && (
            <div
              role="alert"
              className="rounded-xl border border-[var(--red)]/30 bg-[var(--red-bg)] text-[var(--red-ink)] px-3 py-2 text-xs"
            >
              {formError}
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--ink)]">添加自定义检测站点</span>
            <span className="text-[10px] text-[var(--muted)]">
              仅允许公网 HTTP/HTTPS，拦截私网 / 环回 / Fake-IP
            </span>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (!saving) void handleAddCustom()
            }}
            className="space-y-2.5"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="站点名称（如 Perplexity）"
                aria-label="自定义站点名称"
                data-testid="custom-probe-name-input"
                maxLength={48}
                className="sx-input text-xs py-1.5"
              />
              <input
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://www.perplexity.ai/"
                aria-label="自定义站点 URL"
                data-testid="custom-probe-url-input"
                maxLength={512}
                className="sx-input text-xs py-1.5 font-mono"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="url"
                value={iconUrl}
                onChange={(e) => setIconUrl(e.target.value)}
                placeholder="可选图标 URL（https://.../favicon.ico）"
                aria-label="自定义站点图标 URL"
                data-testid="custom-probe-icon-input"
                maxLength={512}
                className="sx-input text-xs py-1.5 font-mono flex-1 min-w-[200px]"
              />
              <SegmentedTabs<ProbeCategory>
                size="xs"
                ariaLabel="站点分类"
                value={category}
                onChange={setCategory}
                options={[
                  { value: 'ai', label: 'AI' },
                  { value: 'dev', label: '开发' },
                  { value: 'infra', label: '基础' },
                  { value: 'media', label: '流媒体' }
                ]}
              />
              <button
                type="submit"
                disabled={saving}
                data-testid="custom-probe-add-btn"
                className="px-3 py-1.5 rounded-[9px] bg-[var(--brand)] text-[var(--brand-ink)] text-xs font-medium inline-flex items-center gap-1 cursor-pointer border-0 disabled:opacity-55"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{saving ? '校验中...' : '添加'}</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Modal>
  )
}
