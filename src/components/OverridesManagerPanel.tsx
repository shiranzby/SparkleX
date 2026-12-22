import { ArrowDown, ArrowUp, Edit3, GitCompare, Play, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../services/api'
import { useAppStore } from '../store/useAppStore'
import type {
  OverrideDiffPreview,
  OverrideItem,
  OverrideKind,
  OverrideScope,
  ProfileMeta
} from '../types/sparklex'
import { runJsOverrideInSandbox } from '../utils/jsOverrideSandbox'
import { CodeEditor } from './CodeEditor'
import { CSelect } from './CSelect'
import { Modal } from './Modal'
import { SegmentedTabs } from './SegmentedTabs'
import { ToggleSwitch } from './ToggleSwitch'

interface OverridesManagerPanelProps {
  activeProfileId: string | null
  profiles: ProfileMeta[]
  onApplied: () => Promise<void>
}

export const DEFAULT_YAML_SNIPPET = `# 支持 +key 前置、key+ 追加、-key 删除
+rules:
  - DOMAIN-SUFFIX,example.test,DIRECT
`

export const DEFAULT_JS_SNIPPET = `function main(config) {
  if (!config || typeof config !== 'object') return {};
  return config;
}
`

export const YAML_OVERRIDE_PRESETS: ReadonlyArray<{
  id: string
  label: string
  content: string
}> = [
  {
    id: 'ai-routing',
    label: 'AI 服务增强路由',
    content: `+rules:
  - DOMAIN-SUFFIX,openai.com,PROXY
  - DOMAIN-SUFFIX,chatgpt.com,PROXY
  - DOMAIN-SUFFIX,anthropic.com,PROXY
  - DOMAIN-SUFFIX,claude.ai,PROXY
  - DOMAIN-SUFFIX,generativelanguage.googleapis.com,PROXY
  - DOMAIN-SUFFIX,gemini.google.com,PROXY
`
  },
  {
    id: 'lan-direct',
    label: '内网直连追加',
    content: `+rules:
  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve
  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve
`
  },
  {
    id: 'ipv6-off',
    label: 'IPv6 开关',
    content: `ipv6: false
dns:
  ipv6: false
`
  },
  {
    id: 'fake-ip-skip',
    label: 'Fake-IP 跳过列表追加',
    content: `dns:
  fake-ip-filter+:
    - '*.lan'
    - '*.local'
    - '+.msftconnecttest.com'
    - '+.msftncsi.com'
`
  }
]

function makeSafeOverrideId(): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `ov-${Date.now().toString(36)}-${rand}`
}

export function OverridesManagerPanel({
  activeProfileId,
  profiles,
  onApplied
}: OverridesManagerPanelProps) {
  const { notify } = useAppStore()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [items, setItems] = useState<OverrideItem[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  // Create / edit modal state
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const [draftKind, setDraftKind] = useState<OverrideKind>('yaml')
  const [draftScope, setDraftScope] = useState<OverrideScope>('global')
  const [draftProfileId, setDraftProfileId] = useState<string>('')
  const [draftEnabled, setDraftEnabled] = useState(true)
  const [draftOrder, setDraftOrder] = useState(0)
  const [draftContent, setDraftContent] = useState(DEFAULT_YAML_SNIPPET)
  const [editorErr, setEditorErr] = useState<string | null>(null)
  const [sandboxStatus, setSandboxStatus] = useState<{
    tone: 'ok' | 'err' | 'running'
    text: string
  } | null>(null)

  // Diff modal state
  const [diffPreview, setDiffPreview] = useState<OverrideDiffPreview | null>(null)
  const [diffOpen, setDiffOpen] = useState(false)

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<OverrideItem | null>(null)

  const loadOverrides = useCallback(async () => {
    setLoading(true)
    try {
      const store = await api.listOverrides()
      if (mountedRef.current) setItems(store.items)
    } catch (e) {
      if (mountedRef.current) notify('err', `读取配置覆写列表失败：${String(e)}`)
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    void loadOverrides()
  }, [loadOverrides])

  const profileOptions = useMemo(
    () => profiles.map((p) => ({ value: p.id, label: p.name })),
    [profiles]
  )
  const profileNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of profiles) map.set(p.id, p.name)
    return map
  }, [profiles])

  const openCreateModal = (kind: OverrideKind = 'yaml') => {
    setEditingId(null)
    setDraftName('')
    setDraftKind(kind)
    setDraftScope('global')
    setDraftProfileId(activeProfileId ?? profiles[0]?.id ?? '')
    setDraftEnabled(true)
    setDraftOrder(0)
    setDraftContent(kind === 'yaml' ? DEFAULT_YAML_SNIPPET : DEFAULT_JS_SNIPPET)
    setEditorErr(null)
    setSandboxStatus(null)
    setEditorOpen(true)
  }

  const openEditModal = async (item: OverrideItem) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const content = await api.getOverrideContent(item.id)
      if (!mountedRef.current) return
      setEditingId(item.id)
      setDraftName(item.name)
      setDraftKind(item.kind)
      setDraftScope(item.scope)
      setDraftProfileId(item.profileId ?? activeProfileId ?? profiles[0]?.id ?? '')
      setDraftEnabled(item.enabled)
      setDraftOrder(item.order)
      setDraftContent(content)
      setEditorErr(null)
      setSandboxStatus(null)
      setEditorOpen(true)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleSave = async () => {
    if (busyRef.current) return
    const cleanName = draftName.trim()
    if (!cleanName) {
      setEditorErr('请输入覆写名称')
      return
    }
    if (draftScope === 'profile' && !draftProfileId) {
      setEditorErr('请选择目标订阅')
      return
    }
    setEditorErr(null)
    busyRef.current = true
    setBusy(true)
    try {
      const nextItem: OverrideItem = {
        id: editingId ?? makeSafeOverrideId(),
        name: cleanName,
        kind: draftKind,
        scope: draftScope,
        profileId: draftScope === 'profile' ? draftProfileId : null,
        enabled: draftEnabled,
        order: draftOrder,
        updatedAt: new Date().toISOString(),
        lastError: null
      }
      const store = await api.saveOverride(nextItem, draftContent)
      if (!mountedRef.current) return
      setItems(store.items)
      setEditorOpen(false)
      notify('ok', `已保存覆写「${cleanName}」`)
      void onApplied().catch(() => undefined)
    } catch (e) {
      if (mountedRef.current) setEditorErr(String(e))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleToggleEnabled = async (item: OverrideItem, nextEnabled: boolean) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const store = await api.toggleOverrideEnabled(item.id, nextEnabled)
      if (!mountedRef.current) return
      setItems(store.items)
      notify('ok', nextEnabled ? `已启用「${item.name}」` : `已停用「${item.name}」`)
      void onApplied().catch(() => undefined)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleMove = async (id: string, delta: -1 | 1) => {
    if (busyRef.current) return
    const idx = items.findIndex((i) => i.id === id)
    const targetIdx = idx + delta
    if (idx < 0 || targetIdx < 0 || targetIdx >= items.length) return
    const ordered = items.map((i) => i.id)
    const [moved] = ordered.splice(idx, 1)
    ordered.splice(targetIdx, 0, moved)
    busyRef.current = true
    setBusy(true)
    try {
      const store = await api.reorderOverrides(ordered)
      if (!mountedRef.current) return
      setItems(store.items)
      void onApplied().catch(() => undefined)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget || busyRef.current) return
    const target = deleteTarget
    setDeleteTarget(null)
    busyRef.current = true
    setBusy(true)
    try {
      const store = await api.deleteOverride(target.id)
      if (!mountedRef.current) return
      setItems(store.items)
      notify('ok', `已删除覆写「${target.name}」`)
      void onApplied().catch(() => undefined)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handlePreviewDiff = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const preview = await api.previewOverridesDiff(activeProfileId)
      if (!mountedRef.current) return
      setDiffPreview(preview)
      setDiffOpen(true)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleRunJsSandbox = async () => {
    const cleanName = draftName.trim()
    if (!cleanName) {
      setEditorErr('请先填写覆写名称后再运行 JS 沙箱')
      return
    }
    const pid = draftScope === 'profile' ? draftProfileId : activeProfileId
    if (!pid) {
      setSandboxStatus({ tone: 'err', text: '请先导入并选择目标订阅后再运行 JS 沙箱' })
      return
    }
    if (busyRef.current) return
    setEditorErr(null)
    busyRef.current = true
    setBusy(true)
    setSandboxStatus({ tone: 'running', text: '正在零网络 Web Worker 沙箱执行...' })
    try {
      const baseYaml = await api.getProfileYaml(pid)
      const res = await runJsOverrideInSandbox(baseYaml, draftContent)
      if (!mountedRef.current) return
      if (!res.ok || res.yaml === undefined) {
        setSandboxStatus({
          tone: 'err',
          text: `执行失败 (${res.elapsedMs}ms)：${res.error ?? '未知错误'}`
        })
        return
      }
      const overrideId = editingId ?? makeSafeOverrideId()
      const nextItem: OverrideItem = {
        id: overrideId,
        name: cleanName,
        kind: 'js',
        scope: draftScope,
        profileId: draftScope === 'profile' ? draftProfileId : null,
        enabled: draftEnabled,
        order: draftOrder,
        updatedAt: new Date().toISOString(),
        lastError: null
      }
      const store = await api.saveOverride(nextItem, draftContent)
      if (!mountedRef.current) return
      const saved = store.items.find((i) => i.id === overrideId)
      setEditingId(overrideId)
      if (saved) setDraftOrder(saved.order)
      setItems(store.items)
      await api.saveOverrideRenderedYaml(overrideId, pid, res.yaml)
      if (!mountedRef.current) return
      setSandboxStatus({
        tone: 'ok',
        text: `沙箱执行成功 (${res.elapsedMs}ms)，已保存补丁 (${res.yaml.length} 字符)`
      })
      void onApplied().catch(() => undefined)
    } catch (e) {
      if (mountedRef.current) {
        setSandboxStatus({ tone: 'err', text: `沙箱或保存失败：${String(e)}` })
      }
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <section
      data-testid="profiles-overrides-panel"
      className="sx-card p-4 sm:p-5 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[var(--ink)]">
            配置覆写（YAML 合并 / JS 沙箱）
          </h2>
          <p className="text-xs text-[var(--muted)] mt-0.5">
            在内核安全校验与规则注入前按顺序合并，支持 <code className="font-mono">+key</code> /{' '}
            <code className="font-mono">key+</code> / <code className="font-mono">-key</code>；JS 在无 eval 的零网络 Web Worker 内运行（1.5s 超时）。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="overrides-preview-diff-btn"
            disabled={busy}
            className="sx-btn text-xs"
            onClick={() => void handlePreviewDiff()}
          >
            <GitCompare className="w-3.5 h-3.5" />
            <span>预览差异</span>
          </button>
          <button
            type="button"
            data-testid="overrides-new-yaml-btn"
            disabled={busy}
            className="sx-btn sx-btn-primary text-xs"
            onClick={() => openCreateModal('yaml')}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新建 YAML 覆写</span>
          </button>
          <button
            type="button"
            data-testid="overrides-new-js-btn"
            disabled={busy}
            className="sx-btn text-xs"
            onClick={() => openCreateModal('js')}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新建 JS 覆写</span>
          </button>
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div role="status" className="text-xs text-[var(--ink-2)] py-4 text-center">
          加载配置覆写中...
        </div>
      ) : items.length === 0 ? (
        <div className="sx-card-subtle p-4 text-center text-xs text-[var(--ink-2)]">
          暂无配置覆写。点击右上角创建全局或指定订阅的 YAML / JS 沙箱覆写规则。
        </div>
      ) : (
        <div className="space-y-2" data-testid="overrides-list">
          {items.map((item, idx) => {
            const scopeLabel =
              item.scope === 'global'
                ? '全局'
                : `订阅: ${profileNameMap.get(item.profileId ?? '') ?? item.profileId ?? '-'}`
            return (
              <div
                key={item.id}
                data-testid={`override-row-${item.id}`}
                className="sx-card-subtle px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="flex-1 min-w-0 flex items-center gap-2">
                  <ToggleSwitch
                    checked={item.enabled}
                    disabled={busy}
                    ariaLabel={`切换覆写 ${item.name}`}
                    onChange={(next) => void handleToggleEnabled(item, next)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--ink)] truncate max-w-full">
                        {item.name}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-mono uppercase shrink-0">
                        {item.kind}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)] text-[var(--ink-2)] truncate max-w-full">
                        {scopeLabel}
                      </span>
                    </div>
                    {item.lastError && (
                      <div role="alert" className="text-[11px] text-[var(--red-ink)] mt-0.5 break-all">
                        最近异常：{item.lastError}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busy || idx === 0}
                    aria-label={`上移覆写 ${item.name}`}
                    className="sx-btn text-xs min-h-[28px] px-2 disabled:opacity-35"
                    onClick={() => void handleMove(item.id, -1)}
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={busy || idx === items.length - 1}
                    aria-label={`下移覆写 ${item.name}`}
                    className="sx-btn text-xs min-h-[28px] px-2 disabled:opacity-35"
                    onClick={() => void handleMove(item.id, 1)}
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`编辑覆写 ${item.name}`}
                    className="sx-btn text-xs min-h-[28px] px-2"
                    onClick={() => void openEditModal(item)}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`删除覆写 ${item.name}`}
                    className="sx-btn text-xs min-h-[28px] px-2 text-[var(--red-ink)]"
                    onClick={() => setDeleteTarget(item)}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Override Editor Modal */}
      <Modal
        open={editorOpen}
        title={editingId ? '编辑配置覆写' : '新建配置覆写'}
        subtitle={
          draftKind === 'yaml'
            ? '支持 +key (前置) / key+ (追加) / -key (删除) 与递归映射合并'
            : '仅允许在无 eval 的零网络 Web Worker 沙箱执行 function main(config) { return config; }'
        }
        onClose={() => {
          if (!busy) setEditorOpen(false)
        }}
        closeDisabled={busy}
        widthClass="max-w-3xl"
        footer={
          <>
            <button
              type="button"
              disabled={busy}
              className="sx-btn disabled:opacity-45"
              onClick={() => setEditorOpen(false)}
            >
              取消
            </button>
            {draftKind === 'js' && (
              <button
                type="button"
                data-testid="override-run-sandbox-btn"
                disabled={busy}
                className="sx-btn"
                onClick={() => void handleRunJsSandbox()}
              >
                <Play className="w-3.5 h-3.5" />
                <span>在沙箱运行并缓存</span>
              </button>
            )}
            <button
              type="button"
              data-testid="override-save-btn"
              disabled={busy}
              className="sx-btn sx-btn-primary"
              onClick={() => void handleSave()}
            >
              保存覆写
            </button>
          </>
        }
      >
        <div className="space-y-3">
          {editorErr && (
            <div
              id="override-editor-error"
              role="alert"
              data-testid="override-editor-error"
              className="text-xs text-[var(--red-ink)] bg-[var(--red-bg)] px-3 py-2 rounded-lg"
            >
              {editorErr}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="override-name-input" className="block text-xs text-[var(--muted)] mb-1">
                覆写名称
              </label>
              <input
                id="override-name-input"
                data-testid="override-name-input"
                type="text"
                disabled={busy}
                aria-invalid={editorErr ? true : undefined}
                aria-describedby={editorErr ? 'override-editor-error' : undefined}
                className="sx-input text-xs disabled:opacity-60"
                placeholder="例如：直连规则追加"
                value={draftName}
                onChange={(e) => {
                  setDraftName(e.target.value)
                  if (editorErr) setEditorErr(null)
                }}
              />
            </div>
            <div>
              <span className="block text-xs text-[var(--muted)] mb-1">覆写类型</span>
              <SegmentedTabs<OverrideKind>
                fullWidth
                size="xs"
                role="group"
                ariaLabel="覆写类型"
                value={draftKind}
                onChange={(k) => {
                  if (editingId || busy) return
                  setDraftKind(k)
                  if (
                    !draftContent.trim() ||
                    draftContent === DEFAULT_YAML_SNIPPET ||
                    draftContent === DEFAULT_JS_SNIPPET
                  ) {
                    setDraftContent(k === 'yaml' ? DEFAULT_YAML_SNIPPET : DEFAULT_JS_SNIPPET)
                  }
                  setSandboxStatus(null)
                }}
                options={[
                  { value: 'yaml', label: 'YAML 合并', disabled: busy || (Boolean(editingId) && draftKind !== 'yaml') },
                  { value: 'js', label: 'JS 沙箱', disabled: busy || (Boolean(editingId) && draftKind !== 'js') }
                ]}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedTabs<OverrideScope>
              size="xs"
              role="group"
              ariaLabel="覆写作用域"
              value={draftScope}
              onChange={(s) => {
                if (busy) return
                setDraftScope(s)
                setSandboxStatus(null)
                if (s === 'profile' && !draftProfileId) {
                  setDraftProfileId(activeProfileId ?? profiles[0]?.id ?? '')
                }
              }}
              options={[
                { value: 'global', label: '全部订阅生效', disabled: busy },
                { value: 'profile', label: '指定订阅', disabled: busy || profiles.length === 0 }
              ]}
            />
            <div className="flex items-center gap-2 text-xs text-[var(--ink-2)]">
              <span>启用</span>
              <ToggleSwitch
                checked={draftEnabled}
                disabled={busy}
                ariaLabel="启用该配置覆写"
                onChange={setDraftEnabled}
              />
            </div>
          </div>

          {draftScope === 'profile' && (
            <div data-testid="override-profile-select-wrap">
              <span className="block text-xs text-[var(--muted)] mb-1">目标订阅</span>
              <CSelect
                ariaLabel="选择覆写目标订阅"
                value={draftProfileId}
                disabled={busy}
                options={profileOptions}
                onChange={(v) => {
                  setDraftProfileId(v)
                  setSandboxStatus(null)
                }}
              />
            </div>
          )}

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
              <label htmlFor="override-content-editor" className="block text-xs text-[var(--muted)]">
                {draftKind === 'yaml' ? 'YAML 覆写内容' : 'JS 沙箱脚本（声明 main(config)）'}
              </label>
              {draftKind === 'yaml' && (
                <div className="flex flex-wrap items-center gap-1" data-testid="override-yaml-presets">
                  {YAML_OVERRIDE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={busy}
                      data-testid={`override-preset-${preset.id}`}
                      className="text-[11px] px-2 py-0.5 rounded bg-[var(--surface-2)] border border-[var(--line)] text-[var(--ink-2)] hover:text-[var(--brand-text)] hover:border-[var(--brand)] cursor-pointer disabled:opacity-45"
                      onClick={() => {
                        if (!draftName.trim()) setDraftName(preset.label)
                        setDraftContent(preset.content)
                        if (editorErr) setEditorErr(null)
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <CodeEditor
              id="override-content-editor"
              testId="override-content-editor"
              ariaLabel={draftKind === 'yaml' ? 'YAML 覆写内容' : 'JS 沙箱脚本'}
              language={draftKind}
              value={draftContent}
              disabled={busy}
              minRows={12}
              maxHeightClass="max-h-[420px]"
              onChange={(next) => {
                setDraftContent(next)
                if (sandboxStatus) setSandboxStatus(null)
              }}
            />
          </div>

          {sandboxStatus && (
            <div
              role={sandboxStatus.tone === 'err' ? 'alert' : 'status'}
              data-testid="override-sandbox-status"
              className={`text-[11px] px-3 py-2 rounded-lg ${
                sandboxStatus.tone === 'ok'
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  : sandboxStatus.tone === 'err'
                    ? 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                    : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
              }`}
            >
              {sandboxStatus.text}
            </div>
          )}
        </div>
      </Modal>

      {/* Diff Preview Modal */}
      <Modal
        open={diffOpen}
        title="配置覆写差异预览"
        subtitle={
          diffPreview
            ? `原 ${diffPreview.beforeLines} 行 → 后 ${diffPreview.afterLines} 行 · 已应用 ${diffPreview.appliedIds.length} 条${diffPreview.truncated ? '（已截断）' : ''}`
            : undefined
        }
        onClose={() => setDiffOpen(false)}
        widthClass="max-w-3xl"
      >
        <div className="space-y-2" data-testid="override-diff-modal">
          {diffPreview && diffPreview.skipped.length > 0 && (
            <div className="text-[11px] text-[var(--amber-ink)] bg-[var(--amber-bg)] px-3 py-2 rounded-lg">
              跳过项：{diffPreview.skipped.join('；')}
            </div>
          )}
          <pre className="text-[11px] font-mono leading-relaxed bg-[var(--surface-2)] p-3 rounded-lg overflow-x-auto max-h-[55vh] text-[var(--ink-2)] whitespace-pre">
            {diffPreview?.diff ?? '（无差异）'}
          </pre>
        </div>
      </Modal>

      {/* Delete Confirmation Modal */}
      <Modal
        open={deleteTarget !== null}
        title="确认删除配置覆写"
        subtitle={deleteTarget?.name}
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
              data-testid="override-confirm-delete-btn"
              disabled={busy}
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed"
              onClick={() => void handleConfirmDelete()}
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)]">
          删除后将同步移除覆写源文件及其 JS 沙箱补丁缓存，并自动重新合成运行时配置。
        </p>
      </Modal>
    </section>
  )
}
