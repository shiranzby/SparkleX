import yaml from 'js-yaml'
import {
  ArrowDown,
  ArrowUp,
  Check,
  Edit3,
  GripVertical,
  Layers,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso } from 'react-virtuoso'
import { CSelect } from '../components/CSelect'
import { useScrollParent } from '../components/Layout'
import { OutboundTargetPicker } from '../components/OutboundTargetPicker'
import { RuleMatchSimulatorCard } from '../components/RuleMatchSimulatorCard'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { api, isTauriEnv } from '../services/api'
import { getCachedRulesRuntime, setCachedRulesRuntime } from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import type { ParsedRuleRow, RuleProviderView, UserRuleOverride } from '../types/sparklex'

interface RulesFormDraft {
  newType: string
  newPayload: string
  newTarget: string
  newNoResolve: boolean
  newComment: string
}

let savedRulesFormDraft: RulesFormDraft = {
  newType: 'DOMAIN-SUFFIX',
  newPayload: '',
  newTarget: 'PROXY',
  newNoResolve: false,
  newComment: ''
}

let savedUserRulesDraft: { baseJson: string; draft: UserRuleOverride[] } | null = null

export interface ParsedRule {
  kind: string
  payload: string
  target: string
  raw: string
  isProcess: boolean
}

function splitTopLevelCommas(raw: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of raw) {
    if (ch === '(') depth += 1
    else if (ch === ')' && depth > 0) depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  parts.push(cur.trim())
  return parts
}

export function parseRulesFromYaml(rawYaml: string): ParsedRule[] {
  if (!rawYaml.trim()) return []
  let parsed: unknown
  try {
    parsed = yaml.load(rawYaml)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return []
  }
  const rulesRaw = (parsed as { rules?: unknown }).rules
  if (!Array.isArray(rulesRaw)) return []

  const out: ParsedRule[] = []
  for (const item of rulesRaw) {
    if (typeof item !== 'string') continue
    const raw = item.trim()
    if (!raw) continue
    const parts = splitTopLevelCommas(raw)
    const kind = parts[0] || ''
    const payload = parts.length >= 3 ? parts[1] : ''
    const target = parts.length >= 3 ? parts.slice(2).join(',') : parts[1] || ''
    out.push({
      kind,
      payload,
      target,
      raw,
      isProcess: kind.toUpperCase().startsWith('PROCESS-')
    })
  }
  return out
}

const RULE_TYPE_OPTIONS = [
  { value: 'DOMAIN-SUFFIX', label: '域名后缀 (DOMAIN-SUFFIX)' },
  { value: 'DOMAIN', label: '完整域名 (DOMAIN)' },
  { value: 'DOMAIN-KEYWORD', label: '域名关键词 (DOMAIN-KEYWORD)' },
  { value: 'DOMAIN-REGEX', label: '域名正则 (DOMAIN-REGEX)' },
  { value: 'IP-CIDR', label: 'IPv4 网段 (IP-CIDR)' },
  { value: 'IP-CIDR6', label: 'IPv6 网段 (IP-CIDR6)' },
  { value: 'SRC-IP-CIDR', label: '来源网段 (SRC-IP-CIDR)' },
  { value: 'PROCESS-NAME', label: '进程名 (PROCESS-NAME)' },
  { value: 'PROCESS-PATH', label: '进程路径 (PROCESS-PATH)' },
  { value: 'GEOIP', label: '国家/地区 (GEOIP)' },
  { value: 'GEOSITE', label: '域名集合 (GEOSITE)' },
  { value: 'DST-PORT', label: '目标端口 (DST-PORT)' },
  { value: 'SRC-PORT', label: '来源端口 (SRC-PORT)' },
  { value: 'NETWORK', label: '传输协议 (NETWORK)' },
  { value: 'MATCH', label: '兜底规则 (MATCH)' }
]

const SUPPORTED_OVERRIDE_TYPES = new Set(RULE_TYPE_OPTIONS.map((o) => o.value))
const SUPPORTS_NO_RESOLVE = new Set(['IP-CIDR', 'IP-CIDR6', 'SRC-IP-CIDR', 'GEOIP'])

export function RulesPage() {
  const {
    profiles,
    proxies,
    chains,
    userRules,
    pageFilterIntent,
    consumePageFilterIntent,
    notify
  } = useAppStore()
  const activeProfileId = profiles.activeId
  const scrollParent = useScrollParent()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Visual zero-YAML overrides draft (persists across tab/page unmounts while dirty)
  const initialUserRulesJson = useMemo(() => JSON.stringify(userRules), [userRules])
  const [draft, setDraft] = useState<UserRuleOverride[]>(() =>
    savedUserRulesDraft && savedUserRulesDraft.baseJson === initialUserRulesJson
      ? savedUserRulesDraft.draft
      : userRules
  )
  const [draftBaseJson, setDraftBaseJson] = useState<string>(() =>
    savedUserRulesDraft && savedUserRulesDraft.baseJson === initialUserRulesJson
      ? savedUserRulesDraft.baseJson
      : initialUserRulesJson
  )
  const prevUserRulesJsonRef = useRef(initialUserRulesJson)
  const draftLatestRef = useRef(draft)
  draftLatestRef.current = draft
  const editorCardRef = useRef<HTMLDivElement>(null)
  const [newType, setNewType] = useState(savedRulesFormDraft.newType)
  const [newPayload, setNewPayload] = useState(savedRulesFormDraft.newPayload)
  const [newTarget, setNewTarget] = useState(savedRulesFormDraft.newTarget)
  const [newNoResolve, setNewNoResolve] = useState(savedRulesFormDraft.newNoResolve)
  const [newComment, setNewComment] = useState(savedRulesFormDraft.newComment)
  const [savingOverrides, setSavingOverrides] = useState(false)
  const savingOverridesRef = useRef(false)

  useEffect(() => {
    savedRulesFormDraft = { newType, newPayload, newTarget, newNoResolve, newComment }
  }, [newType, newPayload, newTarget, newNoResolve, newComment])

  // Bottom runtime rules / rule-providers tabs
  const [bottomTab, setBottomTab] = useState<'active' | 'providers'>('active')
  const [parsedRules, setParsedRules] = useState<ParsedRule[]>(
    () => getCachedRulesRuntime(activeProfileId)?.parsedRules ?? []
  )
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (pageFilterIntent?.page === 'rules') {
      const q = consumePageFilterIntent('rules')
      if (q !== null) {
        setQuery(q)
        setKindFilter('ALL')
        setOnlyAppRules(false)
        setBottomTab('active')
      }
    }
  }, [pageFilterIntent, consumePageFilterIntent])
  const [onlyAppRules, setOnlyAppRules] = useState(false)
  const [kindFilter, setKindFilter] = useState<string>('ALL')
  const [providers, setProviders] = useState<RuleProviderView[]>(
    () => getCachedRulesRuntime(activeProfileId)?.providers ?? []
  )
  const [updatingProvider, setUpdatingProvider] = useState<string | null>(null)
  const [updatingAllProviders, setUpdatingAllProviders] = useState(false)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [editRuleType, setEditRuleType] = useState('DOMAIN-SUFFIX')
  const [editRulePayload, setEditRulePayload] = useState('')
  const [editRuleComment, setEditRuleComment] = useState('')

  const draftIds = useMemo(() => draft.map((r) => r.id), [draft])
  const draftById = useMemo(() => new Map(draft.map((r) => [r.id, r])), [draft])
  const ruleReorder = usePointerReorder({
    groupId: 'user-rules',
    items: draftIds,
    disabled: editingRuleId !== null || draft.length <= 1,
    onReorder: (nextIds) => {
      setDraft((prev) => {
        const map = new Map(prev.map((r) => [r.id, r]))
        return nextIds.map((id) => map.get(id)).filter((r): r is UserRuleOverride => Boolean(r))
      })
    }
  })

  useEffect(() => {
    if (editingRuleId !== null && !draft.some((r) => r.id === editingRuleId)) {
      setEditingRuleId(null)
    }
  }, [draft, editingRuleId])

  const dirty = useMemo(
    () => JSON.stringify(draft) !== initialUserRulesJson,
    [draft, initialUserRulesJson]
  )

  useEffect(() => {
    const prevBase = prevUserRulesJsonRef.current
    if (initialUserRulesJson !== prevBase) {
      prevUserRulesJsonRef.current = initialUserRulesJson
      const curJson = JSON.stringify(draftLatestRef.current)
      if (curJson === prevBase || curJson === initialUserRulesJson) {
        savedUserRulesDraft = null
        setDraft(userRules)
        setDraftBaseJson(initialUserRulesJson)
      } else {
        notify(
          'info',
          '后台覆写规则已变更，当前未保存草稿已保留（请核对后保存或点击「撤销修改」同步）'
        )
      }
    }
  }, [initialUserRulesJson, userRules, notify])

  useEffect(() => {
    const draftJson = JSON.stringify(draft)
    savedUserRulesDraft =
      draftJson === initialUserRulesJson ? null : { baseJson: draftBaseJson, draft }
  }, [draft, draftBaseJson, initialUserRulesJson])

  const activeProfileIdRef = useRef(activeProfileId)
  activeProfileIdRef.current = activeProfileId
  const rulesReqSeqRef = useRef(0)
  const providersReqSeqRef = useRef(0)

  const loadRuntimeYaml = useCallback(async () => {
    const reqSeq = ++rulesReqSeqRef.current
    const reqProfileId = activeProfileId
    try {
      if (isTauriEnv()) {
        const rows = await api.getParsedRules()
        if (reqSeq !== rulesReqSeqRef.current || activeProfileIdRef.current !== reqProfileId) return
        setParsedRules(rows)
        setCachedRulesRuntime(reqProfileId, { parsedRules: rows })
      } else {
        const txt = await api.getRuntimeYaml()
        if (reqSeq !== rulesReqSeqRef.current || activeProfileIdRef.current !== reqProfileId) return
        const parsed = parseRulesFromYaml(txt)
        setParsedRules(parsed)
        const asRows: ParsedRuleRow[] = parsed.map((r, index) => ({
          ...r,
          index,
          noResolve: r.raw.toLowerCase().includes('no-resolve')
        }))
        setCachedRulesRuntime(reqProfileId, { parsedRules: asRows })
      }
    } catch {
      if (reqSeq !== rulesReqSeqRef.current || activeProfileIdRef.current !== reqProfileId) return
      setParsedRules([])
      setCachedRulesRuntime(reqProfileId, { parsedRules: [] })
    }
  }, [activeProfileId])

  const loadProviders = useCallback(async () => {
    const reqSeq = ++providersReqSeqRef.current
    const reqProfileId = activeProfileId
    try {
      const list = await api.getRuleProviders()
      if (reqSeq !== providersReqSeqRef.current || activeProfileIdRef.current !== reqProfileId) return
      setProviders(list)
      setCachedRulesRuntime(reqProfileId, { providers: list })
    } catch {
      if (reqSeq !== providersReqSeqRef.current || activeProfileIdRef.current !== reqProfileId) return
      setProviders([])
      setCachedRulesRuntime(reqProfileId, { providers: [] })
    }
  }, [activeProfileId])

  useEffect(() => {
    void loadRuntimeYaml()
    void loadProviders()
  }, [loadRuntimeYaml, loadProviders])

  useEffect(() => {
    if (bottomTab === 'providers') {
      void loadProviders()
    }
  }, [bottomTab, loadProviders])

  const handleAddDraftRule = () => {
    const rtype = newType.trim().toUpperCase()
    const payload = rtype === 'MATCH' ? '' : newPayload.trim()
    if (rtype !== 'MATCH' && !payload) {
      notify('err', '请输入匹配域名、IP 或进程内容')
      return
    }
    if (/[,\x00-\x1f\x7f]/.test(payload) || /[\x00-\x1f\x7f]/.test(newComment)) {
      notify('err', '规则内容或备注包含非法字符（逗号或控制字符）')
      return
    }
    if (rtype === 'MATCH' && draft.some((r) => r.ruleType.toUpperCase() === 'MATCH')) {
      notify('err', '已存在 MATCH 兜底规则，请先修改或删除现有兜底规则')
      return
    }
    const item: UserRuleOverride = {
      id: `ur-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      enabled: true,
      ruleType: rtype,
      payload,
      target: newTarget,
      noResolve: SUPPORTS_NO_RESOLVE.has(rtype) ? newNoResolve : false,
      comment: newComment.trim()
    }
    setDraft((prev) => [item, ...prev])
    setNewPayload('')
    setNewComment('')
  }

  const moveDraftRule = (id: string, delta: -1 | 1) => {
    setDraft((prev) => {
      const idx = prev.findIndex((r) => r.id === id)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.length) return prev
      const copy = [...prev]
      const [item] = copy.splice(idx, 1)
      copy.splice(nextIdx, 0, item)
      return copy
    })
  }

  const saveOverridesRef = useRef<() => Promise<void>>(async () => undefined)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey) return
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 's') return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      if (!dirty || savingOverridesRef.current || savingOverrides) return
      e.preventDefault()
      void saveOverridesRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dirty, savingOverrides])

  const handleSaveOverrides = async () => {
    if (savingOverridesRef.current) return
    if (editingRuleId !== null) {
      notify('info', '请先保存或取消当前行内编辑后再热重载')
      return
    }
    savingOverridesRef.current = true
    setSavingOverrides(true)
    const submittedDraft = draft
    const submittedJson = JSON.stringify(submittedDraft)
    try {
      const saved = await api.saveUserRules(submittedDraft)
      const savedJson = JSON.stringify(saved)
      prevUserRulesJsonRef.current = savedJson
      if (JSON.stringify(draftLatestRef.current) === submittedJson) {
        savedUserRulesDraft = null
      }
      useAppStore.setState({ userRules: saved })
      if (mountedRef.current) {
        setDraftBaseJson(savedJson)
        if (JSON.stringify(draftLatestRef.current) === submittedJson) {
          setDraft(saved)
        }
      }
      await loadRuntimeYaml()
      notify('ok', '自定义覆写规则已保存并热重载')
    } catch (e) {
      notify('err', String(e))
    } finally {
      savingOverridesRef.current = false
      if (mountedRef.current) setSavingOverrides(false)
    }
  }
  saveOverridesRef.current = handleSaveOverrides

  const handleUpdateProvider = async (name: string) => {
    setUpdatingProvider(name)
    try {
      await api.updateRuleProvider(name)
      await loadProviders()
      notify('ok', `规则集合「${name}」已更新`)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setUpdatingProvider(null)
    }
  }

  const handleUpdateAllProviders = async () => {
    if (providers.length === 0) return
    setUpdatingAllProviders(true)
    try {
      const res = await Promise.allSettled(providers.map((pv) => api.updateRuleProvider(pv.name)))
      await loadProviders()
      const ok = res.filter((r) => r.status === 'fulfilled').length
      const firstErr = res.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (ok === providers.length) {
        notify('ok', `规则集合已更新 ${ok} / ${providers.length}`)
      } else if (ok === 0) {
        notify(
          'err',
          `规则集合全部更新失败（0 / ${providers.length}）：${firstErr ? String(firstErr.reason) : '未知错误'}`
        )
      } else {
        notify(
          'info',
          `规则集合已更新 ${ok} / ${providers.length}（首个失败：${firstErr ? String(firstErr.reason) : '未知错误'}）`
        )
      }
    } catch (e) {
      notify('err', `刷新规则集合失败：${String(e)}`)
    } finally {
      setUpdatingAllProviders(false)
    }
  }

  const startEditDraftRule = (rule: UserRuleOverride) => {
    setEditingRuleId(rule.id)
    setEditRuleType(rule.ruleType)
    setEditRulePayload(rule.payload)
    setEditRuleComment(rule.comment || '')
  }

  const saveEditDraftRule = () => {
    if (!editingRuleId) return
    const nextType = editRuleType.trim().toUpperCase()
    const nextPayload = nextType === 'MATCH' ? '' : editRulePayload.trim()
    if (nextType !== 'MATCH' && !nextPayload) {
      notify('err', '请输入匹配域名、IP 或进程内容')
      return
    }
    if (/[,\x00-\x1f\x7f]/.test(nextPayload) || /[\x00-\x1f\x7f]/.test(editRuleComment)) {
      notify('err', '规则内容或备注包含非法字符（逗号或控制字符）')
      return
    }
    if (
      nextType === 'MATCH' &&
      draft.some((r) => r.id !== editingRuleId && r.ruleType.toUpperCase() === 'MATCH')
    ) {
      notify('err', '已存在 MATCH 兜底规则，请先修改或删除现有兜底规则')
      return
    }
    setDraft((prev) =>
      prev.map((r) =>
        r.id === editingRuleId
          ? {
              ...r,
              ruleType: nextType,
              payload: nextPayload,
              noResolve: SUPPORTS_NO_RESOLVE.has(nextType) ? r.noResolve : false,
              comment: editRuleComment.trim()
            }
          : r
      )
    )
    setEditingRuleId(null)
  }

  const rules = parsedRules

  const topRuleKinds = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of rules) {
      const k = r.kind.toUpperCase()
      if (!k) continue
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
  }, [rules])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rules.filter((r) => {
      if (onlyAppRules && !r.isProcess) return false
      if (kindFilter !== 'ALL' && r.kind.toUpperCase() !== kindFilter) return false
      if (!q) return true
      const unquotedPayload = r.payload.replace(/^['"]|['"]$/g, '').toLowerCase()
      const kindLower = r.kind.toLowerCase()
      const targetLower = r.target.toLowerCase()
      const normalized = [kindLower, unquotedPayload, targetLower].filter(Boolean).join(',')
      const compactNormalized = [kindLower.replace(/-/g, ''), unquotedPayload, targetLower]
        .filter(Boolean)
        .join(',')
      const qCompact = q.replace(/^([^,]+),/, (_, k: string) => `${k.trim().replace(/-/g, '')},`)
      return (
        r.raw.toLowerCase().includes(q) ||
        normalized.includes(q) ||
        compactNormalized.includes(qCompact) ||
        kindLower.includes(q) ||
        r.payload.toLowerCase().includes(q) ||
        targetLower.includes(q)
      )
    })
  }, [rules, query, onlyAppRules, kindFilter])

  const canUseNoResolve = SUPPORTS_NO_RESOLVE.has(newType)

  return (
    <div className="space-y-4">
      {/* Rule Overrides Card */}
      <div ref={editorCardRef} className="sx-card p-4 space-y-3.5" data-testid="visual-rules-editor">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[var(--brand)]" />
              <span>自定义覆写规则</span>
              {dirty && (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-[var(--amber-bg)] text-[var(--amber-ink)] font-medium">
                  草稿未保存
                </span>
              )}
            </div>
            <div className="text-[11px] text-[var(--muted)] mt-0.5">
              选择规则类型、匹配内容并级联选择代理组或组内具体节点，自动插入订阅规则之前
            </div>
          </div>

          <div className="flex items-center gap-2">
            {dirty && (
              <button
                type="button"
                className="sx-btn text-xs"
                onClick={() => {
                  setEditingRuleId(null)
                  savedUserRulesDraft = null
                  setDraftBaseJson(initialUserRulesJson)
                  setDraft(userRules)
                }}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>撤销修改</span>
              </button>
            )}
            <button
              type="button"
              disabled={savingOverrides}
              className="sx-btn sx-btn-primary text-xs"
              onClick={() => void handleSaveOverrides()}
            >
              <Save className="w-3.5 h-3.5" />
              <span>{savingOverrides ? '热重载中...' : '保存并热重载'}</span>
            </button>
          </div>
        </div>

        {/* Responsive Grid Quick-Add Form */}
        <div className="sx-card-subtle p-2.5 grid grid-cols-1 sm:grid-cols-2 2xl:grid-cols-[10rem_minmax(10rem,1.4fr)_11.5rem_minmax(7rem,0.8fr)_auto] gap-2 items-center">
          <div className="min-w-0">
            <CSelect
              value={newType}
              options={RULE_TYPE_OPTIONS}
              ariaLabel="新规则类型"
              testId="user-rule-type-select"
              onChange={(v) => {
                setNewType(v)
                if (v === 'MATCH') setNewPayload('')
              }}
            />
          </div>

          <input
            type="text"
            aria-label="匹配内容"
            disabled={newType === 'MATCH'}
            className="sx-input font-mono text-xs min-w-0 disabled:opacity-55"
            placeholder={newType === 'MATCH' ? 'MATCH 无需填写匹配内容' : '域名 / IP 网段 / 进程名'}
            value={newPayload}
            onChange={(e) => setNewPayload(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') handleAddDraftRule()
            }}
          />

          <div className="min-w-0">
            <OutboundTargetPicker
              value={newTarget}
              proxies={proxies}
              chains={chains}
              ariaLabel="新规则出口"
              testId="user-rule-target-select"
              onChange={setNewTarget}
            />
          </div>

          <input
            type="text"
            aria-label="可选备注"
            className="sx-input text-xs min-w-0"
            placeholder="可选备注"
            value={newComment}
            onChange={(e) => setNewComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') handleAddDraftRule()
            }}
          />

          <div className="flex items-center justify-end gap-1.5 sm:col-span-2 2xl:col-span-1">
            {canUseNoResolve && (
              <button
                type="button"
                aria-pressed={newNoResolve}
                aria-label="跳过本地 DNS 解析 no-resolve"
                onClick={() => setNewNoResolve((v) => !v)}
                className={`sx-btn text-[11px] font-mono px-2.5 shrink-0 whitespace-nowrap ${
                  newNoResolve
                    ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                    : 'text-[var(--muted)]'
                }`}
                title="IP / GEOIP 类规则跳过本地 DNS 解析"
              >
                no-resolve
              </button>
            )}

            <button
              type="button"
              className="sx-btn sx-btn-primary text-xs px-3 shrink-0 whitespace-nowrap"
              onClick={handleAddDraftRule}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>添加规则</span>
            </button>
          </div>
        </div>

        {/* User Override Rules List */}
        {draft.length === 0 ? (
          <div className="py-4 text-center text-xs text-[var(--muted)]">
            暂无自定义覆写规则；在上方填选即可直接覆写订阅分流。
          </div>
        ) : (
          <div className="space-y-1.5" data-testid="user-rules-list">
            {(ruleReorder.previewOrder ?? draftIds).map((id, idx) => {
              const rule = draftById.get(id)
              if (!rule) return null
              const isEditing = editingRuleId === rule.id
              const dragProps = ruleReorder.bindDragSource(rule.id)
              return (
                <div
                  key={rule.id}
                  data-reorder-group={isEditing ? undefined : dragProps['data-reorder-group']}
                  data-reorder-id={isEditing ? undefined : dragProps['data-reorder-id']}
                  data-reorder-dragging={isEditing ? undefined : dragProps['data-reorder-dragging']}
                  className={`sx-card-subtle px-3 py-2 flex flex-wrap items-center justify-between gap-2.5 text-xs transition-opacity ${
                    rule.enabled ? '' : 'opacity-60'
                  }`}
                >
                  {isEditing ? (
                    <div className="flex flex-wrap items-center gap-2 flex-1">
                      <div className="w-40 shrink-0">
                        <CSelect
                          value={editRuleType}
                          options={RULE_TYPE_OPTIONS}
                          ariaLabel="编辑规则类型"
                          onChange={(v) => {
                            setEditRuleType(v)
                            if (v === 'MATCH') setEditRulePayload('')
                          }}
                        />
                      </div>
                      <input
                        type="text"
                        aria-label="编辑规则匹配内容"
                        disabled={editRuleType === 'MATCH'}
                        className="sx-input font-mono text-xs flex-1 min-w-[140px]"
                        value={editRulePayload}
                        onChange={(e) => setEditRulePayload(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') saveEditDraftRule()
                          if (e.key === 'Escape') setEditingRuleId(null)
                        }}
                      />
                      <input
                        type="text"
                        aria-label="编辑规则备注"
                        placeholder="备注"
                        className="sx-input text-xs w-32"
                        value={editRuleComment}
                        onChange={(e) => setEditRuleComment(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') saveEditDraftRule()
                          if (e.key === 'Escape') setEditingRuleId(null)
                        }}
                      />
                      <button
                        type="button"
                        aria-label="保存行内规则修改"
                        className="sx-btn sx-btn-primary p-1.5"
                        onClick={saveEditDraftRule}
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="取消行内规则修改"
                        className="sx-btn p-1.5"
                        onClick={() => setEditingRuleId(null)}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <span
                          role="button"
                          tabIndex={-1}
                          aria-label={`拖拽排序规则 ${rule.payload || rule.ruleType}`}
                          title="按住拖拽排序"
                          onPointerDown={dragProps.onPointerDown}
                          onPointerUp={dragProps.onPointerUp}
                          className="inline-flex items-center p-0.5 rounded text-[var(--muted)] hover:text-[var(--ink)] cursor-grab active:cursor-grabbing shrink-0 touch-none"
                        >
                          <GripVertical className="w-3.5 h-3.5" />
                        </span>
                        <span className="text-[11px] font-mono text-[var(--muted)] w-5 num shrink-0">
                          #{idx + 1}
                        </span>
                        <ToggleSwitch
                          checked={rule.enabled}
                          ariaLabel={`启用规则 ${rule.payload || rule.ruleType}`}
                          onChange={(checked) =>
                            setDraft((prev) =>
                              prev.map((r) => (r.id === rule.id ? { ...r, enabled: checked } : r))
                            )
                          }
                        />
                        <span className="px-2 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] font-mono font-medium shrink-0">
                          {rule.ruleType}
                        </span>
                        <span className="font-mono text-[var(--ink)] truncate">
                          {rule.ruleType === 'MATCH' ? '全部未匹配兜底' : rule.payload}
                        </span>
                        {SUPPORTS_NO_RESOLVE.has(rule.ruleType.toUpperCase()) && (
                          <button
                            type="button"
                            aria-label={`切换 ${rule.payload || rule.ruleType} 的 no-resolve`}
                            aria-pressed={Boolean(rule.noResolve)}
                            title="点击切换 no-resolve（跳过 DNS 解析）"
                            onClick={() =>
                              setDraft((prev) =>
                                prev.map((r) =>
                                  r.id === rule.id ? { ...r, noResolve: !r.noResolve } : r
                                )
                              )
                            }
                            className={`text-[10px] px-1.5 py-0.5 rounded font-mono shrink-0 border cursor-pointer transition-colors ${
                              rule.noResolve
                                ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] border-[var(--brand)]/40 font-medium'
                                : 'bg-[var(--surface)] text-[var(--muted)] border-[var(--line)] hover:border-[var(--line-strong)]'
                            }`}
                          >
                            no-resolve
                          </button>
                        )}
                        {rule.comment && (
                          <span className="text-[11px] text-[var(--muted)] truncate">· {rule.comment}</span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <div className="w-44">
                          <OutboundTargetPicker
                            value={rule.target}
                            proxies={proxies}
                            chains={chains}
                            ariaLabel={`规则出口 ${rule.payload || rule.ruleType}`}
                            onChange={(nextTarget) =>
                              setDraft((prev) =>
                                prev.map((r) => (r.id === rule.id ? { ...r, target: nextTarget } : r))
                              )
                            }
                          />
                        </div>
                        <button
                          type="button"
                          className="sx-btn p-1.5"
                          aria-label={`编辑覆写规则 ${rule.payload || rule.ruleType}`}
                          title="编辑覆写规则"
                          onClick={() => startEditDraftRule(rule)}
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          className="sx-btn p-1.5"
                          disabled={idx === 0}
                          aria-label={`上移优先级 ${rule.payload || rule.ruleType}`}
                          title="上移优先级"
                          onClick={() => moveDraftRule(rule.id, -1)}
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          className="sx-btn p-1.5"
                          disabled={idx === draft.length - 1}
                          aria-label={`下移优先级 ${rule.payload || rule.ruleType}`}
                          title="下移优先级"
                          onClick={() => moveDraftRule(rule.id, 1)}
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          className="sx-btn p-1.5 text-[var(--red-ink)]"
                          aria-label={`删除覆写规则 ${rule.payload || rule.ruleType}`}
                          title="删除覆写规则"
                          onClick={() => {
                            if (editingRuleId === rule.id) setEditingRuleId(null)
                            setDraft((prev) => prev.filter((r) => r.id !== rule.id))
                          }}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Runtime Rules Overview + Rule Providers Tab */}
      <div className="sx-card p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 flex-1 min-w-[220px]">
            <SegmentedTabs<'active' | 'providers'>
              role="group"
              size="sm"
              ariaLabel="生效规则视图"
              value={bottomTab}
              onChange={setBottomTab}
              testId="rules-bottom-tabs"
              options={[
                { value: 'active', label: '生效规则总览' },
                { value: 'providers', label: `规则集合 (${providers.length})`, icon: Layers }
              ]}
            />

            {bottomTab === 'active' && (
              <>
                <div className="relative flex-1 max-w-sm">
                  <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    className="sx-input pl-8"
                    data-page-search="true"
                    placeholder="搜索规则类型、进程、域名或出口..."
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
                <span className="text-xs text-[var(--muted)] num shrink-0">
                  共 {filtered.length} / {rules.length} 条
                </span>
              </>
            )}
          </div>

          {bottomTab === 'active' ? (
            <div className="flex items-center gap-2.5 text-xs">
              <ToggleSwitch
                checked={onlyAppRules}
                onChange={setOnlyAppRules}
                ariaLabel="仅看置顶应用分流规则"
                testId="only-app-rules-toggle"
              />
              <span>仅看置顶应用分流规则（PROCESS-*）</span>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={updatingAllProviders || providers.length === 0}
                className="sx-btn sx-btn-primary text-xs"
                onClick={() => void handleUpdateAllProviders()}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${updatingAllProviders ? 'animate-spin' : ''}`} />
                <span>全部更新</span>
              </button>
              <button type="button" className="sx-btn text-xs" onClick={() => void loadProviders()}>
                <RefreshCw className="w-3.5 h-3.5" />
                <span>刷新集合</span>
              </button>
            </div>
          )}
        </div>

        {bottomTab === 'active' && topRuleKinds.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setKindFilter('ALL')}
              className={`px-2 py-0.5 rounded-full text-[11px] border cursor-pointer ${
                kindFilter === 'ALL'
                  ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-transparent'
                  : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
              }`}
            >
              全部
            </button>
            {topRuleKinds.map(([kind, cnt]) => (
              <button
                key={kind}
                type="button"
                onClick={() => setKindFilter((cur) => (cur === kind ? 'ALL' : kind))}
                className={`px-2 py-0.5 rounded-full text-[11px] border font-mono num cursor-pointer ${
                  kindFilter === kind
                    ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-transparent'
                    : 'bg-[var(--surface-2)] text-[var(--ink-2)]'
                }`}
              >
                {kind} ({cnt})
              </button>
            ))}
          </div>
        )}
      </div>

      {bottomTab === 'active' ? (
        <div className="sx-card overflow-hidden">
          {filtered.length === 0 ? (
            <div className="p-8 text-center text-sm text-[var(--muted)]">暂无匹配的规则</div>
          ) : (
            <Virtuoso
              data={filtered}
              customScrollParent={scrollParent ?? undefined}
              style={scrollParent ? undefined : { height: 520 }}
              itemContent={(_idx, r) => (
                <div className="px-4 py-2.5 border-b border-[var(--line)] flex items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded font-mono font-medium shrink-0 ${
                        r.isProcess
                          ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                          : 'bg-[var(--surface-2)] text-[var(--muted)]'
                      }`}
                    >
                      {r.kind}
                    </span>
                    {r.isProcess && (
                      <span className="px-1.5 py-0.5 rounded bg-[var(--green-bg)] text-[var(--green-ink)] text-[10px] font-medium shrink-0">
                        应用分流置顶
                      </span>
                    )}
                    <span className="font-mono text-[var(--ink)] truncate">{r.payload || '-'}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-medium text-[var(--ink-2)] max-w-[200px] truncate" title={r.target}>
                      {r.target}
                    </span>
                    {(() => {
                      const rt = r.kind.toUpperCase()
                      const unquotedPayload =
                        rt === 'MATCH' ? '' : r.payload.replace(/^['"]|['"]$/g, '').trim()
                      const canOverride =
                        !r.isProcess &&
                        SUPPORTED_OVERRIDE_TYPES.has(rt) &&
                        (rt === 'MATCH' || unquotedPayload.length > 0) &&
                        !/[,\x00-\x1f\x7f]/.test(unquotedPayload)
                      if (!canOverride) return null
                      return (
                        <button
                          type="button"
                          aria-label={`覆写规则 ${r.kind} ${r.payload || ''}`.trim()}
                          className="sx-btn px-2 py-0.5 text-[11px]"
                          onClick={() => {
                            if (rt === 'MATCH') {
                              const existingMatch = draft.find(
                                (item) => item.ruleType.toUpperCase() === 'MATCH'
                              )
                              if (existingMatch) {
                                startEditDraftRule(existingMatch)
                                editorCardRef.current?.scrollIntoView?.({
                                  behavior: 'smooth',
                                  block: 'start'
                                })
                                notify('info', '已存在 MATCH 兜底规则，已为你定位到现有条目')
                                return
                              }
                            }
                            const targetTokens = splitTopLevelCommas(r.target)
                            const firstTarget = targetTokens[0]?.trim() ?? ''
                            const cleanTarget =
                              firstTarget &&
                              firstTarget.toLowerCase() !== 'no-resolve' &&
                              !/[,\x00-\x1f\x7f]/.test(firstTarget)
                                ? firstTarget
                                : newTarget || 'PROXY'
                            const noResolve =
                              SUPPORTS_NO_RESOLVE.has(rt) &&
                              targetTokens
                                .slice(1)
                                .some((tok) => tok.trim().toLowerCase() === 'no-resolve')
                            const staged: UserRuleOverride = {
                              id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                              ruleType: rt,
                              payload: unquotedPayload,
                              target: cleanTarget,
                              noResolve,
                              enabled: true,
                              comment: '覆写自订阅规则'
                            }
                            setDraft((prev) => [staged, ...prev])
                            editorCardRef.current?.scrollIntoView?.({
                              behavior: 'smooth',
                              block: 'start'
                            })
                            notify(
                              'info',
                              `已将「${rt}${unquotedPayload ? `,${unquotedPayload}` : ''}」加入覆写草稿，点击保存并热重载生效`
                            )
                          }}
                        >
                          覆写
                        </button>
                      )
                    })()}
                  </div>
                </div>
              )}
            />
          )}
        </div>
      ) : (
        <div className="sx-card p-4 space-y-2.5">
          {providers.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--muted)]">
              当前订阅未包含 rule-providers 或内核尚未启动
            </div>
          ) : (
            providers.map((pv) => (
              <div
                key={pv.name}
                className="sx-card-subtle px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-[var(--ink)]">{pv.name}</div>
                  <div className="text-[11px] text-[var(--muted)] num mt-0.5">
                    行为 {pv.behavior} · 类型 {pv.vehicleType} · {pv.ruleCount} 条规则
                    {pv.updatedAt ? ` · 更新于 ${pv.updatedAt}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={updatingProvider === pv.name}
                  className="sx-btn text-xs"
                  onClick={() => void handleUpdateProvider(pv.name)}
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${updatingProvider === pv.name ? 'animate-spin' : ''}`}
                  />
                  <span>立即更新</span>
                </button>
              </div>
            ))
          )}
        </div>
      )}

      <RuleMatchSimulatorCard />
    </div>
  )
}
