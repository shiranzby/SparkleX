import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  Network,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Zap
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { RangeSlider } from '../components/RangeSlider'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import { api } from '../services/api'
import {
  getCachedLinkAggregation,
  setCachedLinkAggregation
} from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import {
  MUX_OUTBOUND_NAME,
  type LinkAggregationConfig,
  type LinkAggregationLeg,
  type LinkAggregationSelftestResult,
  type LinkAggregationSnapshot
} from '../types/sparklex'

const FORBIDDEN_PROXY_OUTBOUNDS = new Set([
  MUX_OUTBOUND_NAME,
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'GLOBAL'
])

let legSeq = 0
function nextLegId(prefix: string): string {
  legSeq += 1
  return `${prefix}_${Date.now().toString(36)}_${legSeq.toString(36)}`
}

function formatRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s'
  if (bps < 1024) return `${Math.round(bps)} B/s`
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function LinkAggregationPage() {
  const { proxies, refreshProxies, notify } = useAppStore()
  const docVisible = useDocumentVisible()
  const initialSnap = useMemo(() => getCachedLinkAggregation(), [])
  const [snap, setSnap] = useState<LinkAggregationSnapshot | null>(initialSnap)
  const [draft, setDraft] = useState<LinkAggregationConfig | null>(initialSnap?.config ?? null)
  const [portText, setPortText] = useState(String(initialSnap?.config.listenPort ?? 17901))
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [selftest, setSelftest] = useState<LinkAggregationSelftestResult | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const savingRef = useRef(false)
  const pollSeqRef = useRef(0)

  const refresh = useCallback(async (syncDraft = false) => {
    if (savingRef.current) return
    const reqId = ++pollSeqRef.current
    try {
      const next = await api.getLinkAggregationSnapshot()
      if (reqId !== pollSeqRef.current || savingRef.current) return
      setCachedLinkAggregation(next)
      setSnap(next)
      if (syncDraft || !dirtyRef.current) {
        setDraft(next.config)
        setPortText(String(next.config.listenPort))
        setDirty(false)
      }
    } catch (e) {
      if (reqId !== pollSeqRef.current || savingRef.current) return
      setErrorMsg(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const didInitRef = useRef(false)
  useEffect(() => {
    if (!didInitRef.current) {
      didInitRef.current = true
      void refresh(!initialSnap)
    } else if (docVisible) {
      void refresh(false)
    }
    if (!docVisible) return
    const timer = window.setInterval(() => {
      void refresh(false)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [docVisible, refresh, initialSnap])

  const nicOptions = useMemo<CSelectOption[]>(() => {
    const nics = snap?.availableNics ?? []
    return nics.map((n) => ({
      value: `${n.ifIndex}|${n.alias}`,
      label: `${n.alias} (#${n.ifIndex})`,
      hint: n.connected ? '已连接物理网卡' : '未连接'
    }))
  }, [snap?.availableNics])

  const proxyOutboundOptions = useMemo<CSelectOption[]>(() => {
    const out: CSelectOption[] = []
    const seen = new Set<string>()
    for (const n of Object.values(proxies.nodes)) {
      const name = n.name.trim()
      if (!name || seen.has(name) || FORBIDDEN_PROXY_OUTBOUNDS.has(name) || FORBIDDEN_PROXY_OUTBOUNDS.has(name.toUpperCase())) {
        continue
      }
      if (n.all.length === 0) {
        seen.add(name)
        out.push({ value: name, label: name, hint: n.proxyType || '节点' })
      }
    }
    for (const g of proxies.groups) {
      const name = g.name.trim()
      if (
        !name ||
        g.hidden ||
        seen.has(name) ||
        FORBIDDEN_PROXY_OUTBOUNDS.has(name) ||
        FORBIDDEN_PROXY_OUTBOUNDS.has(name.toUpperCase())
      ) {
        continue
      }
      seen.add(name)
      out.push({ value: name, label: name, hint: `策略组 · ${g.groupType}` })
    }
    return out
  }, [proxies])

  const updateDraft = useCallback((fn: (prev: LinkAggregationConfig) => LinkAggregationConfig) => {
    setDraft((prev) => {
      if (!prev) return prev
      return fn(prev)
    })
    setDirty(true)
    setErrorMsg(null)
  }, [])

  const handleSave = async (overrideCfg?: LinkAggregationConfig, forceParsePortText = false) => {
    if (savingRef.current) return
    const baseCfg = overrideCfg ?? draft
    if (!baseCfg) return
    const parsedPort =
      !overrideCfg || forceParsePortText ? Number(portText.trim()) : baseCfg.listenPort
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65534) {
      setErrorMsg('监听端口必须为 1024–65534 之间的整数')
      return
    }
    const reqId = ++pollSeqRef.current
    savingRef.current = true
    setSaving(true)
    setErrorMsg(null)
    try {
      const payload: LinkAggregationConfig = { ...baseCfg, listenPort: parsedPort }
      const next = await api.saveLinkAggregationConfig(payload)
      setCachedLinkAggregation(next)
      setSnap(next)
      setDraft(next.config)
      setPortText(String(next.config.listenPort))
      setDirty(false)
      void refreshProxies().catch(() => undefined)
      notify('ok', '链路聚合配置已保存并应用')
    } catch (e) {
      if (reqId === pollSeqRef.current) {
        const msg = e instanceof Error ? e.message : String(e)
        setErrorMsg(msg)
        notify('err', msg)
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const handleToggleMaster = async (enabled: boolean) => {
    if (savingRef.current) return
    if (dirty && draft) {
      await handleSave({ ...draft, enabled }, true)
      return
    }
    const reqId = ++pollSeqRef.current
    savingRef.current = true
    setSaving(true)
    setErrorMsg(null)
    try {
      const next = await api.setLinkAggregationRunning(enabled)
      setCachedLinkAggregation(next)
      setSnap(next)
      setDraft(next.config)
      setPortText(String(next.config.listenPort))
      setDirty(false)
      void refreshProxies().catch(() => undefined)
      notify('ok', enabled ? '链路聚合引擎已启动' : '链路聚合引擎已停止')
    } catch (e) {
      if (reqId === pollSeqRef.current) {
        const msg = e instanceof Error ? e.message : String(e)
        setErrorMsg(msg)
        notify('err', msg)
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const handleImportNics = () => {
    const nics = snap?.availableNics ?? []
    if (nics.length === 0) {
      notify('info', '未检测到已连接的物理网卡')
      return
    }
    updateDraft((prev) => {
      const nextLegs = [...prev.legs]
      let added = 0
      for (const n of nics) {
        if (nextLegs.length >= 16) break
        const exists = nextLegs.some(
          (l) => l.mode === 'direct' && (l.ifIndex === n.ifIndex || l.nicAlias === n.alias)
        )
        if (!exists) {
          nextLegs.push({
            id: nextLegId('nic'),
            label: n.alias,
            nicAlias: n.alias,
            ifIndex: n.ifIndex,
            mode: 'direct',
            proxyName: '',
            weight: 10,
            enabled: true
          })
          added += 1
        }
      }
      if (added === 0) {
        notify('info', '活跃物理网卡均已在聚合列表中')
      } else {
        notify('ok', `已导入 ${added} 块活跃物理网卡`)
      }
      return { ...prev, legs: nextLegs }
    })
  }

  const handleAddLeg = () => {
    const firstNic = snap?.availableNics[0]
    updateDraft((prev) => {
      if (prev.legs.length >= 16) {
        notify('err', '最多支持 16 条聚合支路')
        return prev
      }
      const nextLeg: LinkAggregationLeg = {
        id: nextLegId('leg'),
        label: firstNic ? firstNic.alias : `支路 ${prev.legs.length + 1}`,
        nicAlias: firstNic?.alias ?? '',
        ifIndex: firstNic?.ifIndex ?? 0,
        mode: firstNic ? 'direct' : 'proxy',
        proxyName: firstNic ? '' : (proxyOutboundOptions[0]?.value ?? ''),
        weight: 10,
        enabled: true
      }
      return { ...prev, legs: [...prev.legs, nextLeg] }
    })
  }

  const handleSelftest = async () => {
    setTesting(true)
    setErrorMsg(null)
    try {
      const res = await api.runLinkAggregationSelftest()
      setSelftest(res)
      notify('ok', `并发自检完成：${res.succeededStreams}/${res.totalStreams} 线程成功`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setErrorMsg(msg)
      notify('err', msg)
    } finally {
      setTesting(false)
    }
  }

  const runtimeById = useMemo(
    () => new Map((snap?.legs ?? []).map((l) => [l.id, l])),
    [snap?.legs]
  )

  const totalUpBps = useMemo(
    () => (snap?.legs ?? []).reduce((sum, l) => sum + (l.upBps || 0), 0),
    [snap?.legs]
  )
  const totalDownBps = useMemo(
    () => (snap?.legs ?? []).reduce((sum, l) => sum + (l.downBps || 0), 0),
    [snap?.legs]
  )
  const nowMs = Date.now()
  const quarantinedCount = (snap?.legs ?? []).filter(
    (l) => l.enabled && l.quarantinedUntilMs > nowMs
  ).length
  const healthyCount = (snap?.legs ?? []).filter(
    (l) => l.enabled && l.quarantinedUntilMs <= nowMs
  ).length

  const cfg = draft ?? snap?.config

  return (
    <div className="space-y-4" data-testid="link-aggregation-page">
      {/* Header & Control Card */}
      <section className="sx-card p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[var(--brand-soft)] text-[var(--brand)] flex items-center justify-center shrink-0">
              <GitMerge className="w-4.5 h-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-[var(--ink)]">
                  多网卡链路聚合（HypoMux 级调度）
                </h2>
                <span
                  data-testid="mux-status-badge"
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    snap?.running
                      ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                      : 'bg-[var(--surface-2)] text-[var(--muted)]'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      snap?.running ? 'bg-[var(--green-ink)]' : 'bg-[var(--muted)]'
                    }`}
                  />
                  {snap?.running
                    ? `运行中 · 127.0.0.1:${snap.activeListenPort ?? cfg?.listenPort ?? 17901}`
                    : '未启动'}
                </span>
              </div>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                以原生 SOCKS5/HTTP 双协议汇聚多张物理网卡（WinSock <code className="text-[11px]">IP_UNICAST_IF</code>）或代理节点，提供出口 <code className="text-[11px]">{MUX_OUTBOUND_NAME}</code> 供应用分流与规则一键选用。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/60">
              <span className="text-xs text-[var(--ink-2)]">聚合引擎</span>
              <ToggleSwitch
                checked={Boolean(snap?.config.enabled)}
                onChange={(v) => void handleToggleMaster(v)}
                ariaLabel="启用链路聚合引擎"
                disabled={saving}
                testId="mux-master-toggle"
              />
            </div>
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => void refresh(true)}
              disabled={saving}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className={`sx-btn text-xs ${dirty ? '' : 'sx-btn-primary'}`}
              onClick={() => void handleSelftest()}
              disabled={testing}
              data-testid="mux-selftest-btn"
            >
              <Zap className="w-3.5 h-3.5" />
              <span>{testing ? '自检中...' : '8 线程并发自检'}</span>
            </button>
          </div>
        </div>

        {/* KPI Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0">
            <div className="text-[11px] text-[var(--muted)]">聚合实时吞吐</div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm font-semibold tabular-nums text-[var(--ink)]">
              <span className="text-[var(--amber-ink)] whitespace-nowrap">↑ {formatRate(totalUpBps)}</span>
              <span className="text-[var(--brand-text)] whitespace-nowrap">↓ {formatRate(totalDownBps)}</span>
            </div>
          </div>
          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0">
            <div className="text-[11px] text-[var(--muted)]">活跃流 / 大象流 (≥64 KiB)</div>
            <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--ink)]">
              {snap?.totalActiveFlows ?? 0} / <span className="text-[var(--secondary-text)]">{snap?.totalHeavyFlows ?? 0}</span>
            </div>
          </div>
          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0">
            <div className="text-[11px] text-[var(--muted)]">健康 / 隔离支路</div>
            <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--ink)]">
              <span className="text-[var(--green-ink)]">{healthyCount}</span> /{' '}
              <span className={quarantinedCount > 0 ? 'text-[var(--red-ink)]' : 'text-[var(--muted)]'}>
                {quarantinedCount}
              </span>
            </div>
          </div>
          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0">
            <div className="text-[11px] text-[var(--muted)]">Mihomo 注入出口</div>
            <div className="mt-1 text-xs font-mono font-medium text-[var(--ink)] truncate">
              {snap?.outboundProxyName ?? MUX_OUTBOUND_NAME}
            </div>
          </div>
        </div>

        {(errorMsg || snap?.lastError) && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-[var(--red-ink)]/30 bg-[var(--red-bg)] px-3 py-2 text-xs text-[var(--red-ink)]"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg ?? snap?.lastError}</span>
          </div>
        )}

        {/* Global Scheduler Settings */}
        {cfg && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-[var(--line)]">
            <div className="space-y-1.5 min-w-0">
              <label htmlFor="mux-port-input" className="text-[11px] font-medium text-[var(--muted)]">
                本地监听端口（1024–65534）
              </label>
              <input
                id="mux-port-input"
                type="number"
                min={1024}
                max={65534}
                value={portText}
                data-testid="mux-port-input"
                aria-label="链路聚合本地监听端口"
                onChange={(e) => {
                  setPortText(e.target.value)
                  setDirty(true)
                  setErrorMsg(null)
                }}
                className="sx-input w-full text-xs tabular-nums"
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <div className="text-[11px] font-medium text-[var(--muted)]">调度算法</div>
              <SegmentedTabs
                fullWidth
                value={cfg.scheduler === 'weighted_rr' ? 'weighted_rr' : 'anti_starvation'}
                onChange={(v) => updateDraft((p) => ({ ...p, scheduler: v }))}
                options={[
                  { value: 'anti_starvation', label: '抗饥饿动态均衡' },
                  { value: 'weighted_rr', label: '平滑加权轮询' }
                ]}
                ariaLabel="选择聚合调度算法"
                testId="mux-scheduler-tabs"
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
                <span>首字节前重试次数</span>
                <span className="tabular-nums font-medium text-[var(--ink)]">{cfg.failoverRetries} 次</span>
              </div>
              <RangeSlider
                value={cfg.failoverRetries}
                min={1}
                max={3}
                step={1}
                onChange={(v) => updateDraft((p) => ({ ...p, failoverRetries: v }))}
                ariaLabel="首字节前重试次数"
                testId="mux-retries-slider"
              />
            </div>

            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
                <span>故障隔离时长</span>
                <span className="tabular-nums font-medium text-[var(--ink)]">{cfg.quarantineSecs} 秒</span>
              </div>
              <RangeSlider
                value={cfg.quarantineSecs}
                min={3}
                max={120}
                step={3}
                onChange={(v) => updateDraft((p) => ({ ...p, quarantineSecs: v }))}
                ariaLabel="故障隔离时长"
                testId="mux-quarantine-slider"
              />
            </div>
          </div>
        )}
      </section>

      {/* Selftest Distribution Panel */}
      {selftest && (
        <section
          className="sx-card p-4 space-y-2.5 border-[var(--brand-line)]"
          data-testid="mux-selftest-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--ink)]">
              <CheckCircle2 className="w-4 h-4 text-[var(--green-ink)]" />
              <span>8 线程回环并发自检结果（{selftest.succeededStreams}/{selftest.totalStreams} · {selftest.elapsedMs} ms）</span>
            </div>
            <span className="text-[11px] text-[var(--muted)]">{selftest.detail}</span>
          </div>
          <div className="space-y-1.5">
            {Object.entries(selftest.perLegStreams).map(([legId, count]) => {
              const pct = selftest.totalStreams > 0 ? Math.round((count / selftest.totalStreams) * 100) : 0
              const label = draft?.legs.find((l) => l.id === legId)?.label ?? legId
              return (
                <div key={legId} className="flex items-center gap-2.5 text-xs">
                  <span className="w-32 shrink-0 truncate text-[var(--ink-2)]">{label}</span>
                  <div className="flex-1 h-2.5 rounded-full bg-[var(--surface-2)] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[var(--brand)] transition-all duration-300"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <span className="w-20 shrink-0 text-right tabular-nums text-[var(--muted)]">
                    {count} 流 ({pct}%)
                  </span>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* Legs Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
          <Network className="w-4 h-4 text-[var(--brand)]" />
          <span>聚合支路列表（{cfg?.legs.length ?? 0}/16）</span>
          {dirty && (
            <span className="text-[11px] font-normal text-[var(--amber-ink)]">有未保存更改</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="sx-btn text-xs"
            onClick={handleImportNics}
            data-testid="mux-import-nics-btn"
          >
            <Activity className="w-3.5 h-3.5" />
            <span>一键导入活跃物理网卡</span>
          </button>
          <button
            type="button"
            className="sx-btn text-xs"
            onClick={handleAddLeg}
            data-testid="mux-add-leg-btn"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新增支路</span>
          </button>
          <button
            type="button"
            className="sx-btn sx-btn-primary text-xs"
            onClick={() => void handleSave()}
            disabled={saving || !dirty}
            data-testid="mux-save-btn"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{saving ? '保存中...' : '保存并应用'}</span>
          </button>
        </div>
      </div>

      {/* Legs Grid */}
      {!cfg || cfg.legs.length === 0 ? (
        <section className="sx-card p-8 text-center text-xs text-[var(--muted)]">
          暂无聚合支路，点击「一键导入活跃物理网卡」或「新增支路」添加多网卡直出或代理节点线路。
        </section>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          {cfg.legs.map((leg) => {
            const rt = runtimeById.get(leg.id)
            const isQuarantined = Boolean(rt && rt.quarantinedUntilMs > nowMs)
            const qSecsLeft = isQuarantined && rt
              ? Math.max(1, Math.ceil((rt.quarantinedUntilMs - nowMs) / 1000))
              : 0
            const selectedNicVal = nicOptions.some((o) => o.value === `${leg.ifIndex}|${leg.nicAlias}`)
              ? `${leg.ifIndex}|${leg.nicAlias}`
              : (nicOptions[0]?.value ?? '')

            return (
              <section
                key={leg.id}
                data-testid={`mux-leg-card-${leg.id}`}
                className="sx-card p-4 h-full flex flex-col justify-between gap-3"
              >
                <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <ToggleSwitch
                      checked={leg.enabled}
                      onChange={(enabled) =>
                        updateDraft((p) => ({
                          ...p,
                          legs: p.legs.map((x) => (x.id === leg.id ? { ...x, enabled } : x))
                        }))
                      }
                      ariaLabel={`启用支路 ${leg.label}`}
                      testId={`mux-leg-toggle-${leg.id}`}
                    />
                    <input
                      type="text"
                      value={leg.label}
                      maxLength={64}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          legs: p.legs.map((x) =>
                            x.id === leg.id ? { ...x, label: e.target.value } : x
                          )
                        }))
                      }
                      className="sx-input text-xs font-medium min-w-0 flex-1"
                      aria-label={`支路名称 ${leg.id}`}
                    />
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!leg.enabled ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                        已停用
                      </span>
                    ) : isQuarantined ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--red-bg)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--red-ink)]">
                        <ShieldAlert className="w-3 h-3" />
                        隔离 {qSecsLeft}s
                      </span>
                    ) : rt?.connected ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--green-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--green-ink)]">
                        健康
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                        待命
                      </span>
                    )}
                    <button
                      type="button"
                      className="sx-btn px-2 py-1 text-xs text-[var(--red-ink)] hover:bg-[var(--red-bg)]"
                      aria-label={`删除支路 ${leg.label || '未命名'}`}
                      onClick={() =>
                        updateDraft((p) => ({
                          ...p,
                          legs: p.legs.filter((x) => x.id !== leg.id)
                        }))
                      }
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <div className="text-[11px] text-[var(--muted)]">出站模式</div>
                    <CSelect
                      value={leg.mode === 'proxy' ? 'proxy' : 'direct'}
                      options={[
                        { value: 'direct', label: '物理网卡直出 (IP_UNICAST_IF)' },
                        { value: 'proxy', label: '代理节点分流' }
                      ]}
                      onChange={(mode) =>
                        updateDraft((p) => ({
                          ...p,
                          legs: p.legs.map((x) =>
                            x.id === leg.id
                              ? {
                                  ...x,
                                  mode,
                                  proxyName:
                                    mode === 'proxy' && !x.proxyName
                                      ? (proxyOutboundOptions[0]?.value ?? '')
                                      : x.proxyName
                                }
                              : x
                          )
                        }))
                      }
                      ariaLabel={`支路 ${leg.label} 出站模式`}
                    />
                  </div>

                  {leg.mode === 'proxy' ? (
                    <div className="space-y-1">
                      <div className="text-[11px] text-[var(--muted)]">代理目标（已禁用内置/自环出口）</div>
                      <CSelect
                        value={leg.proxyName}
                        options={proxyOutboundOptions}
                        placeholder="选择节点或策略组"
                        onChange={(proxyName) =>
                          updateDraft((p) => ({
                            ...p,
                            legs: p.legs.map((x) => (x.id === leg.id ? { ...x, proxyName } : x))
                          }))
                        }
                        ariaLabel={`支路 ${leg.label} 代理目标`}
                      />
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="text-[11px] text-[var(--muted)]">绑定物理网卡</div>
                      <CSelect
                        value={selectedNicVal}
                        options={nicOptions}
                        placeholder="未检测到物理网卡"
                        onChange={(val) => {
                          const [idxStr, ...rest] = val.split('|')
                          const ifIndex = Number(idxStr) || 0
                          const nicAlias = rest.join('|')
                          updateDraft((p) => ({
                            ...p,
                            legs: p.legs.map((x) =>
                              x.id === leg.id ? { ...x, ifIndex, nicAlias } : x
                            )
                          }))
                        }}
                        ariaLabel={`支路 ${leg.label} 绑定网卡`}
                      />
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
                    <span>调度权重</span>
                    <span className="tabular-nums font-medium text-[var(--ink)]">{leg.weight}</span>
                  </div>
                  <RangeSlider
                    value={leg.weight}
                    min={1}
                    max={20}
                    step={1}
                    onChange={(weight) =>
                      updateDraft((p) => ({
                        ...p,
                        legs: p.legs.map((x) => (x.id === leg.id ? { ...x, weight } : x))
                      }))
                    }
                    ariaLabel={`支路 ${leg.label} 权重`}
                    testId={`mux-leg-weight-${leg.id}`}
                  />
                </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--line)]/70 text-[11px] tabular-nums text-[var(--muted)]">
                  <div className="flex items-center gap-3">
                    <span className="text-[var(--amber-ink)]">↑ {formatRate(rt?.upBps ?? 0)}</span>
                    <span className="text-[var(--brand-text)]">↓ {formatRate(rt?.downBps ?? 0)}</span>
                    <span>
                      累计 {formatBytes((rt?.totalTxBytes ?? 0) + (rt?.totalRxBytes ?? 0))}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span>活跃 {rt?.activeFlows ?? 0}</span>
                    <span>大象 {rt?.heavyFlows ?? 0}</span>
                    <span>RTT {rt?.ewmaRttMs != null ? `${rt.ewmaRttMs} ms` : '--'}</span>
                  </div>
                </div>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
