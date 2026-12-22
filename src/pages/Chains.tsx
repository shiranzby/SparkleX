import {
  ArrowRight,
  Copy,
  Edit3,
  Link2,
  Plus,
  Radar,
  RotateCcw,
  Search,
  Trash2,
  Zap
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { IpPureInspector } from '../components/IpPureInspector'
import { FlagText } from '../components/FlagIcon'
import { Modal } from '../components/Modal'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api } from '../services/api'
import { invalidateExitMatrixCache } from '../services/exitMatrixCache'
import { invalidateAllNodeProbeEntries } from '../services/nodeProbeCache'
import { invalidateEgressCache } from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import type { ChainedProxyRule, ExitIpInfo } from '../types/sparklex'
import { getSynthesizedChainNodeNames, validateChainRuleCandidate } from '../utils/appRouting'

let savedChainFormDraft: {
  editingId: string | null
  chainName: string
  chainNote: string
  dialerGroup: string
  dialerNode: string
  landingGroup: string
  landingNode: string
} = {
  editingId: null,
  chainName: '',
  chainNote: '',
  dialerGroup: '',
  dialerNode: '',
  landingGroup: '',
  landingNode: ''
}

const BUILTIN_NAMES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])

function formatDelayPill(delay?: number | null): { text: string; cls: string } {
  if (delay === null || delay === undefined) {
    return { text: '未测速', cls: 'bg-[var(--surface-2)] text-[var(--muted)]' }
  }
  if (delay <= 0) {
    return { text: '超时', cls: 'bg-[var(--red-bg)] text-[var(--red-ink)]' }
  }
  if (delay < 180) {
    return { text: `${delay} ms`, cls: 'bg-[var(--green-bg)] text-[var(--green-ink)]' }
  }
  if (delay < 380) {
    return { text: `${delay} ms`, cls: 'bg-[var(--amber-bg)] text-[var(--amber-ink)]' }
  }
  return { text: `${delay} ms`, cls: 'bg-[var(--red-bg)] text-[var(--red-ink)]' }
}

export function ChainsPage() {
  const {
    proxies,
    chains,
    refreshRulesAndChains,
    refreshProxies,
    notify
  } = useAppStore()

  const [tab, setTab] = useState<'custom' | 'subscription'>('custom')
  const [query, setQuery] = useState('')
  const [showComposer, setShowComposer] = useState(true)

  // Composer draft state (persisted across tab switches)
  const [editingId, setEditingId] = useState<string | null>(savedChainFormDraft.editingId)
  const [chainName, setChainName] = useState(savedChainFormDraft.chainName)
  const [chainNote, setChainNote] = useState(savedChainFormDraft.chainNote)
  const [dialerGroup, setDialerGroup] = useState(savedChainFormDraft.dialerGroup)
  const [dialerNode, setDialerNode] = useState(savedChainFormDraft.dialerNode)
  const [landingGroup, setLandingGroup] = useState(savedChainFormDraft.landingGroup)
  const [landingNode, setLandingNode] = useState(savedChainFormDraft.landingNode)

  useEffect(() => {
    if (editingId && !chains.some((c) => c.id === editingId)) {
      setEditingId(null)
    }
  }, [chains, editingId])

  useEffect(() => {
    savedChainFormDraft = {
      editingId,
      chainName,
      chainNote,
      dialerGroup,
      dialerNode,
      landingGroup,
      landingNode
    }
  }, [editingId, chainName, chainNote, dialerGroup, dialerNode, landingGroup, landingNode])
  const [hopDelays, setHopDelays] = useState<Record<string, number | null>>({})
  const [testingKeys, setTestingKeys] = useState<Record<string, boolean>>({})
  const [probingChainKey, setProbingChainKey] = useState<string | null>(null)
  const [chainProbeModal, setChainProbeModal] = useState<{
    title: string
    info: ExitIpInfo
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleteConfirmChain, setDeleteConfirmChain] = useState<ChainedProxyRule | null>(null)
  const [firstHopResult, setFirstHopResult] = useState<string>('未测速')
  const firstHopSeqRef = useRef(0)
  const probeSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const synthesizedNames = useMemo(
    () => getSynthesizedChainNodeNames(proxies, chains),
    [proxies, chains]
  )

  const resolveDialerGroupNow = (dialerProxy?: string | null): string | null => {
    const clean = dialerProxy?.trim()
    if (!clean) return null
    const target = proxies.nodes[clean]
    if (!target || target.all.length === 0) return null
    const now = target.now?.trim()
    return now && now.length > 0 ? now : null
  }

  const resolveChainRuntimeName = (c: ChainedProxyRule): string => {
    const trimmed = c.name.trim()
    const prefixed = `⛓ ${trimmed}`
    if (c.enabled && synthesizedNames.has(prefixed) && proxies.nodes[prefixed]) {
      return prefixed
    }
    return trimmed
  }

  const allGroups = useMemo(
    () => proxies.groups.filter((g) => !g.hidden && g.name !== 'GLOBAL'),
    [proxies.groups]
  )

  const allConcreteNodes = useMemo(() => {
    const out: string[] = []
    for (const [name, detail] of Object.entries(proxies.nodes)) {
      if (detail.all.length === 0 && !BUILTIN_NAMES.has(name.toUpperCase())) {
        out.push(name)
      }
    }
    out.sort((a, b) => a.localeCompare(b, 'zh-CN'))
    return out
  }, [proxies.nodes])

  useEffect(() => {
    if (allConcreteNodes.length === 0) return
    const nodeSet = new Set(allConcreteNodes)
    const groupSet = new Set(allGroups.map((g) => g.name))
    if (dialerGroup && !groupSet.has(dialerGroup)) setDialerGroup('')
    if (dialerNode && !nodeSet.has(dialerNode)) {
      setDialerNode('')
      firstHopSeqRef.current += 1
      setFirstHopResult('未测速')
    }
    if (landingGroup && !groupSet.has(landingGroup)) setLandingGroup('')
    if (landingNode && !nodeSet.has(landingNode)) setLandingNode('')
  }, [allConcreteNodes, allGroups, dialerGroup, dialerNode, landingGroup, landingNode])

  const groupOptions = useMemo<CSelectOption[]>(() => {
    const base: CSelectOption[] = [{ value: '', label: '全部节点池', badge: `${allConcreteNodes.length}` }]
    for (const g of allGroups) {
      const concreteCount = g.all.filter(
        (n) => !BUILTIN_NAMES.has(n.toUpperCase()) && (proxies.nodes[n]?.all.length ?? 0) === 0
      ).length
      base.push({
        value: g.name,
        label: g.name,
        badge: `${concreteCount}`
      })
    }
    return base
  }, [allConcreteNodes.length, allGroups, proxies.nodes])

  const resolveNodesForGroup = (
    groupName: string,
    excludeNode?: string,
    excludeSet?: Set<string>
  ): CSelectOption[] => {
    let raw: string[]
    if (groupName) {
      const g = proxies.groups.find((x) => x.name === groupName)
      raw = g
        ? g.all.filter(
            (n) => !BUILTIN_NAMES.has(n.toUpperCase()) && (proxies.nodes[n]?.all.length ?? 0) === 0
          )
        : []
    } else {
      raw = allConcreteNodes
    }
    const unique: string[] = []
    const seen = new Set<string>()
    for (const name of raw) {
      if (excludeNode && name === excludeNode) continue
      if (excludeSet && excludeSet.has(name)) continue
      if (!seen.has(name)) {
        seen.add(name)
        unique.push(name)
      }
    }
    return unique.map((name) => {
      const detail = proxies.nodes[name]
      const delay = hopDelays[name] ?? detail?.delay ?? null
      const badge =
        delay !== null && delay > 0 ? `${delay}ms` : delay === 0 ? '超时' : detail?.proxyType || ''
      return { value: name, label: name, badge: badge || undefined }
    })
  }

  const dialerOptions = useMemo(
    () => resolveNodesForGroup(dialerGroup, landingNode),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dialerGroup, landingNode, allConcreteNodes, proxies, hopDelays]
  )

  const landingOptions = useMemo(
    () => resolveNodesForGroup(landingGroup, dialerNode, synthesizedNames),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [landingGroup, dialerNode, allConcreteNodes, proxies, hopDelays, synthesizedNames]
  )

  const subscriptionChains = useMemo(() => {
    return Object.values(proxies.nodes).filter(
      (n) => Boolean(n.dialerProxy && n.dialerProxy.trim()) && !synthesizedNames.has(n.name)
    )
  }, [proxies.nodes, synthesizedNames])

  const filteredCustomChains = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return chains
    return chains.filter((c) =>
      [c.name, c.dialerProxy, c.landingNode, c.note].some((v) => v.toLowerCase().includes(q))
    )
  }, [chains, query])

  const filteredSubChains = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return subscriptionChains
    return subscriptionChains.filter((n) =>
      [n.name, n.dialerProxy || '', n.proxyType].some((v) => v.toLowerCase().includes(q))
    )
  }, [subscriptionChains, query])

  const invalidateFirstHop = () => {
    firstHopSeqRef.current += 1
    setFirstHopResult('未测速')
    setTestingKeys((prev) => (prev['draft-dialer'] ? { ...prev, 'draft-dialer': false } : prev))
  }

  const resetComposer = () => {
    setEditingId(null)
    setChainName('')
    setChainNote('')
    setDialerGroup('')
    setDialerNode('')
    setLandingGroup('')
    setLandingNode('')
    invalidateFirstHop()
  }

  const startEdit = (rule: ChainedProxyRule) => {
    setEditingId(rule.id)
    setChainName(rule.name)
    setChainNote(rule.note)
    setDialerGroup(rule.dialerGroup || '')
    setDialerNode(rule.dialerProxy)
    setLandingGroup(rule.landingGroup || '')
    setLandingNode(rule.landingNode)
    invalidateFirstHop()
    setTab('custom')
    setShowComposer(true)
  }

  const handleTestNodeDelay = async (nodeName: string, key: string) => {
    if (!nodeName) return
    const seq = key === 'draft-dialer' ? ++firstHopSeqRef.current : 0
    setTestingKeys((prev) => ({ ...prev, [key]: true }))
    try {
      const delay = await api.testProxyDelay(nodeName)
      if (key === 'draft-dialer' && firstHopSeqRef.current !== seq) return
      setHopDelays((prev) => ({ ...prev, [nodeName]: delay }))
      if (key === 'draft-dialer') {
        setFirstHopResult(delay > 0 ? `${delay} ms` : '超时')
      }
      if (delay > 0) notify('ok', `${nodeName} 延迟 ${delay} ms`)
      else notify('info', `${nodeName} 测速超时`)
      void refreshProxies().catch(() => undefined)
    } catch (e) {
      if (key === 'draft-dialer' && firstHopSeqRef.current !== seq) return
      setHopDelays((prev) => ({ ...prev, [nodeName]: 0 }))
      if (key === 'draft-dialer') setFirstHopResult('失败')
      notify('err', String(e))
    } finally {
      if (key !== 'draft-dialer' || firstHopSeqRef.current === seq) {
        setTestingKeys((prev) => ({ ...prev, [key]: false }))
      }
    }
  }

  const handleProbeChainExit = async (title: string, nodeName: string, key: string) => {
    const seq = ++probeSeqRef.current
    setProbingChainKey(key)
    try {
      const info = await api.probeProxyNodeIppure(nodeName, true)
      if (!mountedRef.current || probeSeqRef.current !== seq) return
      setChainProbeModal({ title, info })
    } catch (e) {
      if (!mountedRef.current || probeSeqRef.current !== seq) return
      notify('err', `探测链路出口失败：${String(e)}`)
    } finally {
      if (mountedRef.current && probeSeqRef.current === seq) {
        setProbingChainKey(null)
      }
    }
  }

  const handleCloneSubChain = (name: string, dialerProxy: string) => {
    setEditingId(null)
    setChainName(`${name} (克隆)`)
    setChainNote('由订阅内置链克隆')
    setDialerGroup('')
    setDialerNode(dialerProxy)
    setLandingGroup('')
    setLandingNode(name)
    invalidateFirstHop()
    setTab('custom')
    setShowComposer(true)
    notify('info', `已填入克隆草稿「${name} (克隆)」，点击保存即可生效`)
  }

  const handleSaveChain = async () => {
    const trimmedName = chainName.trim()
    if (!trimmedName) {
      notify('err', '请输入代理链名称')
      return
    }
    if (!dialerNode || !landingNode) {
      notify('err', '请分别选择前置入口跳板与落地目标出口')
      return
    }
    if (dialerNode === landingNode) {
      notify('err', '前置入口与落地出口不能为同一节点（防回环）')
      return
    }

    const nextRule: ChainedProxyRule = {
      id: editingId ?? `chain-${Date.now()}`,
      name: trimmedName,
      dialerProxy: dialerNode,
      landingNode,
      dialerGroup: dialerGroup || null,
      landingGroup: landingGroup || null,
      enabled: editingId ? (chains.find((c) => c.id === editingId)?.enabled ?? true) : true,
      note: chainNote.trim()
    }

    const topoErr = validateChainRuleCandidate(nextRule, chains, proxies)
    if (topoErr) {
      notify('err', topoErr)
      return
    }

    setSaving(true)
    try {
      await api.saveChain(nextRule)
      invalidateAllNodeProbeEntries()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      notify('ok', editingId ? `已更新代理链「${trimmedName}」` : `已创建代理链「${trimmedName}」`)
      resetComposer()
      void Promise.all([refreshRulesAndChains(), refreshProxies()]).catch((e) => {
        notify('err', `刷新代理链状态失败：${String(e)}`)
      })
    } catch (e) {
      notify('err', String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleToggleEnabled = async (rule: ChainedProxyRule, enabled: boolean) => {
    if (enabled) {
      const topoErr = validateChainRuleCandidate({ ...rule, enabled: true }, chains, proxies)
      if (topoErr) {
        notify('err', topoErr)
        return
      }
    }
    try {
      await api.saveChain({ ...rule, enabled })
      invalidateAllNodeProbeEntries()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      await Promise.all([refreshRulesAndChains(), refreshProxies()])
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleDelete = async (rule: ChainedProxyRule) => {
    try {
      await api.deleteChain(rule.id)
      invalidateAllNodeProbeEntries()
      invalidateEgressCache(['auto', 'proxy'])
      invalidateExitMatrixCache()
      await Promise.all([refreshRulesAndChains(), refreshProxies()])
      if (editingId === rule.id) resetComposer()
      notify('ok', `已删除代理链「${rule.name}」`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const dialerPill = formatDelayPill(dialerNode ? (hopDelays[dialerNode] ?? proxies.nodes[dialerNode]?.delay) : null)
  const landingPill = formatDelayPill(landingNode ? (hopDelays[landingNode] ?? proxies.nodes[landingNode]?.delay) : null)

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="sx-card p-3.5 flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs<'custom' | 'subscription'>
          value={tab}
          onChange={setTab}
          ariaLabel="代理链视图"
          testId="chains-tabs"
          options={[
            { value: 'custom', label: '自建代理链', badge: chains.length, icon: Link2 },
            { value: 'subscription', label: '订阅内置链', badge: subscriptionChains.length }
          ]}
        />

        <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-[240px]">
          <div className="relative flex-1 max-w-xs min-w-[160px]">
            <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              data-page-search="true"
              aria-label="搜索代理链"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索代理链 / 跳板 / 落地节点..."
              className="sx-input pl-8 text-xs"
            />
          </div>

          {tab === 'custom' && (
            <button
              type="button"
              onClick={() => {
                if (!showComposer) {
                  resetComposer()
                  setShowComposer(true)
                } else {
                  setShowComposer(false)
                }
              }}
              className="sx-btn sx-btn-primary text-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{showComposer ? '收起编排器' : '新建代理链'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Visual Two-Stage Chain Composer */}
      {tab === 'custom' && showComposer && (
        <section className="sx-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                <Link2 className="w-4 h-4 text-[var(--brand)]" />
                <span>{editingId ? '编辑双跳链式代理' : '可视化双跳链式代理编排'}</span>
              </h2>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                本地合成 dialer-proxy 节点并注入「⛓ 链式代理」组，流量依次经过前置跳板与落地出口
              </p>
            </div>
            {editingId && (
              <button type="button" onClick={resetComposer} className="sx-btn sx-btn-sm text-xs">
                <RotateCcw className="w-3 h-3" />
                <span>取消编辑</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto_1fr] gap-3 items-stretch">
            {/* Stage 1: Entry / Dialer */}
            <div className="sx-card-subtle p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--ink)]">1. 前置入口跳板 (dialer-proxy)</span>
                <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium num ${dialerPill.cls}`}>
                  {dialerPill.text}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,0.78fr)_minmax(0,1.22fr)] gap-2">
                <CSelect
                  value={dialerGroup}
                  options={groupOptions}
                  onChange={(nextGroup) => {
                    setDialerGroup(nextGroup)
                    setDialerNode('')
                    invalidateFirstHop()
                  }}
                  ariaLabel="前置跳板代理组"
                  testId="chain-dialer-group-select"
                />
                <div className="flex items-center gap-1.5">
                  <div className="flex-1 min-w-0">
                    <CSelect
                      value={dialerNode}
                      options={dialerOptions}
                      searchable
                      placeholder="选择前置节点"
                      onChange={(next) => {
                        setDialerNode(next)
                        invalidateFirstHop()
                      }}
                      ariaLabel="前置跳板节点"
                      testId="chain-dialer-select"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={!dialerNode || !!testingKeys['draft-dialer']}
                    onClick={() => void handleTestNodeDelay(dialerNode, 'draft-dialer')}
                    className="sx-btn px-2 shrink-0"
                    title="测试前置跳"
                    aria-label="测试前置跳"
                  >
                    <Zap className={`w-3.5 h-3.5 ${testingKeys['draft-dialer'] ? 'animate-pulse text-[var(--brand)]' : ''}`} />
                  </button>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-center text-[var(--brand)]">
              <ArrowRight className="w-5 h-5 rotate-90 lg:rotate-0" />
            </div>

            {/* Stage 2: Landing */}
            <div className="sx-card-subtle p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--ink)]">2. 落地目标出口 (landing-node)</span>
                <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium num ${landingPill.cls}`}>
                  {landingPill.text}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,0.78fr)_minmax(0,1.22fr)] gap-2">
                <CSelect
                  value={landingGroup}
                  options={groupOptions}
                  onChange={(nextGroup) => {
                    setLandingGroup(nextGroup)
                    setLandingNode('')
                  }}
                  ariaLabel="落地出口代理组"
                  testId="chain-landing-group-select"
                />
                <div className="flex items-center gap-1.5">
                  <div className="flex-1 min-w-0">
                    <CSelect
                      value={landingNode}
                      options={landingOptions}
                      searchable
                      placeholder="选择落地节点"
                      onChange={setLandingNode}
                      ariaLabel="落地出口节点"
                      testId="chain-landing-select"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={!landingNode || !!testingKeys['draft-landing']}
                    onClick={() => void handleTestNodeDelay(landingNode, 'draft-landing')}
                    className="sx-btn px-2 shrink-0"
                    title="测试落地节点延迟"
                    aria-label="测试落地节点延迟"
                  >
                    <Zap className={`w-3.5 h-3.5 ${testingKeys['draft-landing'] ? 'animate-pulse text-[var(--brand)]' : ''}`} />
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div
            data-testid="chain-route-summary"
            className="sx-card-subtle px-3 py-2 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-2)]"
          >
            <span className="font-medium">链路预览：</span>
            <span className="px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)]">
              {dialerNode || '未选前置'} ({firstHopResult})
            </span>
            <ArrowRight className="w-3.5 h-3.5 text-[var(--brand)]" />
            <span className="px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)]">
              {landingNode || '未选落地'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <input
              type="text"
              aria-label="代理链名称"
              value={chainName}
              onChange={(e) => setChainName(e.target.value)}
              placeholder="代理链名称，例如：香港中转 → 新加坡家宽"
              className="sx-input text-xs flex-1 min-w-[200px]"
            />
            <input
              type="text"
              aria-label="备注"
              value={chainNote}
              onChange={(e) => setChainNote(e.target.value)}
              placeholder="可选备注"
              className="sx-input text-xs w-full sm:w-56"
            />
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveChain()}
              className="sx-btn sx-btn-primary text-xs shrink-0 whitespace-nowrap"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>{editingId ? '保存修改' : '保存并注入链式节点'}</span>
            </button>
          </div>
        </section>
      )}

      {/* Custom Chains Grid */}
      {tab === 'custom' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {filteredCustomChains.length === 0 ? (
            <div className="sx-card p-8 text-center text-xs text-[var(--muted)] md:col-span-2">
              暂无匹配的自建链式代理，可在上方编排前置入口与落地出口生成双跳节点
            </div>
          ) : (
            filteredCustomChains.map((c) => {
              const runtimeName = resolveChainRuntimeName(c)
              const chainDelay = formatDelayPill(
                runtimeName !== c.name
                  ? (hopDelays[runtimeName] ?? proxies.nodes[runtimeName]?.delay)
                  : (hopDelays[runtimeName] ?? hopDelays[c.name] ?? proxies.nodes[runtimeName]?.delay ?? proxies.nodes[c.name]?.delay)
              )
              return (
                <div key={c.id} className="sx-card p-4 h-full flex flex-col justify-between gap-3">
                  <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--ink)] truncate flex items-center gap-1.5">
                        <span className="truncate">
                          <FlagText text={c.name} inferMissingFlag size="sm" className="truncate" />
                        </span>
                        {runtimeName !== c.name && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] shrink-0"
                            title={`与现有节点重名，实际注入名为 ${runtimeName}`}
                          >
                            <FlagText text={runtimeName} inferMissingFlag size="xs" />
                          </span>
                        )}
                      </div>
                      {c.note && <div className="text-[11px] text-[var(--muted)] mt-0.5 truncate">{c.note}</div>}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium num ${chainDelay.cls}`}>
                        {chainDelay.text}
                      </span>
                      <ToggleSwitch
                        checked={c.enabled}
                        testId={`chain-toggle-${c.id}`}
                        ariaLabel={`启用 ${c.name}`}
                        onChange={(next) => void handleToggleEnabled(c, next)}
                      />
                    </div>
                  </div>

                  <div className="sx-card-subtle px-3 py-2 flex items-center gap-2 text-xs min-w-0">
                    {(() => {
                      const dialerNow = resolveDialerGroupNow(c.dialerProxy)
                      return (
                        <span
                          className="px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)] inline-flex items-center gap-1 min-w-0 overflow-hidden flex-1"
                          title={dialerNow ? `${c.dialerProxy} → ${dialerNow}` : c.dialerProxy}
                        >
                          <FlagText text={c.dialerProxy} inferMissingFlag size="xs" className="truncate" />
                          {dialerNow && (
                            <>
                              <span className="opacity-65 shrink-0">→</span>
                              <FlagText text={dialerNow} inferMissingFlag size="xs" className="truncate" />
                            </>
                          )}
                        </span>
                      )
                    })()}
                    <ArrowRight className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span
                      className="px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)] inline-flex items-center min-w-0 overflow-hidden max-w-[44%]"
                      title={c.landingNode}
                    >
                      <FlagText text={c.landingNode} inferMissingFlag size="xs" className="truncate" />
                    </span>
                  </div>
                  </div>

                  <div className="flex items-center justify-end gap-1.5 flex-wrap">
                    <button
                      type="button"
                      disabled={!c.enabled || !!testingKeys[c.id]}
                      onClick={() => void handleTestNodeDelay(runtimeName, c.id)}
                      className="sx-btn sx-btn-sm text-xs"
                    >
                      <Zap className={`w-3 h-3 ${testingKeys[c.id] ? 'animate-pulse text-[var(--brand)]' : ''}`} />
                      <span>测速</span>
                    </button>
                    <button
                      type="button"
                      disabled={!c.enabled || probingChainKey !== null}
                      onClick={() => void handleProbeChainExit(c.name, runtimeName, c.id)}
                      className="sx-btn sx-btn-sm text-xs"
                      aria-label={`探测出口 ${c.name}`}
                    >
                      <Radar className={`w-3 h-3 ${probingChainKey === c.id ? 'animate-spin text-[var(--brand)]' : ''}`} />
                      <span>IPPure 探测</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => startEdit(c)}
                      title="编辑链式代理"
                      className="sx-btn sx-btn-sm text-xs"
                    >
                      <Edit3 className="w-3 h-3" />
                      <span>编辑</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteConfirmChain(c)}
                      className="sx-btn sx-btn-sm text-xs text-[var(--red-ink)] hover:border-[var(--red)]"
                      aria-label={`删除 ${c.name}`}
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>删除</span>
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      )}

      {/* Read-only Subscription dialer-proxy Chains */}
      {tab === 'subscription' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {filteredSubChains.length === 0 ? (
            <div className="sx-card p-8 text-center text-xs text-[var(--muted)] md:col-span-2">
              当前订阅未包含自带 dialer-proxy 的链式节点
            </div>
          ) : (
            filteredSubChains.map((n) => {
              const pill = formatDelayPill(hopDelays[n.name] ?? n.delay)
              return (
                <div key={n.name} className="sx-card p-4 h-full flex flex-col justify-between gap-2.5">
                  <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--ink)] truncate">
                        <FlagText text={n.name} inferMissingFlag size="sm" />
                      </div>
                      <div className="text-[11px] text-[var(--muted)] mt-0.5">{n.proxyType} · 订阅原生链</div>
                    </div>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium num shrink-0 ${pill.cls}`}>
                      {pill.text}
                    </span>
                  </div>
                  <div className="sx-card-subtle px-3 py-2 flex items-center gap-2 text-xs min-w-0">
                    {(() => {
                      const dialerNow = resolveDialerGroupNow(n.dialerProxy)
                      return (
                        <span
                          className="inline-flex items-center gap-1 min-w-0 overflow-hidden flex-1"
                          title={dialerNow ? `${n.dialerProxy || ''} → ${dialerNow}` : n.dialerProxy || ''}
                        >
                          <FlagText text={n.dialerProxy || ''} inferMissingFlag size="xs" className="truncate" />
                          {dialerNow && (
                            <>
                              <span className="opacity-65 shrink-0">→</span>
                              <FlagText text={dialerNow} inferMissingFlag size="xs" className="truncate" />
                            </>
                          )}
                        </span>
                      )
                    })()}
                    <ArrowRight className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
                    <span className="inline-flex items-center min-w-0 overflow-hidden max-w-[44%] font-medium" title={n.name}>
                      <FlagText text={n.name} inferMissingFlag size="xs" className="truncate" />
                    </span>
                  </div>
                  </div>
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={!!testingKeys[`sub-${n.name}`]}
                      onClick={() => void handleTestNodeDelay(n.name, `sub-${n.name}`)}
                      className="sx-btn sx-btn-sm text-xs"
                    >
                      <Zap className={`w-3 h-3 ${testingKeys[`sub-${n.name}`] ? 'animate-pulse text-[var(--brand)]' : ''}`} />
                      <span>测速</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCloneSubChain(n.name, n.dialerProxy || '')}
                      className="sx-btn sx-btn-sm text-xs"
                    >
                      <Copy className="w-3 h-3" />
                      <span>克隆为自建</span>
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      )}

      <Modal
        open={chainProbeModal !== null}
        title={chainProbeModal ? `链路出口探测 · ${chainProbeModal.title}` : '链路出口探测'}
        onClose={() => setChainProbeModal(null)}
        widthClass="max-w-lg"
      >
        {chainProbeModal && <IpPureInspector data={chainProbeModal.info} showMap={false} />}
      </Modal>

      <Modal
        open={deleteConfirmChain !== null}
        title="确认删除链式代理"
        subtitle={deleteConfirmChain ? deleteConfirmChain.name : undefined}
        onClose={() => setDeleteConfirmChain(null)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setDeleteConfirmChain(null)}>
              取消
            </button>
            <button
              type="button"
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90"
              onClick={() => {
                if (!deleteConfirmChain) return
                const target = deleteConfirmChain
                setDeleteConfirmChain(null)
                void handleDelete(target)
              }}
            >
              确认删除
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)] leading-relaxed">
          删除后依赖此链式代理的应用分流规则将被标记为失效，确认删除「{deleteConfirmChain?.name}」吗？
        </p>
      </Modal>
    </div>
  )
}
