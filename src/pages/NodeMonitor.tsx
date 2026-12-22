import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Gauge,
  Plus,
  Radar,
  RefreshCw,
  Server,
  ShieldCheck,
  Sliders,
  Trash2,
  Zap
} from 'lucide-react'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { FlagText } from '../components/FlagIcon'
import { Modal } from '../components/Modal'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api } from '../services/api'
import { invalidateExitMatrixCache } from '../services/exitMatrixCache'
import {
  getCachedNodeMonitor,
  invalidateEgressCache,
  setCachedNodeMonitor
} from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import {
  isSafePublicHttpUrl,
  type MonitorSamplePoint,
  type MonitorTargetConfig,
  type MonitorTargetState,
  type NodeMonitorSnapshot
} from '../types/sparklex'

const BUILTIN_PROXY_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'GLOBAL'
])

type SortMode = 'score' | 'rtt'

let monitorTargetIdSeq = 0
function nextMonitorTargetId(prefix: 'node' | 'vps'): string {
  monitorTargetIdSeq += 1
  return `${prefix}-${Date.now().toString(36)}-${monitorTargetIdSeq.toString(36)}`
}

function MiniHistorySparkline({ history }: { history: MonitorSamplePoint[] }) {
  const vals = history
    .slice(-24)
    .map((p) => p.avgRttMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
  if (vals.length < 2) {
    return (
      <div className="w-24 h-7 rounded bg-[var(--surface-2)]/60 flex items-center justify-center text-[10px] text-[var(--muted)]">
        暂无曲线
      </div>
    )
  }
  const maxVal = Math.max(50, ...vals) * 1.1
  const pts = vals
    .map((v, i) => {
      const x = (i / Math.max(1, vals.length - 1)) * 96
      const y = 26 - Math.max(0, Math.min(1, v / maxVal)) * 22
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
  return (
    <svg viewBox="0 0 96 28" className="w-24 h-7 shrink-0" aria-label="历史延迟曲线">
      <polyline
        fill="none"
        stroke="var(--brand)"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  )
}

function makeEmptyState(targetId: string): MonitorTargetState {
  return {
    targetId,
    online: false,
    avgRttMs: null,
    p95RttMs: null,
    jitterMs: null,
    lossPct: 0,
    downMbps: null,
    score: 0,
    failStreak: 0,
    lastCheckedMs: 0,
    lastError: null,
    ippureCountryCode: null,
    ippureRiskScore: null,
    history: []
  }
}

export function NodeMonitorPage() {
  const { proxies, refreshProxies, notify } = useAppStore()
  const [snap, setSnap] = useState<NodeMonitorSnapshot | null>(() => getCachedNodeMonitor())
  const snapRef = useRef(snap)
  snapRef.current = snap
  const mutationChainRef = useRef<Promise<void>>(Promise.resolve())
  const [loading, setLoading] = useState(() => !getCachedNodeMonitor())
  const [probingId, setProbingId] = useState<string | null>(null)
  const [bwBusyId, setBwBusyId] = useState<string | null>(null)
  const [sortMode, setSortMode] = useState<SortMode>('score')

  // Modals
  const [addNodeOpen, setAddNodeOpen] = useState(false)
  const [selectedNode, setSelectedNode] = useState('')
  const [selectedFirstHop, setSelectedFirstHop] = useState('')
  const [nodeDisplayName, setNodeDisplayName] = useState('')

  const [addVpsOpen, setAddVpsOpen] = useState(false)
  const [vpsName, setVpsName] = useState('')
  const [vpsHost, setVpsHost] = useState('')
  const [vpsPort, setVpsPort] = useState('443')
  const [vpsError, setVpsError] = useState<string | null>(null)

  const [policyOpen, setPolicyOpen] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)

  const loadSnapshot = useCallback(async () => {
    try {
      const next = await api.getNodeMonitorSnapshot()
      setCachedNodeMonitor(next)
      setSnap(next)
    } catch (e) {
      notify('err', `载入节点监控失败：${String(e)}`)
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    void loadSnapshot()
  }, [loadSnapshot])

  const leafNodes = useMemo<CSelectOption[]>(() => {
    return Object.values(proxies.nodes)
      .filter((n) => n.all.length === 0 && !BUILTIN_PROXY_NAMES.has(n.name.toUpperCase()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((n) => ({
        value: n.name,
        label: n.name,
        badge: n.delay && n.delay > 0 ? `${n.delay}ms` : n.proxyType || undefined
      }))
  }, [proxies.nodes])

  const firstHopOptions = useMemo<CSelectOption[]>(() => {
    return [{ value: '', label: '直连探测（无前置首跳）' }, ...leafNodes]
  }, [leafNodes])

  const selectorGroupOptions = useMemo<CSelectOption[]>(() => {
    const groups = proxies.groups
      .filter((g) => g.groupType.toLowerCase() === 'selector')
      .map((g) => ({ value: g.name, label: g.name, badge: `${g.all.length}项` }))
    if (proxies.nodes['GLOBAL']) {
      groups.unshift({ value: 'GLOBAL', label: 'GLOBAL', badge: `${proxies.nodes['GLOBAL'].all.length}项` })
    }
    return groups
  }, [proxies.groups, proxies.nodes])

  const persistConfig = useCallback(
    async (nextSnapConfig: NodeMonitorSnapshot['config'], okMsg?: string) => {
      const updated = await api.saveNodeMonitorConfig(nextSnapConfig)
      setCachedNodeMonitor(updated)
      setSnap(updated)
      if (okMsg) notify('ok', okMsg)
      return updated
    },
    [notify]
  )

  const handleAddNodeTarget = async () => {
    if (!snap) return
    if (!selectedNode) {
      notify('err', '请先选择要监控的订阅节点')
      return
    }
    const cleanName = nodeDisplayName.trim() || selectedNode
    const id = nextMonitorTargetId('node')
    const target: MonitorTargetConfig = {
      id,
      name: cleanName.slice(0, 64),
      kind: 'node',
      proxyName: selectedNode,
      firstHopNode: selectedFirstHop && selectedFirstHop !== selectedNode ? selectedFirstHop : null,
      vpsHost: null,
      vpsPort: null,
      enabled: true,
      note: null
    }
    try {
      await persistConfig(
        { ...snap.config, targets: [...snap.config.targets, target] },
        `已加入监控「${target.name}」`
      )
      setAddNodeOpen(false)
      setSelectedNode('')
      setSelectedFirstHop('')
      setNodeDisplayName('')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleAddVpsTarget = async () => {
    if (!snap) return
    const cleanName = vpsName.trim()
    const cleanHost = vpsHost.trim()
    const portNum = Number(vpsPort)
    if (!cleanName) {
      setVpsError('请填写 VPS 名称')
      return
    }
    if (!cleanHost) {
      setVpsError('请填写公网 IP 或域名')
      return
    }
    const bracketed = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost
    if (!isSafePublicHttpUrl(`http://${bracketed}/`)) {
      setVpsError('仅允许公网单播 IP 或域名（已拦截本机/私网/Fake-IP）')
      return
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setVpsError('TCP 端口必须为 1–65535 的整数')
      return
    }
    setVpsError(null)
    const id = nextMonitorTargetId('vps')
    const target: MonitorTargetConfig = {
      id,
      name: cleanName.slice(0, 64),
      kind: 'vps',
      proxyName: null,
      firstHopNode: null,
      vpsHost: cleanHost,
      vpsPort: portNum,
      enabled: true,
      note: null
    }
    try {
      await persistConfig(
        { ...snap.config, targets: [...snap.config.targets, target] },
        `已添加自有 VPS「${target.name}」`
      )
      setAddVpsOpen(false)
      setVpsName('')
      setVpsHost('')
      setVpsPort('443')
    } catch (e) {
      setVpsError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleToggleTarget = (id: string, enabled: boolean) => {
    mutationChainRef.current = mutationChainRef.current.then(async () => {
      const current = snapRef.current
      if (!current) return
      const nextTargets = current.config.targets.map((t) => (t.id === id ? { ...t, enabled } : t))
      try {
        await persistConfig({ ...current.config, targets: nextTargets })
      } catch (e) {
        notify('err', String(e))
      }
    })
  }

  const handleRemoveTarget = (id: string, name: string) => {
    mutationChainRef.current = mutationChainRef.current.then(async () => {
      const current = snapRef.current
      if (!current) return
      const nextTargets = current.config.targets.filter((t) => t.id !== id)
      try {
        await persistConfig({ ...current.config, targets: nextTargets }, `已移除监控「${name}」`)
      } catch (e) {
        notify('err', String(e))
      }
    })
  }

  const handleProbe = async (targetId?: string) => {
    const prevLogLen = snapRef.current?.switchLogs.length ?? 0
    setProbingId(targetId ?? '__all__')
    try {
      const next = await api.probeNodeMonitorTarget(targetId ?? null, false)
      setCachedNodeMonitor(next)
      setSnap(next)
      if (next.switchLogs.length > prevLogLen) {
        invalidateEgressCache(['auto', 'proxy'])
        invalidateExitMatrixCache()
        void refreshProxies().catch(() => undefined)
      }
      notify('ok', targetId ? '已完成单目标 3 次采样探测' : '已完成全量节点探测')
    } catch (e) {
      notify('err', `探测失败：${String(e)}`)
    } finally {
      setProbingId(null)
    }
  }

  const handleBandwidth = async (targetId: string) => {
    setBwBusyId(targetId)
    try {
      const next = await api.runNodeMonitorBandwidth(targetId)
      setCachedNodeMonitor(next)
      setSnap(next)
      notify('ok', '已完成隔离有界带宽测速（≤ 8 MiB / 6s）')
    } catch (e) {
      notify('err', `带宽测速失败：${String(e)}`)
    } finally {
      setBwBusyId(null)
    }
  }

  const handleClearLogs = async () => {
    try {
      const next = await api.clearNodeMonitorLogs()
      setCachedNodeMonitor(next)
      setSnap(next)
      notify('info', '已清空自动切换日志')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const rows = useMemo(() => {
    if (!snap) return []
    const byId = new Map<string, MonitorTargetState>(snap.states.map((s) => [s.targetId, s]))
    const merged = snap.config.targets.map((target) => ({
      target,
      state: byId.get(target.id) ?? makeEmptyState(target.id)
    }))
    merged.sort((a, b) => {
      if (sortMode === 'rtt') {
        const ra = a.state.avgRttMs ?? Number.MAX_SAFE_INTEGER
        const rb = b.state.avgRttMs ?? Number.MAX_SAFE_INTEGER
        return ra - rb || b.state.score - a.state.score
      }
      return b.state.score - a.state.score || (a.state.avgRttMs ?? 99_999) - (b.state.avgRttMs ?? 99_999)
    })
    return merged
  }, [snap, sortMode])

  const summary = useMemo(() => {
    const total = rows.length
    const checked = rows.filter((r) => r.state.lastCheckedMs > 0)
    const online = checked.filter((r) => r.state.online).length
    const best = checked
      .filter((r) => r.state.online)
      .sort((a, b) => b.state.score - a.state.score)[0]
    return {
      total,
      online,
      checkedCount: checked.length,
      bestName: best?.target.name ?? '—',
      bestScore: best?.state.score ?? 0
    }
  }, [rows])

  const [policyDraft, setPolicyDraft] = useState<NodeMonitorSnapshot['config']['policy'] | null>(null)
  const [failStreakDraft, setFailStreakDraft] = useState('2')
  const [scoreMarginDraft, setScoreMarginDraft] = useState('12')
  const [cooldownDraft, setCooldownDraft] = useState('60')

  const clampInt = (raw: string, min: number, max: number, fallback: number) => {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return fallback
    return Math.min(max, Math.max(min, Number(trimmed)))
  }

  const openPolicyModal = () => {
    if (!snap) return
    setPolicyError(null)
    setPolicyDraft({ ...snap.config.policy })
    setFailStreakDraft(String(snap.config.policy.failStreakThreshold))
    setScoreMarginDraft(String(snap.config.policy.scoreMargin))
    setCooldownDraft(String(snap.config.policy.cooldownSecs))
    setPolicyOpen(true)
  }

  const handleSavePolicy = async () => {
    if (!snap || !policyDraft) return
    if (policyDraft.bandwidthTestUrl.trim() && !isSafePublicHttpUrl(policyDraft.bandwidthTestUrl)) {
      setPolicyError('带宽测速 URL 仅允许公网 HTTP/HTTPS')
      return
    }
    const nextPolicy = {
      ...policyDraft,
      failStreakThreshold: clampInt(failStreakDraft, 2, 10, policyDraft.failStreakThreshold),
      scoreMargin: clampInt(scoreMarginDraft, 5, 40, policyDraft.scoreMargin),
      cooldownSecs: clampInt(cooldownDraft, 30, 3600, policyDraft.cooldownSecs)
    }
    setPolicyError(null)
    try {
      await persistConfig({ ...snap.config, policy: nextPolicy }, '已保存监控与抗抖动切换策略')
      setPolicyOpen(false)
    } catch (e) {
      setPolicyError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="space-y-4" data-testid="page-node-monitor">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 text-xs text-[var(--muted)]">
          <Radar className="w-4 h-4 text-[var(--brand)]" />
          <span>支持订阅节点（含临时首跳链路）与自有 VPS 的持续 RTT/抖动/丢包与隔离带宽监控</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs<SortMode>
            size="xs"
            ariaLabel="监控排序方式"
            value={sortMode}
            onChange={setSortMode}
            options={[
              { value: 'score', label: '按评分' },
              { value: 'rtt', label: '按延迟' }
            ]}
          />
          <button
            type="button"
            onClick={openPolicyModal}
            data-testid="node-monitor-policy-btn"
            className="sx-btn px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
          >
            <Sliders className="w-3.5 h-3.5" />
            <span>切换策略</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setVpsError(null)
              setAddVpsOpen(true)
            }}
            data-testid="node-monitor-add-vps-btn"
            className="sx-btn px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
          >
            <Server className="w-3.5 h-3.5" />
            <span>添加 VPS</span>
          </button>
          <button
            type="button"
            onClick={() => setAddNodeOpen(true)}
            data-testid="node-monitor-add-node-btn"
            className="sx-btn px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>添加节点</span>
          </button>
          <button
            type="button"
            disabled={probingId !== null || !snap || snap.config.targets.length === 0}
            onClick={() => void handleProbe()}
            data-testid="node-monitor-probe-all-btn"
            className="sx-btn sx-btn-primary px-3.5 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-55"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${probingId === '__all__' ? 'animate-spin' : ''}`} />
            <span>全量探测</span>
          </button>
        </div>
      </div>

      {/* Summary KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="sx-card p-3.5 h-full flex flex-col justify-between">
          <div className="text-[11px] text-[var(--muted)]">监控目标</div>
          <div className="mt-1 text-xl font-bold text-[var(--ink)] num">{summary.total}</div>
        </div>
        <div className="sx-card p-3.5 h-full flex flex-col justify-between">
          <div className="text-[11px] text-[var(--muted)]">在线率</div>
          <div className="mt-1 text-xl font-bold text-[var(--green-ink)] num">
            {summary.checkedCount > 0
              ? `${summary.online}/${summary.checkedCount}`
              : '待探测'}
          </div>
        </div>
        <div className="sx-card p-3.5 h-full flex flex-col justify-between">
          <div className="text-[11px] text-[var(--muted)]">当前最优</div>
          <div className="mt-1 text-base font-bold text-[var(--brand-text)] truncate flex items-center gap-1.5">
            <FlagText text={summary.bestName} size="xs" />
            {summary.bestScore > 0 && (
              <span className="text-xs font-mono num shrink-0">{summary.bestScore}分</span>
            )}
          </div>
        </div>
        <div className="sx-card p-3.5 h-full flex flex-col justify-between">
          <div className="text-[11px] text-[var(--muted)]">自动择优切换</div>
          <div className="mt-1 text-base font-semibold text-[var(--ink)] flex items-center gap-1.5 min-w-0">
            <ShieldCheck
              className={`w-4 h-4 shrink-0 ${
                snap?.config.policy.autoSwitchEnabled ? 'text-[var(--green-ink)]' : 'text-[var(--muted)]'
              }`}
            />
            <span className="truncate">
              {snap?.config.policy.autoSwitchEnabled
                ? `已启用（${snap.config.policy.targetGroup || '未选组'}）`
                : '未启用'}
            </span>
          </div>
        </div>
      </div>

      {/* Leaderboard List */}
      <section className="sx-card p-4 space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
            <Activity className="w-4 h-4 text-[var(--brand)]" />
            <span>监控排行榜</span>
          </h2>
          <span className="text-[11px] text-[var(--muted)] num">
            每次采样 {snap?.config.policy.sampleCount ?? 3} 次 · 历史保留 60 点
          </span>
        </div>

        {loading ? (
          <div className="py-10 text-center text-xs text-[var(--muted)]">正在载入节点监控状态...</div>
        ) : rows.length === 0 ? (
          <div className="sx-card-subtle p-8 text-center space-y-2">
            <div className="text-sm font-medium text-[var(--ink)]">尚未添加监控目标</div>
            <p className="text-xs text-[var(--muted)]">
              可点击右上角「添加节点」追踪订阅节点（支持临时首跳链式探测），或「添加 VPS」监控自建公网主机 TCP 连通性。
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {rows.map(({ target, state }) => {
              const untested = state.lastCheckedMs === 0
              const statusCls = untested
                ? 'bg-[var(--surface-2)] text-[var(--muted)] border-[var(--line)]'
                : state.online
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30'
                  : 'bg-[var(--red-bg)] text-[var(--red-ink)] border-[var(--red)]/30'
              return (
                <div
                  key={target.id}
                  data-testid={`monitor-row-${target.id}`}
                  className="sx-card-subtle p-3 flex flex-col gap-2.5 lg:grid lg:grid-cols-[minmax(200px,1fr)_132px_58px_82px_96px_auto] lg:items-center lg:gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--ink)] flex items-center gap-1">
                        <FlagText text={target.name} size="xs" />
                      </span>
                      <span className={`px-1.5 py-0.5 rounded-md border text-[10px] font-medium ${statusCls}`}>
                        {untested ? '未检测' : state.online ? `在线 · ${state.score}分` : `离线 (${state.failStreak})`}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)] text-[10px] text-[var(--muted)]">
                        {target.kind === 'vps' ? '自有 VPS' : '订阅节点'}
                      </span>
                      {target.firstHopNode && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] text-[10px]">
                          首跳: {target.firstHopNode}
                        </span>
                      )}
                      {state.ippureCountryCode && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--line)] text-[10px] font-mono">
                          {state.ippureCountryCode}
                          {state.ippureRiskScore !== null && state.ippureRiskScore !== undefined
                            ? ` · 风险${state.ippureRiskScore}`
                            : ''}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--muted)] truncate">
                      {target.kind === 'vps'
                        ? `TCP ${target.vpsHost}:${target.vpsPort}`
                        : target.proxyName}
                      {state.lastError ? ` · ${state.lastError}` : ''}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 lg:contents text-[11px] num font-mono">
                    <div className="lg:text-right">
                      <div className="text-[var(--ink)] font-semibold">
                        {state.avgRttMs !== null && state.avgRttMs !== undefined
                          ? `${state.avgRttMs}ms`
                          : '—'}
                      </div>
                      <div className="text-[10px] text-[var(--muted)]">
                        P95 {state.p95RttMs ?? '—'} · 抖动 {state.jitterMs ?? '—'}
                      </div>
                    </div>
                    <div className="lg:text-right min-w-[54px]">
                      <div className={state.lossPct > 0 ? 'text-[var(--amber-ink)] font-semibold' : 'text-[var(--green-ink)]'}>
                        {untested ? '—' : `${state.lossPct}%`}
                      </div>
                      <div className="text-[10px] text-[var(--muted)]">丢包</div>
                    </div>
                    <div className="lg:text-right min-w-[66px]">
                      <div className="text-[var(--brand-text)] font-semibold">
                        {state.downMbps !== null && state.downMbps !== undefined
                          ? `${state.downMbps} Mbps`
                          : '—'}
                      </div>
                      <div className="text-[10px] text-[var(--muted)]">隔离带宽</div>
                    </div>
                    <div className="flex items-center lg:justify-end">
                      <MiniHistorySparkline history={state.history} />
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={probingId !== null}
                      onClick={() => void handleProbe(target.id)}
                      className="sx-btn px-2 py-1 text-[11px]"
                    >
                      {probingId === target.id ? '探测中...' : '探测'}
                    </button>
                    <button
                      type="button"
                      disabled={target.kind === 'vps' || bwBusyId !== null}
                      title={
                        target.kind === 'vps'
                          ? '自有 VPS 仅支持 TCP 探测，隔离带宽测速仅支持代理节点'
                          : '通过隔离 ProbeMihomoWorker 执行有界下载测速（≤ 8 MiB / 6s）'
                      }
                      onClick={() => void handleBandwidth(target.id)}
                      className="sx-btn px-2 py-1 text-[11px] inline-flex items-center gap-1 disabled:opacity-45"
                    >
                      <Gauge className="w-3 h-3" />
                      <span>{bwBusyId === target.id ? '测速中' : '测带宽'}</span>
                    </button>
                    <ToggleSwitch
                      checked={target.enabled}
                      ariaLabel={`启用监控 ${target.name}`}
                      onChange={(next) => handleToggleTarget(target.id, next)}
                    />
                    <button
                      type="button"
                      onClick={() => handleRemoveTarget(target.id, target.name)}
                      aria-label={`移除监控 ${target.name}`}
                      className="p-1.5 rounded-md hover:bg-[var(--red-bg)] text-[var(--red-ink)] border-0 bg-transparent cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Auto-Switch Audit Log */}
      <section className="sx-card p-4 space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
            <Zap className="w-4 h-4 text-[var(--amber-ink)]" />
            <span>抗抖动切换日志</span>
          </h2>
          {snap && snap.switchLogs.length > 0 && (
            <button
              type="button"
              onClick={() => void handleClearLogs()}
              className="sx-btn px-2.5 py-1 text-[11px]"
            >
              清空记录
            </button>
          )}
        </div>
        {!snap || snap.switchLogs.length === 0 ? (
          <div className="text-xs text-[var(--muted)] py-3">
            暂无自动切换记录（达到连续离线次数或评分优势阈值且过冷却期后才会触发）。
          </div>
        ) : (
          <div className="space-y-1.5 max-h-[200px] overflow-y-auto">
            {snap.switchLogs.map((log, i) => (
              <div
                key={`${log.tsMs}-${i}`}
                className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/50 px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
              >
                <span className="font-medium text-[var(--ink)]">
                  [{log.group}] {log.fromNode ?? '默认'} → {log.toNode}
                </span>
                <span className="text-[11px] text-[var(--muted)]">{log.reason}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Add Subscription Node Modal */}
      <Modal
        open={addNodeOpen}
        onClose={() => setAddNodeOpen(false)}
        title="添加订阅节点监控"
        subtitle="可选指定临时首跳节点（不写入 chains.json）"
        widthClass="max-w-lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={() => setAddNodeOpen(false)} className="sx-btn px-3 py-1.5 text-xs">
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleAddNodeTarget()}
              data-testid="confirm-add-monitor-node-btn"
              className="sx-btn sx-btn-primary px-3.5 py-1.5 text-xs"
            >
              添加
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="text-xs text-[var(--ink-2)]">目标节点</div>
            <CSelect
              value={selectedNode}
              options={leafNodes}
              searchable
              placeholder="选择要监控的代理节点"
              ariaLabel="选择监控节点"
              testId="monitor-node-select"
              onChange={(val) => {
                setSelectedNode(val)
                if (!nodeDisplayName) setNodeDisplayName(val)
              }}
            />
          </div>
          <div className="space-y-1">
            <div className="text-xs text-[var(--ink-2)]">显示备注（可选）</div>
            <input
              type="text"
              value={nodeDisplayName}
              onChange={(e) => setNodeDisplayName(e.target.value)}
              placeholder="默认与节点名一致"
              className="sx-input text-xs"
            />
          </div>
          <div className="space-y-1">
            <div className="text-xs text-[var(--ink-2)]">临时首跳节点（可选）</div>
            <CSelect
              value={selectedFirstHop}
              options={firstHopOptions}
              searchable
              ariaLabel="选择临时首跳节点"
              testId="monitor-firsthop-select"
              onChange={setSelectedFirstHop}
            />
          </div>
        </div>
      </Modal>

      {/* Add Custom VPS Modal */}
      <Modal
        open={addVpsOpen}
        onClose={() => setAddVpsOpen(false)}
        title="添加自有 VPS TCP 监控"
        subtitle="仅允许公网单播 IP 或公网域名（防 SSRF）"
        widthClass="max-w-lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={() => setAddVpsOpen(false)} className="sx-btn px-3 py-1.5 text-xs">
              取消
            </button>
            <button
              type="submit"
              form="monitor-add-vps-form"
              data-testid="confirm-add-monitor-vps-btn"
              className="sx-btn sx-btn-primary px-3.5 py-1.5 text-xs"
            >
              添加
            </button>
          </div>
        }
      >
        <form
          id="monitor-add-vps-form"
          onSubmit={(e) => {
            e.preventDefault()
            void handleAddVpsTarget()
          }}
          className="space-y-3"
        >
          {vpsError && (
            <div role="alert" className="rounded-lg border border-[var(--red)]/30 bg-[var(--red-bg)] text-[var(--red-ink)] px-3 py-2 text-xs">
              {vpsError}
            </div>
          )}
          <div className="space-y-1">
            <label htmlFor="monitor-vps-name-input" className="block text-xs text-[var(--ink-2)]">VPS 名称</label>
            <input
              id="monitor-vps-name-input"
              type="text"
              value={vpsName}
              onChange={(e) => setVpsName(e.target.value)}
              placeholder="例如：美西主力机"
              data-testid="monitor-vps-name-input"
              className="sx-input text-xs"
            />
          </div>
          <div className="grid grid-cols-[1fr_110px] gap-2">
            <div className="space-y-1">
              <label htmlFor="monitor-vps-host-input" className="block text-xs text-[var(--ink-2)]">公网主机 / IP</label>
              <input
                id="monitor-vps-host-input"
                type="text"
                value={vpsHost}
                onChange={(e) => setVpsHost(e.target.value)}
                placeholder="1.1.1.1 或 vps.example.com"
                data-testid="monitor-vps-host-input"
                className="sx-input text-xs font-mono"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="monitor-vps-port-input" className="block text-xs text-[var(--ink-2)]">TCP 端口</label>
              <input
                id="monitor-vps-port-input"
                type="number"
                min={1}
                max={65535}
                value={vpsPort}
                onChange={(e) => setVpsPort(e.target.value)}
                data-testid="monitor-vps-port-input"
                className="sx-input text-xs font-mono"
              />
            </div>
          </div>
        </form>
      </Modal>

      {/* Auto-Switch Policy Modal */}
      <Modal
        open={policyOpen}
        onClose={() => setPolicyOpen(false)}
        title="抗抖动自动切换策略"
        subtitle="基于连续离线阈值、评分优势与冷却期防频繁来回切换"
        widthClass="max-w-lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={() => setPolicyOpen(false)} className="sx-btn px-3 py-1.5 text-xs">
              取消
            </button>
            <button
              type="submit"
              form="monitor-policy-form"
              className="sx-btn sx-btn-primary px-3.5 py-1.5 text-xs"
            >
              保存策略
            </button>
          </div>
        }
      >
        {policyDraft && (
          <form
            id="monitor-policy-form"
            onSubmit={(e) => {
              e.preventDefault()
              void handleSavePolicy()
            }}
            className="space-y-3"
          >
            {policyError && (
              <div role="alert" className="rounded-lg border border-[var(--red)]/30 bg-[var(--red-bg)] text-[var(--red-ink)] px-3 py-2 text-xs">
                {policyError}
              </div>
            )}
            <div className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/50 px-3 py-2">
              <span className="text-xs font-medium text-[var(--ink)]">启用自动择优切换</span>
              <ToggleSwitch
                checked={policyDraft.autoSwitchEnabled}
                ariaLabel="启用自动择优切换"
                onChange={(next) => setPolicyDraft({ ...policyDraft, autoSwitchEnabled: next })}
              />
            </div>
            <div className="space-y-1">
              <div className="text-xs text-[var(--ink-2)]">托管策略组（仅 Selector）</div>
              <CSelect
                value={policyDraft.targetGroup ?? ''}
                options={selectorGroupOptions}
                placeholder="请选择 Selector 策略组"
                ariaLabel="自动切换目标策略组"
                onChange={(val) => setPolicyDraft({ ...policyDraft, targetGroup: val || null })}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="space-y-1">
                <label htmlFor="monitor-fail-streak-input" className="block text-[11px] text-[var(--ink-2)]">离线阈值 (≥2)</label>
                <input
                  id="monitor-fail-streak-input"
                  type="text"
                  inputMode="numeric"
                  value={failStreakDraft}
                  onChange={(e) => setFailStreakDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 2))}
                  onBlur={() => {
                    const v = clampInt(failStreakDraft, 2, 10, policyDraft.failStreakThreshold)
                    setFailStreakDraft(String(v))
                    setPolicyDraft({ ...policyDraft, failStreakThreshold: v })
                  }}
                  className="sx-input text-xs font-mono num"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="monitor-score-margin-input" className="block text-[11px] text-[var(--ink-2)]">评分领先 (≥5)</label>
                <input
                  id="monitor-score-margin-input"
                  type="text"
                  inputMode="numeric"
                  value={scoreMarginDraft}
                  onChange={(e) => setScoreMarginDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 2))}
                  onBlur={() => {
                    const v = clampInt(scoreMarginDraft, 5, 40, policyDraft.scoreMargin)
                    setScoreMarginDraft(String(v))
                    setPolicyDraft({ ...policyDraft, scoreMargin: v })
                  }}
                  className="sx-input text-xs font-mono num"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="monitor-cooldown-input" className="block text-[11px] text-[var(--ink-2)]">冷却秒 (≥30)</label>
                <input
                  id="monitor-cooldown-input"
                  type="text"
                  inputMode="numeric"
                  value={cooldownDraft}
                  onChange={(e) => setCooldownDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 4))}
                  onBlur={() => {
                    const v = clampInt(cooldownDraft, 30, 3600, policyDraft.cooldownSecs)
                    setCooldownDraft(String(v))
                    setPolicyDraft({ ...policyDraft, cooldownSecs: v })
                  }}
                  className="sx-input text-xs font-mono num"
                />
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor="monitor-bw-url-input" className="block text-xs text-[var(--ink-2)]">隔离带宽测速 URL（≤ 8 MiB / 6s）</label>
              <input
                id="monitor-bw-url-input"
                type="url"
                value={policyDraft.bandwidthTestUrl}
                onChange={(e) =>
                  setPolicyDraft({ ...policyDraft, bandwidthTestUrl: e.target.value })
                }
                className="sx-input text-xs font-mono"
              />
            </div>
          </form>
        )}
      </Modal>
    </div>
  )
}
