import {
  Check,
  Copy,
  Download,
  Play,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CSelect } from '../components/CSelect'
import { getIpPureRiskMeta, IpPureInspector } from '../components/IpPureInspector'
import { Modal } from '../components/Modal'
import { RangeSlider } from '../components/RangeSlider'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api } from '../services/api'
import { getCachedProxyPool, setCachedProxyPool } from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import type { ProxyPoolConfig, ProxyPoolEntry } from '../types/sparklex'
import { copyTextWithFallback } from '../utils/clipboard'

type ExportFormat = 'socks5' | 'http' | 'colon' | 'json'

function formatExportText(cfg: ProxyPoolConfig, format: ExportFormat): string {
  const active = cfg.entries.filter((e) => e.enabled)
  const host = cfg.listenHost === '0.0.0.0' ? '127.0.0.1' : cfg.listenHost
  const hasAuth = Boolean(cfg.authUser.trim() && cfg.authPass)
  const authPrefix = hasAuth ? `${encodeURIComponent(cfg.authUser.trim())}:${encodeURIComponent(cfg.authPass)}@` : ''

  if (format === 'json') {
    return JSON.stringify(
      active.map((e) => ({
        port: e.port,
        host,
        protocol: cfg.protocol,
        proxyName: e.proxyName,
        remark: e.remark || '',
        username: hasAuth ? cfg.authUser.trim() : null,
        password: hasAuth ? cfg.authPass : null,
        exitIp: e.lastExitIp?.ip ?? null,
        countryCode: e.lastExitIp?.countryCode ?? null,
        riskScore: e.lastExitIp?.riskScore ?? null,
        purityScore: e.lastExitIp?.purityScore ?? null
      })),
      null,
      2
    )
  }
  return active
    .map((e) => {
      if (format === 'socks5') return `socks5://${authPrefix}${host}:${e.port}`
      if (format === 'http') return `http://${authPrefix}${host}:${e.port}`
      return hasAuth ? `${host}:${e.port}:${cfg.authUser.trim()}:${cfg.authPass}` : `${host}:${e.port}`
    })
    .join('\n')
}

export function ProxyPoolPage() {
  const { settings, proxies, coreStatus, refreshCore, notify } = useAppStore()
  const [cfg, setCfg] = useState<ProxyPoolConfig>(
    () =>
      getCachedProxyPool() ?? {
        enabled: false,
        startPort: 20101,
        listenHost: '127.0.0.1',
        protocol: 'mixed',
        authUser: '',
        authPass: '',
        maxRiskScore: 65,
        autoDisableHighRisk: false,
        entries: []
      }
  )
  const [busy, setBusy] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormat>('socks5')
  const [copiedExport, setCopiedExport] = useState(false)
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null)
  const [sortBy, setSortBy] = useState<'port' | 'delay' | 'risk'>('port')
  const [sourceGroup, setSourceGroup] = useState<string>('__all__')
  const [poolQuery, setPoolQuery] = useState('')
  const [clearAllOpen, setClearAllOpen] = useState(false)
  const [portDrafts, setPortDrafts] = useState<Record<string, string>>({})
  const [remarkDrafts, setRemarkDrafts] = useState<Record<string, string>>({})
  const [startPortDraft, setStartPortDraft] = useState(() =>
    String(getCachedProxyPool()?.startPort ?? 20101)
  )
  const riskTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyRowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyExportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const cfgRef = useRef(cfg)
  const lastSavedCfgRef = useRef(cfg)
  const persistSeqRef = useRef(0)
  const activeSavesRef = useRef(0)
  const persistChainRef = useRef<Promise<void>>(Promise.resolve())
  cfgRef.current = cfg

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (riskTimerRef.current) {
        clearTimeout(riskTimerRef.current)
        riskTimerRef.current = null
        void api.saveProxyPool(cfgRef.current).catch(() => undefined)
      }
      if (copyRowTimerRef.current) clearTimeout(copyRowTimerRef.current)
      if (copyExportTimerRef.current) clearTimeout(copyExportTimerRef.current)
    }
  }, [])

  const applyCfg = useCallback((next: ProxyPoolConfig) => {
    setCachedProxyPool(next)
    cfgRef.current = next
    lastSavedCfgRef.current = next
    if (mountedRef.current) {
      setCfg(next)
      setStartPortDraft(String(next.startPort))
    }
  }, [])

  const loadPool = useCallback(async () => {
    try {
      const data = await api.getProxyPool()
      applyCfg(data)
    } catch (e) {
      notify('err', `读取多端口代理池失败: ${String(e)}`)
    }
  }, [applyCfg, notify])

  useEffect(() => {
    void loadPool()
  }, [loadPool])

  const selectableNodes = useMemo(() => {
    const isConcrete = (name: string) => {
      if (!Object.prototype.hasOwnProperty.call(proxies.nodes, name)) return false
      const detail = proxies.nodes[name]
      return (
        Boolean(detail) &&
        detail.all.length === 0 &&
        !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(name.toUpperCase())
      )
    }
    const ordered: string[] = []
    const seen = new Set<string>()
    for (const g of proxies.groups) {
      if (g.name === 'GLOBAL') continue
      for (const member of g.all) {
        if (!seen.has(member) && isConcrete(member)) {
          seen.add(member)
          ordered.push(member)
        }
      }
    }
    const remaining: string[] = []
    for (const name of Object.keys(proxies.nodes)) {
      if (!seen.has(name) && isConcrete(name)) {
        seen.add(name)
        remaining.push(name)
      }
    }
    remaining.sort((a, b) => a.localeCompare(b, 'zh-CN'))
    return [...ordered, ...remaining]
  }, [proxies.groups, proxies.nodes])

  const groupNodeMap = useMemo(() => {
    const selectableSet = new Set(selectableNodes)
    const map = new Map<string, string[]>()
    for (const g of proxies.groups) {
      if (g.name === 'GLOBAL') continue
      const members: string[] = []
      const seen = new Set<string>()
      for (const member of g.all) {
        if (!seen.has(member) && selectableSet.has(member)) {
          seen.add(member)
          members.push(member)
        }
      }
      if (members.length > 0) {
        map.set(g.name, members)
      }
    }
    return map
  }, [proxies.groups, selectableNodes])

  const sourceGroupOptions = useMemo(
    () => [
      { value: '__all__', label: `全部节点 (${selectableNodes.length})` },
      ...Array.from(groupNodeMap.entries()).map(([name, list]) => ({
        value: name,
        label: `${name} (${list.length})`
      }))
    ],
    [groupNodeMap, selectableNodes.length]
  )

  useEffect(() => {
    if (sourceGroup !== '__all__' && !groupNodeMap.has(sourceGroup)) {
      setSourceGroup('__all__')
    }
  }, [sourceGroup, groupNodeMap])

  const scopedNodes = useMemo(
    () => (sourceGroup === '__all__' ? selectableNodes : groupNodeMap.get(sourceGroup) ?? []),
    [groupNodeMap, selectableNodes, sourceGroup]
  )

  const nodeOptions = useMemo(
    () => selectableNodes.map((n) => ({ value: n, label: n })),
    [selectableNodes]
  )

  const persist = (next: ProxyPoolConfig, successMsg?: string) => {
    if (riskTimerRef.current) {
      clearTimeout(riskTimerRef.current)
      riskTimerRef.current = null
    }
    const seq = ++persistSeqRef.current
    activeSavesRef.current += 1
    setBusy((cur) => cur ?? 'save')
    const run = persistChainRef.current.then(async () => {
      try {
        const saved = await api.saveProxyPool(next)
        if (seq === persistSeqRef.current) {
          applyCfg(saved)
        } else {
          lastSavedCfgRef.current = saved
        }
        if (successMsg) notify('ok', successMsg)
      } catch (e) {
        if (seq === persistSeqRef.current) {
          applyCfg(lastSavedCfgRef.current)
        }
        notify('err', String(e))
      } finally {
        activeSavesRef.current = Math.max(0, activeSavesRef.current - 1)
        if (mountedRef.current && activeSavesRef.current === 0) {
          setBusy((cur) => (cur === 'save' ? null : cur))
        }
      }
    })
    persistChainRef.current = run
    return run
  }

  const commitStartPort = () => {
    const trimmed = startPortDraft.trim()
    if (!/^\d+$/.test(trimmed)) {
      setStartPortDraft(String(cfgRef.current.startPort))
      notify('err', '起始端口必须在 1024 - 65535 之间')
      return
    }
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      setStartPortDraft(String(cfgRef.current.startPort))
      notify('err', '起始端口必须在 1024 - 65535 之间')
      return
    }
    if (n !== cfgRef.current.startPort) {
      void persist({ ...cfgRef.current, startPort: n })
    }
  }

  const flushPendingRiskAndSaves = async () => {
    if (riskTimerRef.current) {
      clearTimeout(riskTimerRef.current)
      riskTimerRef.current = null
      void persist(cfgRef.current)
    }
    await persistChainRef.current
  }

  const handleBatchAssign = async () => {
    if (scopedNodes.length === 0) {
      notify('err', '当前分组中没有可分配的代理节点，请先切换分组或导入订阅')
      return
    }
    const truncated = scopedNodes.length > 24
    setBusy('batch')
    try {
      await flushPendingRiskAndSaves()
      const updated = await api.batchAssignProxyPool(
        scopedNodes.slice(0, 24),
        cfgRef.current.startPort
      )
      persistSeqRef.current += 1
      applyCfg(updated)
      setPortDrafts({})
      setRemarkDrafts({})
      notify(
        'ok',
        truncated
          ? `已按连续端口分配前 24 / ${scopedNodes.length} 个独立出口（单次批量上限 24 个）`
          : `已按连续端口分配 ${updated.entries.length} 个独立出口`
      )
    } catch (e) {
      notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const handleStartEngine = async () => {
    setBusy('start')
    try {
      await flushPendingRiskAndSaves()
      await api.startProxyPoolEngine()
      await refreshCore()
      persistSeqRef.current += 1
      await loadPool()
      notify('ok', '多端口代理池引擎已启动（保留当前系统代理设置）')
    } catch (e) {
      notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const handleProbeAll = async () => {
    if (cfgRef.current.entries.length === 0) {
      notify('info', '请先分配代理池节点后再验纯')
      return
    }
    setBusy('probe')
    try {
      await flushPendingRiskAndSaves()
      const updated = await api.probeProxyPool()
      persistSeqRef.current += 1
      applyCfg(updated)
      setPortDrafts({})
      setRemarkDrafts({})
      notify('ok', '已完成多端口延迟与 IPPure 纯净度批量检测')
    } catch (e) {
      notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const updateEntry = (id: string, patch: Partial<ProxyPoolEntry>) => {
    const prev = cfgRef.current
    const next = {
      ...prev,
      entries: prev.entries.map((e) => (e.id === id ? { ...e, ...patch } : e))
    }
    cfgRef.current = next
    setCfg(next)
    void persist(next)
  }

  const handleAddSingleEntry = () => {
    if (scopedNodes.length === 0) {
      notify('err', '当前分组中没有可分配的代理节点')
      return
    }
    const prev = cfgRef.current
    const assigned = new Set(prev.entries.map((e) => e.proxyName))
    const pickedNode = scopedNodes.find((n) => !assigned.has(n)) ?? scopedNodes[0]
    const reserved = new Set<number>([
      7890,
      7891,
      7897,
      settings?.mixedPort ?? 17890,
      settings?.controllerPort ?? 17897,
      ...prev.entries.map((e) => e.port)
    ])
    let port = Math.max(1024, prev.startPort || 20101)
    while (reserved.has(port) && port <= 65535) {
      port += 1
    }
    if (port > 65535) {
      notify('err', '无可用端口')
      return
    }
    const entry: ProxyPoolEntry = {
      id: `pool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      port,
      proxyName: pickedNode,
      enabled: true,
      remark: '',
      lastDelayMs: null,
      lastExitIp: null,
      checkedAt: null
    }
    const next = { ...prev, entries: [...prev.entries, entry] }
    cfgRef.current = next
    setCfg(next)
    void persist(next, `已添加端口 :${port}（${pickedNode}）`)
  }

  const handleCleanupUnhealthy = () => {
    const prev = cfgRef.current
    const maxRisk = prev.maxRiskScore
    const kept = prev.entries.filter((e) => {
      const timedOut = e.lastDelayMs === 0
      const highRisk =
        e.lastExitIp?.riskScore !== null &&
        e.lastExitIp?.riskScore !== undefined &&
        e.lastExitIp.riskScore > maxRisk
      return !timedOut && !highRisk
    })
    const removed = prev.entries.length - kept.length
    if (removed === 0) {
      notify('info', '没有超时或超过风险阈值的端口')
      return
    }
    const next = { ...prev, entries: kept }
    const keptIds = new Set(kept.map((e) => e.id))
    setPortDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => keptIds.has(k))))
    setRemarkDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => keptIds.has(k))))
    cfgRef.current = next
    setCfg(next)
    void persist(next, `已清理 ${removed} 个高风险/超时端口`)
  }

  const formatSingleEndpoint = (entry: ProxyPoolEntry): string => {
    const host = cfg.listenHost === '0.0.0.0' ? '127.0.0.1' : cfg.listenHost
    const scheme = cfg.protocol === 'socks5' ? 'socks5' : 'http'
    const hasAuth = Boolean(cfg.authUser.trim() && cfg.authPass)
    const authPrefix = hasAuth
      ? `${encodeURIComponent(cfg.authUser.trim())}:${encodeURIComponent(cfg.authPass)}@`
      : ''
    return `${scheme}://${authPrefix}${host}:${entry.port}`
  }

  const handleCopyRow = async (entry: ProxyPoolEntry) => {
    const text = formatSingleEndpoint(entry)
    const ok = await copyTextWithFallback(text)
    if (ok) {
      if (copyRowTimerRef.current) clearTimeout(copyRowTimerRef.current)
      setCopiedRowId(entry.id)
      copyRowTimerRef.current = setTimeout(() => {
        copyRowTimerRef.current = null
        if (mountedRef.current) setCopiedRowId((cur) => (cur === entry.id ? null : cur))
      }, 1500)
      notify('ok', `已复制代理端点 :${entry.port}`)
    } else {
      notify('err', '复制失败，请使用「导出端点」手动复制')
    }
  }

  const commitEntryPort = (entry: ProxyPoolEntry) => {
    if (!(entry.id in portDrafts)) return
    const raw = portDrafts[entry.id].trim()
    setPortDrafts((prev) => {
      const next = { ...prev }
      delete next[entry.id]
      return next
    })
    if (!/^\d+$/.test(raw)) return
    const nextPort = Number(raw)
    if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
      notify('err', '端口必须在 1024 - 65535 之间')
      return
    }
    if (nextPort === entry.port) return
    const reservedPorts = new Set<number>([
      7890,
      7891,
      7897,
      settings?.mixedPort ?? 17890,
      settings?.controllerPort ?? 17897
    ])
    if (reservedPorts.has(nextPort)) {
      notify('err', `端口 :${nextPort} 为主代理或外部保留端口，请更换其他端口`)
      return
    }
    if (cfgRef.current.entries.some((e) => e.id !== entry.id && e.port === nextPort)) {
      notify('err', `端口 :${nextPort} 已被其他条目占用`)
      return
    }
    updateEntry(entry.id, { port: nextPort })
  }

  const commitEntryRemark = (entry: ProxyPoolEntry) => {
    if (!(entry.id in remarkDrafts)) return
    const nextRemark = remarkDrafts[entry.id].trim()
    setRemarkDrafts((prev) => {
      const next = { ...prev }
      delete next[entry.id]
      return next
    })
    if (nextRemark !== (entry.remark || '')) {
      updateEntry(entry.id, { remark: nextRemark })
    }
  }

  const sortedEntries = useMemo(() => {
    const q = poolQuery.trim().toLowerCase()
    const list = q
      ? cfg.entries.filter(
          (e) =>
            String(e.port).includes(q) ||
            e.proxyName.toLowerCase().includes(q) ||
            (e.remark || '').toLowerCase().includes(q) ||
            (e.lastExitIp?.ip || '').toLowerCase().includes(q) ||
            (e.lastExitIp?.countryCode || '').toLowerCase().includes(q)
        )
      : [...cfg.entries]
    if (sortBy === 'delay') {
      return list.sort((a, b) => {
        const rank = (d?: number | null) =>
          d !== null && d !== undefined && d > 0 ? d : d === 0 ? 200_000 : 100_000
        return rank(a.lastDelayMs) - rank(b.lastDelayMs)
      })
    }
    if (sortBy === 'risk') {
      return list.sort((a, b) => {
        const ra = a.lastExitIp?.riskScore ?? 999
        const rb = b.lastExitIp?.riskScore ?? 999
        return ra - rb
      })
    }
    return list.sort((a, b) => a.port - b.port)
  }, [cfg.entries, poolQuery, sortBy])

  const handleConfirmClearAll = () => {
    setClearAllOpen(false)
    setPoolQuery('')
    setExpandedId(null)
    const next = { ...cfgRef.current, entries: [] }
    setPortDrafts({})
    setRemarkDrafts({})
    cfgRef.current = next
    setCfg(next)
    void persist(next, '已清空全部代理池端口')
  }

  const removeEntry = (id: string) => {
    const prev = cfgRef.current
    const next = {
      ...prev,
      entries: prev.entries.filter((e) => e.id !== id)
    }
    setPortDrafts((d) => {
      if (!(id in d)) return d
      const copy = { ...d }
      delete copy[id]
      return copy
    })
    setRemarkDrafts((d) => {
      if (!(id in d)) return d
      const copy = { ...d }
      delete copy[id]
      return copy
    })
    cfgRef.current = next
    setCfg(next)
    void persist(next, '已移除代理池端口')
  }

  const exportText = useMemo(() => formatExportText(cfg, exportFormat), [cfg, exportFormat])

  const handleCopyExport = async () => {
    const ok = await copyTextWithFallback(exportText)
    if (ok) {
      if (copyExportTimerRef.current) clearTimeout(copyExportTimerRef.current)
      setCopiedExport(true)
      copyExportTimerRef.current = setTimeout(() => {
        copyExportTimerRef.current = null
        if (mountedRef.current) setCopiedExport(false)
      }, 1500)
      notify('ok', '已复制导出端点列表')
    } else {
      notify('err', '复制失败，请手动选中导出文本框复制')
    }
  }

  const enabledCount = cfg.entries.filter((e) => e.enabled).length

  return (
    <div className="space-y-4">
      {/* Pool Config & Batch Controls */}
      <section className="sx-card p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
              <Server className="w-4 h-4 text-[var(--brand)]" /> 多端口干净 IP 代理池
            </h2>
            <p className="text-xs text-[var(--muted)] mt-0.5">
              将订阅节点映射为连续独立端口（如 20101..），保留当前系统代理设置；并发验证延迟与 IPPure 纯净度
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs px-2.5 py-1 rounded-full bg-[var(--surface-2)] text-[var(--ink-2)] num">
              启用 {enabledCount} / {cfg.entries.length} ·{' '}
              {coreStatus?.running && cfg.enabled ? '引擎运行中' : '待启动'}
            </span>
            <div className="flex items-center gap-2 text-xs text-[var(--ink-2)]">
              <ToggleSwitch
                checked={cfg.enabled}
                ariaLabel="启用多端口代理池"
                onChange={(v) => void persist({ ...cfgRef.current, enabled: v })}
              />
              <span>启用代理池</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 text-xs">
          <div className="sx-card-subtle p-3 h-full flex flex-col justify-between gap-1.5">
            <label htmlFor="pool-start-port" className="text-[var(--muted)] block">
              起始端口
            </label>
            <input
              id="pool-start-port"
              type="text"
              inputMode="numeric"
              aria-label="代理池起始端口"
              className="sx-input font-mono text-xs num"
              value={startPortDraft}
              onChange={(e) => setStartPortDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 5))}
              onBlur={commitStartPort}
            />
          </div>

          <div className="sx-card-subtle p-3 h-full flex flex-col justify-between gap-1.5">
            <label className="text-[var(--muted)] block">入站协议</label>
            <SegmentedTabs<'mixed' | 'socks5' | 'http'>
              size="sm"
              fullWidth
              role="group"
              ariaLabel="代理池协议"
              value={cfg.protocol}
              onChange={(protocol) => void persist({ ...cfgRef.current, protocol })}
              options={[
                { value: 'mixed', label: 'Mixed' },
                { value: 'socks5', label: 'SOCKS5' },
                { value: 'http', label: 'HTTP' }
              ]}
            />
          </div>

          <div className="sx-card-subtle p-3 h-full flex flex-col justify-between gap-1.5">
            <label className="text-[var(--muted)] block">监听范围（0.0.0.0 需鉴权）</label>
            <SegmentedTabs<'127.0.0.1' | '0.0.0.0'>
              size="sm"
              fullWidth
              role="group"
              ariaLabel="代理池监听范围"
              value={cfg.listenHost}
              onChange={(listenHost) => void persist({ ...cfgRef.current, listenHost })}
              options={[
                { value: '127.0.0.1', label: '仅本机' },
                { value: '0.0.0.0', label: '局域网' }
              ]}
            />
          </div>

          <div className="sx-card-subtle p-3 h-full flex flex-col justify-between gap-1.5">
            <label className="text-[var(--muted)] block">可选鉴权（账号 / 密码）</label>
            <div className="flex gap-1.5 min-w-0">
              <input
                type="text"
                aria-label="代理池鉴权账号"
                className="sx-input text-xs min-w-0 flex-1"
                placeholder="账号"
                value={cfg.authUser}
                onChange={(e) => {
                  const next = { ...cfgRef.current, authUser: e.target.value }
                  cfgRef.current = next
                  setCfg(next)
                }}
                onBlur={() => void persist(cfgRef.current)}
              />
              <input
                type="password"
                aria-label="代理池鉴权密码"
                className="sx-input text-xs min-w-0 flex-1"
                placeholder="密码"
                value={cfg.authPass}
                onChange={(e) => {
                  const next = { ...cfgRef.current, authPass: e.target.value }
                  cfgRef.current = next
                  setCfg(next)
                }}
                onBlur={() => void persist(cfgRef.current)}
              />
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--line)]">
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div className="flex items-center gap-2 min-w-[240px]">
              <span className="text-[var(--muted)] shrink-0 num">风险阈值 ≤ {cfg.maxRiskScore}</span>
              <RangeSlider
                value={cfg.maxRiskScore}
                min={0}
                max={100}
                step={5}
                ariaLabel="代理池最大风险阈值"
                onChange={(v) => {
                  const next = { ...cfgRef.current, maxRiskScore: v }
                  cfgRef.current = next
                  setCfg(next)
                  if (riskTimerRef.current) clearTimeout(riskTimerRef.current)
                  riskTimerRef.current = setTimeout(() => {
                    riskTimerRef.current = null
                    void persist(cfgRef.current)
                  }, 300)
                }}
              />
            </div>
            <div className="flex items-center gap-2">
              <ToggleSwitch
                checked={cfg.autoDisableHighRisk}
                ariaLabel="自动停用高风险节点"
                onChange={(v) => void persist({ ...cfgRef.current, autoDisableHighRisk: v })}
              />
              <span className="text-[var(--ink-2)]">验纯后自动停用高风险端口</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleStartEngine()}
              className="sx-btn sx-btn-primary text-xs"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{busy === 'start' ? '启动中...' : '启动多端口引擎'}</span>
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleProbeAll()}
              className="sx-btn text-xs"
            >
              <Radar className={`w-3.5 h-3.5 ${busy === 'probe' ? 'animate-spin' : ''}`} />
              <span>{busy === 'probe' ? '验纯中...' : '并发测速与 IPPure 验纯'}</span>
            </button>
            <button
              type="button"
              disabled={enabledCount === 0}
              onClick={() => setExportOpen(true)}
              className="sx-btn text-xs"
            >
              <Download className="w-3.5 h-3.5" />
              <span>导出端点</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--line)]/60">
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-44 shrink-0">
              <CSelect
                value={sourceGroup}
                disabled={busy !== null}
                options={sourceGroupOptions}
                ariaLabel="来源策略组"
                onChange={setSourceGroup}
              />
            </div>
            <button
              type="button"
              disabled={busy !== null || scopedNodes.length === 0}
              onClick={handleAddSingleEntry}
              className="sx-btn text-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>添加端口</span>
            </button>
            <button
              type="button"
              disabled={busy !== null || scopedNodes.length === 0}
              onClick={() => void handleBatchAssign()}
              className="sx-btn text-xs"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>一键批量分配节点</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null || cfg.entries.length === 0}
              onClick={handleCleanupUnhealthy}
              className="sx-btn text-xs text-[var(--amber-ink)] border-[var(--amber)]/35 hover:bg-[var(--amber-bg)]"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>清理高风险/超时端口</span>
            </button>
            <button
              type="button"
              disabled={busy !== null || cfg.entries.length === 0}
              onClick={() => setClearAllOpen(true)}
              className="sx-btn text-xs text-[var(--red-ink)] border-[var(--red-ink)]/25 hover:bg-[var(--red-bg)]"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>清空全部端口</span>
            </button>
          </div>
        </div>
      </section>

      {/* Pool Entries List */}
      <section className="sx-card overflow-hidden">
        {cfg.entries.length > 0 && (
          <div className="px-3.5 py-2 border-b border-[var(--line)] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2.5 flex-1 min-w-[200px]">
              <span className="text-[var(--muted)] shrink-0 num">
                {poolQuery.trim()
                  ? `匹配 ${sortedEntries.length} / ${cfg.entries.length} 个端口映射`
                  : `共 ${cfg.entries.length} 个端口映射`}
              </span>
              <div className="relative flex-1 max-w-[240px]">
                <Search className="w-3 h-3 text-[var(--muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  data-page-search="true"
                  aria-label="筛选代理池端口"
                  placeholder="搜索端口、节点、备注或出口 IP..."
                  value={poolQuery}
                  onChange={(e) => setPoolQuery(e.target.value)}
                  className="sx-input text-xs py-1 pl-7 min-h-0 h-[var(--ctrl-h-sm)]"
                />
              </div>
            </div>
            <SegmentedTabs<'port' | 'delay' | 'risk'>
              size="xs"
              role="group"
              ariaLabel="代理池排序方式"
              value={sortBy}
              onChange={setSortBy}
              options={[
                { value: 'port', label: '按端口' },
                { value: 'delay', label: '按延迟' },
                { value: 'risk', label: '按风险' }
              ]}
            />
          </div>
        )}
        {cfg.entries.length === 0 ? (
          <div className="p-10 text-center text-xs text-[var(--muted)] space-y-2">
            <ShieldCheck className="w-6 h-6 mx-auto text-[var(--muted)]/60" />
            <div>当前代理池为空，点击右上角「一键批量分配节点」即可从当前订阅生成连续独立端口</div>
          </div>
        ) : sortedEntries.length === 0 ? (
          <div className="p-8 text-center text-xs text-[var(--muted)]">
            未找到匹配的代理池端口（“{poolQuery.trim()}”）
          </div>
        ) : (
          <div className="divide-y divide-[var(--line)]">
            {sortedEntries.map((entry) => {
              const info = entry.lastExitIp
              const riskMeta = getIpPureRiskMeta(info?.riskScore)
              const expanded = expandedId === entry.id
              const hasProbeMeta =
                (entry.lastDelayMs !== null && entry.lastDelayMs !== undefined) ||
                Boolean(info?.ip) ||
                Boolean(riskMeta) ||
                Boolean(info?.isResidential) ||
                Boolean(info?.isNative)
              return (
                <div key={entry.id} className="p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                      <input
                        type="text"
                        inputMode="numeric"
                        aria-label={`端口 ${entry.port} 编号`}
                        value={portDrafts[entry.id] ?? String(entry.port)}
                        onChange={(e) =>
                          setPortDrafts((prev) => ({
                            ...prev,
                            [entry.id]: e.target.value.replace(/[^\d]/g, '').slice(0, 5)
                          }))
                        }
                        onBlur={() => commitEntryPort(entry)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.currentTarget.blur()
                          }
                        }}
                        className="sx-input w-[84px] text-center font-mono text-sm font-semibold px-2 py-1 rounded-lg bg-[var(--brand-soft)] text-[var(--brand-text)] num shrink-0"
                      />
                      <div className="w-56 max-w-full min-w-[160px] shrink-0">
                        <CSelect
                          searchable
                          value={entry.proxyName}
                          ariaLabel={`端口 ${entry.port} 绑定节点`}
                          options={
                            nodeOptions.some((o) => o.value === entry.proxyName)
                              ? nodeOptions
                              : [{ value: entry.proxyName, label: entry.proxyName }, ...nodeOptions]
                          }
                          onChange={(proxyName) => updateEntry(entry.id, { proxyName })}
                        />
                      </div>
                      <input
                        type="text"
                        aria-label={`端口 ${entry.port} 备注`}
                        placeholder="备注"
                        value={remarkDrafts[entry.id] ?? (entry.remark || '')}
                        onChange={(e) =>
                          setRemarkDrafts((prev) => ({ ...prev, [entry.id]: e.target.value }))
                        }
                        onBlur={() => commitEntryRemark(entry)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.currentTarget.blur()
                          }
                        }}
                        className="sx-input text-xs w-36 max-w-full min-w-[100px] shrink-0"
                      />
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {info?.ip && (
                        <button
                          type="button"
                          onClick={() => setExpandedId(expanded ? null : entry.id)}
                          className="sx-btn sx-btn-sm text-xs"
                        >
                          {expanded ? '收起详情' : 'IPPure 详情'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy !== null}
                        aria-label={`检测端口 ${entry.port}`}
                        onClick={() => {
                          setBusy(`probe-${entry.id}`)
                          void flushPendingRiskAndSaves()
                            .then(() => api.probeProxyPool([entry.id]))
                            .then((res) => applyCfg(res))
                            .catch((e) => notify('err', String(e)))
                            .finally(() => {
                              if (mountedRef.current) setBusy(null)
                            })
                        }}
                        className="w-7 h-7 rounded-lg inline-flex items-center justify-center border-0 bg-transparent text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer"
                        title="单独探测此端口"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${busy === `probe-${entry.id}` ? 'animate-spin' : ''}`}
                        />
                      </button>
                      <button
                        type="button"
                        aria-label={`复制端口 ${entry.port} 地址`}
                        onClick={() => void handleCopyRow(entry)}
                        className="w-7 h-7 rounded-lg inline-flex items-center justify-center border-0 bg-transparent text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] cursor-pointer"
                        title="复制代理地址"
                      >
                        {copiedRowId === entry.id ? (
                          <Check className="w-3.5 h-3.5 text-[var(--green-ink)]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <ToggleSwitch
                        checked={entry.enabled}
                        ariaLabel={`启用端口 ${entry.port}`}
                        onChange={(enabled) => updateEntry(entry.id, { enabled })}
                      />
                      <button
                        type="button"
                        aria-label={`删除端口 ${entry.port}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => removeEntry(entry.id)}
                        className="w-7 h-7 rounded-lg inline-flex items-center justify-center border-0 bg-transparent text-[var(--muted)] hover:text-[var(--red-ink)] hover:bg-[var(--red-bg)] cursor-pointer"
                        title="删除此端口"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {hasProbeMeta && (
                    <div className="flex flex-wrap items-center gap-2 pl-1">
                      {entry.lastDelayMs !== null && entry.lastDelayMs !== undefined && (
                        <span
                          className={`text-xs font-mono px-2 py-0.5 rounded-full num ${
                            entry.lastDelayMs === 0
                              ? 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                              : entry.lastDelayMs < 250
                                ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                                : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                          }`}
                        >
                          {entry.lastDelayMs === 0 ? '超时' : `${entry.lastDelayMs} ms`}
                        </span>
                      )}

                      {info?.ip && (
                        <span className="text-xs font-mono text-[var(--ink-2)] num">
                          {info.ip}
                          {info.countryCode ? ` · ${info.countryCode}` : ''}
                        </span>
                      )}
                      {riskMeta && (
                        <span className={`text-[11px] px-2 py-0.5 rounded-full border num ${riskMeta.badgeCls}`}>
                          纯净 {riskMeta.purity}% · {riskMeta.label}
                        </span>
                      )}
                      {info?.isResidential && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--green-bg)] text-[var(--green-ink)]">
                          住宅 IP
                        </span>
                      )}
                      {info?.isNative && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)]">
                          原生
                        </span>
                      )}
                    </div>
                  )}

                  {expanded && info?.ip && (
                    <div className="pt-1">
                      <IpPureInspector data={info} compact showMap={false} />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <Modal
        open={exportOpen}
        title="批量导出多端口代理端点"
        subtitle={`仅导出已启用的 ${enabledCount} 个端口`}
        onClose={() => setExportOpen(false)}
        widthClass="max-w-xl"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setExportOpen(false)}>
              关闭
            </button>
            <button type="button" className="sx-btn sx-btn-primary" onClick={() => void handleCopyExport()}>
              {copiedExport ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedExport ? '已复制' : '复制全部'}</span>
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <SegmentedTabs<ExportFormat>
            size="xs"
            role="group"
            ariaLabel="导出格式"
            value={exportFormat}
            onChange={setExportFormat}
            options={[
              { value: 'socks5', label: 'socks5://' },
              { value: 'http', label: 'http://' },
              { value: 'colon', label: 'host:port:user:pass' },
              { value: 'json', label: 'JSON' }
            ]}
          />
          <textarea
            readOnly
            rows={10}
            aria-label="导出的代理端点"
            className="sx-input font-mono text-xs"
            value={exportText}
          />
        </div>
      </Modal>

      <Modal
        open={clearAllOpen}
        title="确认清空全部端口"
        subtitle={`将移除当前全部 ${cfg.entries.length} 个代理池端口映射，此操作保存后立即生效。`}
        onClose={() => setClearAllOpen(false)}
        widthClass="max-w-md"
        footer={
          <>
            <button type="button" className="sx-btn" onClick={() => setClearAllOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90"
              onClick={handleConfirmClearAll}
            >
              确认清空
            </button>
          </>
        }
      >
        <p className="text-xs text-[var(--ink-2)] leading-relaxed">
          确认要清空多端口代理池中的所有端口绑定吗？清空后可通过「一键批量分配节点」或「添加端口」重新生成。
        </p>
      </Modal>
    </div>
  )
}
