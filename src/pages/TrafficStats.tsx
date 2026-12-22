import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Layers,
  RefreshCw,
  Search,
  Shield,
  Trash2
} from 'lucide-react'
import { CSelect, type CSelectOption } from '../components/CSelect'
import { Modal } from '../components/Modal'
import { ModuleCustomizerPopover } from '../components/ModuleCustomizerPopover'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import { api } from '../services/api'
import {
  clearTrafficStatsCache,
  getCachedTrafficStats,
  setCachedTrafficStats
} from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import { formatBytes } from '../utils/format'
import {
  DEFAULT_ADVANCED_CUSTOMIZATION,
  normalizeAdvancedCustomization,
  type TrafficBucketPoint,
  type TrafficBucketWindow,
  type TrafficStatsReport
} from '../types/sparklex'

const TRAFFIC_WIDGET_DEFS = [
  { id: 'summary_cards', label: '流量汇总指标卡' },
  { id: 'trend_chart', label: '流量趋势柱状图' },
  { id: 'breakdown_table', label: '网卡 / 规则 / 节点 / 应用明细表' }
] as const

export { formatBytes }

export type TrafficRangeKey =
  | 'today'
  | 'yesterday'
  | 'last_24h'
  | 'this_month'
  | 'last_month'
  | 'last_30d'

type BreakdownTab = 'rules' | 'proxies' | 'apps' | 'nics'
type TrafficSource = 'nic' | 'proxy' | 'combined'
type SortKey = 'total' | 'download' | 'upload' | 'count'

const RANGE_OPTIONS: { key: TrafficRangeKey; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: 'yesterday', label: '昨天' },
  { key: 'last_24h', label: '最近 24 小时' },
  { key: 'this_month', label: '本月' },
  { key: 'last_month', label: '上月' },
  { key: 'last_30d', label: '最近 30 天' }
]

export function toHourEpoch(ms: number): number {
  return Math.floor(ms / 3_600_000)
}

export function buildRangeWindows(
  range: TrafficRangeKey,
  nowDate = new Date()
): TrafficBucketWindow[] {
  const year = nowDate.getFullYear()
  const month = nowDate.getMonth()
  const day = nowDate.getDate()

  if (range === 'today' || range === 'yesterday') {
    const offsetDay = range === 'yesterday' ? -1 : 0
    const startDate = new Date(year, month, day + offsetDay, 0, 0, 0, 0)
    const startHour = toHourEpoch(startDate.getTime())
    return Array.from({ length: 24 }, (_, h) => {
      const hourStart = startHour + h
      return {
        startHourEpoch: hourStart,
        endHourEpoch: hourStart + 1,
        label: `${String(h).padStart(2, '0')}:00`
      }
    })
  }

  if (range === 'last_24h') {
    const currentHourStart = new Date(
      year,
      month,
      day,
      nowDate.getHours(),
      0,
      0,
      0
    ).getTime()
    const currentHourEpoch = toHourEpoch(currentHourStart)
    const firstHourEpoch = currentHourEpoch - 23
    return Array.from({ length: 24 }, (_, idx) => {
      const hEpoch = firstHourEpoch + idx
      const dt = new Date(hEpoch * 3_600_000)
      return {
        startHourEpoch: hEpoch,
        endHourEpoch: hEpoch + 1,
        label: `${String(dt.getHours()).padStart(2, '0')}:00`
      }
    })
  }

  if (range === 'this_month') {
    const daysCount = day
    return Array.from({ length: daysCount }, (_, i) => {
      const dStart = new Date(year, month, i + 1, 0, 0, 0, 0)
      const dEnd = new Date(year, month, i + 2, 0, 0, 0, 0)
      return {
        startHourEpoch: toHourEpoch(dStart.getTime()),
        endHourEpoch: toHourEpoch(dEnd.getTime()),
        label: `${month + 1}/${i + 1}`
      }
    })
  }

  if (range === 'last_month') {
    const prevMonthEnd = new Date(year, month, 0)
    const prevYear = prevMonthEnd.getFullYear()
    const prevMonth = prevMonthEnd.getMonth()
    const daysInPrev = prevMonthEnd.getDate()
    return Array.from({ length: daysInPrev }, (_, i) => {
      const dStart = new Date(prevYear, prevMonth, i + 1, 0, 0, 0, 0)
      const dEnd = new Date(prevYear, prevMonth, i + 2, 0, 0, 0, 0)
      return {
        startHourEpoch: toHourEpoch(dStart.getTime()),
        endHourEpoch: toHourEpoch(dEnd.getTime()),
        label: `${prevMonth + 1}/${i + 1}`
      }
    })
  }

  return Array.from({ length: 30 }, (_, i) => {
    const dOffset = i - 29
    const dStart = new Date(year, month, day + dOffset, 0, 0, 0, 0)
    const dEnd = new Date(year, month, day + dOffset + 1, 0, 0, 0, 0)
    return {
      startHourEpoch: toHourEpoch(dStart.getTime()),
      endHourEpoch: toHourEpoch(dEnd.getTime()),
      label: `${dStart.getMonth() + 1}/${dStart.getDate()}`
    }
  })
}

const NICE_UNIT_STEPS = [
  1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100, 150, 200, 250, 300,
  400, 500, 600, 800, 1024
]

export function computeNiceScaleMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 1024
  let scale = 1
  while (rawMax / scale > 1024) {
    scale *= 1024
  }
  const norm = rawMax / scale
  for (const step of NICE_UNIT_STEPS) {
    if (norm <= step) return step * scale
  }
  return 1024 * scale
}

function StackedTrafficChart({ buckets }: { buckets: TrafficBucketPoint[] }) {
  const chartUid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [chartWidth, setChartWidth] = useState(720)
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 120) {
          setChartWidth(Math.floor(entry.contentRect.width))
        }
      }
    })
    ro.observe(el)
    setChartWidth(Math.max(320, Math.floor(el.clientWidth || 720)))
    return () => ro.disconnect()
  }, [])

  const height = 228
  const padLeft = 68
  const padRight = 14
  const padTop = 16
  const padBottom = 28
  const plotW = Math.max(120, chartWidth - padLeft - padRight)
  const plotH = height - padTop - padBottom

  const rawMax = Math.max(
    0,
    ...buckets.map((b) => (b.uploadBytes || 0) + (b.downloadBytes || 0))
  )
  const scaleMax = computeNiceScaleMax(rawMax)
  const yTicks = [1, 0.75, 0.5, 0.25, 0]

  const count = Math.max(1, buckets.length)
  const colW = plotW / count
  const barW = Math.max(4, Math.min(26, colW * 0.58))
  const labelStride = count > 20 ? Math.ceil(count / 8) : count > 12 ? 2 : 1

  const hoveredBucket = hoveredIdx !== null ? buckets[hoveredIdx] ?? null : null
  const tooltipOnRight = hoveredIdx !== null ? hoveredIdx < count / 2 : true

  return (
    <div ref={containerRef} className="relative w-full select-none">
      <svg
        width={chartWidth}
        height={height}
        viewBox={`0 0 ${chartWidth} ${height}`}
        className="w-full h-[228px] overflow-visible"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        <defs>
          {buckets.map((b, idx) => {
            const total = b.uploadBytes + b.downloadBytes
            if (total <= 0) return null
            let downH = b.downloadBytes > 0 ? Math.max(1.5, (b.downloadBytes / scaleMax) * plotH) : 0
            let upH = b.uploadBytes > 0 ? Math.max(1.5, (b.uploadBytes / scaleMax) * plotH) : 0
            if (downH + upH > plotH) {
              const factor = plotH / (downH + upH)
              downH *= factor
              upH *= factor
            }
            const totalH = Math.min(plotH, Math.max(3, downH + upH))
            const cx = padLeft + idx * colW + (colW - barW) / 2
            const topY = padTop + plotH - totalH
            return (
              <clipPath
                key={`clip-${b.startHourEpoch}-${idx}`}
                id={`bar-clip-${chartUid}-${idx}`}
              >
                <rect x={cx} y={topY} width={barW} height={totalH} rx={3} />
              </clipPath>
            )
          })}
        </defs>

        {yTicks.map((ratio) => {
          const y = padTop + plotH * (1 - ratio)
          const labelVal = scaleMax * ratio
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                y1={y}
                x2={chartWidth - padRight}
                y2={y}
                stroke="var(--line)"
                strokeDasharray={ratio === 0 ? undefined : '3 3'}
              />
              <text
                x={padLeft - 8}
                y={y + 3.5}
                textAnchor="end"
                fontSize={10}
                fill="var(--muted)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {ratio === 0 ? '0 B' : formatBytes(labelVal)}
              </text>
            </g>
          )
        })}

        {buckets.map((b, idx) => {
          const cx = padLeft + idx * colW + (colW - barW) / 2
          const colStart = padLeft + idx * colW
          const total = b.uploadBytes + b.downloadBytes
          const dimmed = hoveredIdx !== null && hoveredIdx !== idx
          const isHovered = hoveredIdx === idx

          let downH = b.downloadBytes > 0 ? Math.max(1.5, (b.downloadBytes / scaleMax) * plotH) : 0
          let upH = b.uploadBytes > 0 ? Math.max(1.5, (b.uploadBytes / scaleMax) * plotH) : 0
          if (downH + upH > plotH) {
            const factor = plotH / (downH + upH)
            downH *= factor
            upH *= factor
          }

          const downY = padTop + plotH - downH
          const upY = downY - upH

          return (
            <g
              key={`${b.startHourEpoch}-${idx}`}
              onMouseEnter={() => setHoveredIdx(idx)}
              className="cursor-pointer"
              style={{
                opacity: dimmed ? 0.34 : 1,
                transition: 'opacity 140ms var(--ease-out)'
              }}
            >
              {isHovered && (
                <rect
                  x={colStart + 1}
                  y={padTop}
                  width={Math.max(2, colW - 2)}
                  height={plotH}
                  rx={4}
                  fill="var(--brand-soft)"
                />
              )}
              {total > 0 && (
                <g clipPath={`url(#bar-clip-${chartUid}-${idx})`}>
                  {downH > 0 && (
                    <rect
                      x={cx}
                      y={downY}
                      width={barW}
                      height={downH}
                      fill="var(--brand)"
                    />
                  )}
                  {upH > 0 && (
                    <rect
                      x={cx}
                      y={upY}
                      width={barW}
                      height={upH}
                      fill="var(--amber)"
                    />
                  )}
                </g>
              )}
              <rect
                x={colStart}
                y={padTop}
                width={colW}
                height={plotH}
                fill="transparent"
              />
              {idx % labelStride === 0 && (
                <text
                  x={colStart + colW / 2}
                  y={height - 6}
                  textAnchor="middle"
                  fontSize={10}
                  fill={isHovered ? 'var(--ink)' : 'var(--muted)'}
                  fontWeight={isHovered ? 600 : 400}
                >
                  {b.label}
                </text>
              )}
            </g>
          )
        })}
      </svg>

      {hoveredBucket && (
        <div
          className={`pointer-events-none absolute top-2 z-10 min-w-[164px] rounded-xl border bg-[var(--popover-surface)] px-3 py-2 text-xs shadow-lg ${
            tooltipOnRight ? 'right-3' : 'left-16'
          }`}
          style={{ backdropFilter: 'var(--popover-blur)', WebkitBackdropFilter: 'var(--popover-blur)' }}
        >
          <div className="font-semibold text-[var(--ink)] mb-1">{hoveredBucket.label}</div>
          <div className="flex items-center justify-between gap-4 text-[var(--ink-2)]">
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-xs bg-[var(--brand)]" /> 下载
            </span>
            <span className="font-mono">{formatBytes(hoveredBucket.downloadBytes)}</span>
          </div>
          <div className="flex items-center justify-between gap-4 text-[var(--ink-2)] mt-0.5">
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-xs bg-[var(--amber)]" /> 上传
            </span>
            <span className="font-mono">{formatBytes(hoveredBucket.uploadBytes)}</span>
          </div>
          <div className="flex items-center justify-between gap-4 border-t mt-1.5 pt-1 font-medium text-[var(--ink)]">
            <span>合计</span>
            <span className="font-mono">
              {formatBytes(hoveredBucket.uploadBytes + hoveredBucket.downloadBytes)}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

function SortIcon({ active, asc }: { active: boolean; asc: boolean }) {
  if (!active) return <ArrowUpDown className="w-3 h-3 opacity-60" />
  return asc ? (
    <ArrowUp className="w-3 h-3 text-[var(--brand)]" />
  ) : (
    <ArrowDown className="w-3 h-3 text-[var(--brand)]" />
  )
}

export function TrafficStatsPage() {
  const { settings, layoutEditMode, patchAdvanced, navigateWithFilter, notify } = useAppStore()
  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )
  const trafficOrder = adv.trafficWidgets
  const trafficReorder = usePointerReorder<string>({
    groupId: 'traffic-widgets',
    items: trafficOrder,
    disabled: !layoutEditMode,
    onReorder: (next) => {
      void patchAdvanced({ trafficWidgets: next }).catch(() => undefined)
    }
  })
  const visibleTrafficOrder = trafficReorder.previewOrder ?? trafficOrder

  const [range, setRange] = useState<TrafficRangeKey>('today')
  const [source, setSource] = useState<TrafficSource>('nic')
  const [selectedNic, setSelectedNic] = useState<string>('all_physical')
  const [report, setReport] = useState<TrafficStatsReport | null>(() =>
    getCachedTrafficStats('today|nic|all_physical')
  )
  const [loading, setLoading] = useState(() => getCachedTrafficStats('today|nic|all_physical') === null)
  const [tab, setTab] = useState<BreakdownTab>('nics')
  const [query, setQuery] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('total')
  const [sortAsc, setSortAsc] = useState(false)
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const [clearing, setClearing] = useState(false)
  const reqIdRef = useRef(0)
  const loadedKeyRef = useRef('')
  const prevVisibleRef = useRef(true)
  const docVisible = useDocumentVisible()

  const loadStats = useCallback(async (options?: { silent?: boolean; manual?: boolean }) => {
    const cacheKey = `${range}|${source}|${selectedNic}`
    const cached = getCachedTrafficStats(cacheKey)
    const silent = Boolean(options?.silent)
    const myReqId = ++reqIdRef.current
    if (cached && !options?.manual) {
      setReport(cached)
      setLoading(false)
    } else if (!silent) {
      setLoading(true)
    }
    try {
      const freshWindows = buildRangeWindows(range)
      const data =
        selectedNic === 'all_physical'
          ? await api.getTrafficStats(freshWindows, source)
          : await api.getTrafficStats(freshWindows, source, selectedNic)
      if (reqIdRef.current !== myReqId) return
      setCachedTrafficStats(cacheKey, data)
      setReport(data)
    } catch (e) {
      if (reqIdRef.current === myReqId && !silent && (!cached || Boolean(options?.manual))) {
        notify('err', `读取流量统计失败：${String(e)}`)
      }
    } finally {
      if (reqIdRef.current === myReqId) {
        setLoading(false)
      }
    }
  }, [notify, range, selectedNic, source])

  useEffect(() => {
    const key = `${range}:${source}:${selectedNic}`
    const keyChanged = loadedKeyRef.current !== key
    if (keyChanged) {
      loadedKeyRef.current = key
      void loadStats({ silent: false })
    } else if (!prevVisibleRef.current && docVisible) {
      void loadStats({ silent: true })
    }
    prevVisibleRef.current = docVisible

    if (!docVisible) return
    const timer = window.setInterval(() => {
      void loadStats({ silent: true })
    }, 10000)
    return () => {
      window.clearInterval(timer)
    }
  }, [docVisible, loadStats, range, selectedNic, source])

  useEffect(() => {
    return () => {
      loadedKeyRef.current = ''
      reqIdRef.current += 1
    }
  }, [])

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortAsc((v) => !v)
    } else {
      setSortKey(key)
      setSortAsc(false)
    }
  }

  const nicOptions = useMemo<CSelectOption[]>(() => {
    const opts: CSelectOption[] = [
      { value: 'all_physical', label: '全部物理网卡（默认）', hint: '排除虚拟与 TUN 网卡防双计' },
      { value: 'all_nics', label: '全部网卡（含虚拟 / TUN）', hint: '含虚拟 / TUN，叠加路径流量会并入合计' }
    ]
    const nics = report?.nics ?? []
    for (const n of nics) {
      const badge =
        n.isPhysical === false
          ? n.connected === false
            ? '虚拟·离线'
            : '虚拟'
          : n.connected === false
            ? '离线'
            : '物理'
      opts.push({
        value: n.nicName,
        label: n.nicName,
        badge,
        hint: `↓ ${formatBytes(n.downloadBytes)} / ↑ ${formatBytes(n.uploadBytes)}`
      })
    }
    if (
      selectedNic !== 'all_physical' &&
      selectedNic !== 'all_nics' &&
      !nics.some((n) => n.nicName === selectedNic)
    ) {
      opts.push({
        value: selectedNic,
        label: selectedNic,
        badge: '已选',
        hint: '当前周期暂无新增流量'
      })
    }
    return opts
  }, [report?.nics, selectedNic])

  const nicTableTotalBytes = useMemo(
    () => (report?.nics ?? []).reduce((acc, n) => acc + n.uploadBytes + n.downloadBytes, 0),
    [report?.nics]
  )

  const handleSelectNic = useCallback(
    (nextNic: string) => {
      setSelectedNic(nextNic)
      if (source === 'proxy') setSource('nic')
    },
    [source]
  )

  const toggleNicSelection = (nicName: string) => {
    if (source === 'proxy') {
      setSource('nic')
      setSelectedNic(nicName)
      return
    }
    setSelectedNic((curr) => (curr === nicName ? 'all_physical' : nicName))
  }

  const normalizedRows = useMemo(() => {
    if (!report) return []
    const needle = query.trim().toLowerCase()
    const raw =
      tab === 'nics'
        ? (report.nics ?? []).map((n) => ({
            id: `nic-${n.nicName}`,
            title: n.nicName,
            subtitle:
              n.isPhysical === false
                ? n.connected === false
                  ? '虚拟 / TUN 网卡（离线）'
                  : '虚拟 / TUN 网卡'
                : n.connected === false
                  ? '物理网卡（离线）'
                  : '物理网卡累计流量',
            upload: n.uploadBytes,
            download: n.downloadBytes,
            total: n.uploadBytes + n.downloadBytes,
            count: 0
          }))
        : tab === 'rules'
        ? report.rules.map((r) => ({
            id: `${r.rule}|${r.action}`,
            title: r.rule,
            subtitle: r.action,
            upload: r.uploadBytes,
            download: r.downloadBytes,
            total: r.uploadBytes + r.downloadBytes,
            count: r.hitCount
          }))
        : tab === 'proxies'
          ? report.proxies.map((p) => ({
              id: p.proxyName,
              title: p.proxyName,
              subtitle: `${p.connectionCount} 次连接`,
              upload: p.uploadBytes,
              download: p.downloadBytes,
              total: p.uploadBytes + p.downloadBytes,
              count: p.connectionCount
            }))
          : report.apps.map((a) => ({
              id: a.processName,
              title: a.processName,
              subtitle: a.processPath ?? `${a.connectionCount} 次连接`,
              upload: a.uploadBytes,
              download: a.downloadBytes,
              total: a.uploadBytes + a.downloadBytes,
              count: a.connectionCount
            }))

    const filtered = needle
      ? raw.filter(
          (row) =>
            row.title.toLowerCase().includes(needle) ||
            row.subtitle.toLowerCase().includes(needle)
        )
      : raw

    return [...filtered].sort((a, b) => {
      const diff = a[sortKey] - b[sortKey]
      return sortAsc ? diff : -diff
    })
  }, [query, report, sortAsc, sortKey, tab])

  const rangeTotalBytes = (report?.totalUploadBytes ?? 0) + (report?.totalDownloadBytes ?? 0)

  const handleConfirmClear = async () => {
    setClearing(true)
    try {
      await api.clearTrafficStats()
      clearTrafficStatsCache()
      setConfirmClearOpen(false)
      notify('ok', '已清空历史流量统计')
      await loadStats({ manual: true })
    } catch (e) {
      notify('err', `清空流量统计失败：${String(e)}`)
    } finally {
      setClearing(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs<TrafficRangeKey>
          value={range}
          onChange={setRange}
          wrap
          ariaLabel="统计周期"
          testId="traffic-range-tabs"
          options={RANGE_OPTIONS.map((opt) => ({ value: opt.key, label: opt.label }))}
        />

        <div className="flex items-center gap-2">
          <ModuleCustomizerPopover
            buttonLabel="模块"
            title="流量统计模块显示与排序"
            items={TRAFFIC_WIDGET_DEFS}
            orderedIds={adv.trafficWidgets}
            visibleIds={adv.trafficWidgets}
            onChangeVisible={(next) => {
              void patchAdvanced({ trafficWidgets: next }).catch(() => undefined)
            }}
            onChangeOrder={(next) => {
              const visibleSet = new Set(adv.trafficWidgets)
              const filtered = next.filter((id) => visibleSet.has(id))
              void patchAdvanced({ trafficWidgets: filtered }).catch(() => undefined)
            }}
            onReset={() => {
              void patchAdvanced({
                trafficWidgets: [...DEFAULT_ADVANCED_CUSTOMIZATION.trafficWidgets]
              }).catch(() => undefined)
            }}
            testId="traffic-customizer"
          />
          <button
            type="button"
            className="sx-btn sx-pressable"
            onClick={() => void loadStats({ manual: true })}
            disabled={loading}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
          <button
            type="button"
            className="sx-btn sx-pressable text-[var(--red-ink)]"
            onClick={() => setConfirmClearOpen(true)}
          >
            <Trash2 className="w-3.5 h-3.5" />
            清空统计
          </button>
        </div>
      </div>

      {/* Data source switcher, PC NIC selector & clickable NIC pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs<TrafficSource>
            size="sm"
            role="group"
            ariaLabel="流量统计来源"
            testId="traffic-source-tabs"
            value={source}
            onChange={setSource}
            options={[
              { value: 'nic', label: '电脑网卡流量' },
              { value: 'proxy', label: '代理转发流量' },
              { value: 'combined', label: '全量合并' }
            ]}
          />
          <div className="w-72 max-w-full">
            <CSelect
              value={selectedNic}
              options={nicOptions}
              onChange={handleSelectNic}
              searchable={nicOptions.length > 6}
              ariaLabel="选择电脑网卡"
              testId="traffic-nic-select"
            />
          </div>
          {source === 'proxy' && (
            <span className="text-[11px] text-[var(--muted)]">
              代理模式下不按网卡过滤（选网卡将切回网卡口径）
            </span>
          )}
        </div>
        {(report?.nics ?? []).length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {(report?.nics ?? []).map((n) => {
              const active = source !== 'proxy' && selectedNic === n.nicName
              const stateTag =
                n.isPhysical === false
                  ? n.connected === false
                    ? '（虚拟·离线）'
                    : '（虚拟）'
                  : n.connected === false
                    ? '（离线）'
                    : ''
              return (
                <button
                  key={n.nicName}
                  type="button"
                  aria-pressed={active}
                  title={active ? '点击恢复为全部物理网卡' : `点击仅查看网卡 ${n.nicName}`}
                  onClick={() => toggleNicSelection(n.nicName)}
                  className={`px-2.5 py-0.5 rounded-full border num cursor-pointer transition-colors ${
                    active
                      ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand-text)] font-medium'
                      : 'bg-[var(--surface-2)] border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--brand-line)]'
                  }`}
                >
                  {n.nicName}
                  {stateTag} · ↓ {formatBytes(n.downloadBytes)} / ↑ {formatBytes(n.uploadBytes)}
                </button>
              )
            })}
          </div>
        )}
      </div>

      {(() => {
        const displayNic = report?.selectedNic || selectedNic
        return visibleTrafficOrder.map((widgetId) => {
        const dragProps = layoutEditMode ? trafficReorder.bindDragSource(widgetId) : {}
        const dragCls =
          layoutEditMode && trafficReorder.draggingId === widgetId
            ? 'cursor-grabbing'
            : layoutEditMode
              ? 'ring-1 ring-dashed ring-[var(--brand)]/50 cursor-grab'
              : ''

        if (widgetId === 'summary_cards') {
          return (
            <div key={widgetId} {...dragProps} className={`grid grid-cols-2 lg:grid-cols-4 gap-3 rounded-xl ${dragCls}`}>
              <div className="sx-card p-3.5">
                <div className="flex items-center justify-between text-xs text-[var(--muted)]">
                  <span>周期总流量</span>
                  <BarChart3 className="w-4 h-4 text-[var(--brand)]" />
                </div>
                <div className="mt-1.5 text-xl font-bold text-[var(--ink)] tabular-nums">
                  {formatBytes(rangeTotalBytes)}
                </div>
              </div>
              <div className="sx-card p-3.5">
                <div className="flex items-center justify-between text-xs text-[var(--muted)]">
                  <span>下载流量</span>
                  <ArrowDown className="w-4 h-4 text-[var(--brand)]" />
                </div>
                <div className="mt-1.5 text-xl font-bold text-[var(--brand-text)] tabular-nums">
                  {formatBytes(report?.totalDownloadBytes ?? 0)}
                </div>
              </div>
              <div className="sx-card p-3.5">
                <div className="flex items-center justify-between text-xs text-[var(--muted)]">
                  <span>上传流量</span>
                  <ArrowUp className="w-4 h-4 text-[var(--amber)]" />
                </div>
                <div className="mt-1.5 text-xl font-bold text-[var(--amber-ink)] tabular-nums">
                  {formatBytes(report?.totalUploadBytes ?? 0)}
                </div>
              </div>
              <div className="sx-card p-3.5">
                <div className="flex items-center justify-between text-xs text-[var(--muted)]">
                  <span>
                    {source === 'nic'
                      ? displayNic === 'all_physical'
                        ? '活跃物理网卡'
                        : displayNic === 'all_nics'
                          ? '活跃网卡（含虚拟）'
                          : '当前选中网卡'
                      : '代理连接累计'}
                  </span>
                  <Activity className="w-4 h-4 text-[var(--green)]" />
                </div>
                <div
                  className={`mt-1.5 font-bold text-[var(--ink)] tabular-nums truncate ${
                    source === 'nic' && displayNic !== 'all_physical' && displayNic !== 'all_nics'
                      ? 'text-base'
                      : 'text-xl'
                  }`}
                  title={
                    source === 'nic' && displayNic !== 'all_physical' && displayNic !== 'all_nics'
                      ? displayNic
                      : undefined
                  }
                >
                  {source === 'nic'
                    ? displayNic === 'all_physical'
                      ? (report?.nics ?? [])
                          .filter((n) => n.isPhysical !== false && n.connected !== false)
                          .length.toLocaleString()
                      : displayNic === 'all_nics'
                        ? (report?.nics ?? []).filter((n) => n.connected !== false).length.toLocaleString()
                        : displayNic
                    : (report?.totalConnections ?? 0).toLocaleString()}
                </div>
              </div>
            </div>
          )
        }

        if (widgetId === 'trend_chart') {
          return (
            <section key={widgetId} {...dragProps} className={`sx-card p-4 space-y-3 ${dragCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--ink)]">
                    {source === 'nic'
                      ? displayNic === 'all_physical'
                        ? '电脑网卡流量趋势'
                        : displayNic === 'all_nics'
                          ? '全部网卡流量趋势（含虚拟 / TUN）'
                          : `网卡流量趋势 · ${displayNic}`
                      : source === 'combined'
                        ? displayNic === 'all_physical'
                          ? '全量流量趋势'
                          : displayNic === 'all_nics'
                            ? '全量流量趋势（含虚拟 / TUN）'
                            : `全量流量趋势 · ${displayNic}`
                        : '代理流量趋势'}
                  </h3>
                  <p className="text-[11px] text-[var(--muted)] mt-0.5">
                    {source === 'nic'
                      ? displayNic === 'all_physical'
                        ? '每 2 秒采样物理网卡字节计数（以太网 / Wi-Fi），无需启动托管内核即可观察本机流量'
                        : '已按所选网卡过滤时段趋势与汇总（再次点击已选网卡可切回全部物理网卡）'
                      : source === 'combined'
                        ? '按时段取 max(所选网卡, 代理转发)，避免代理流量经物理网卡被重复计算'
                        : '仅统计经代理线路转发的流量（自动排除直连与本地规则）· 悬停柱状条查看时段明细'}
                  </p>
                </div>
                <div className="flex items-center gap-3 text-xs text-[var(--muted)]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-xs bg-[var(--brand)]" /> 下载
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-xs bg-[var(--amber)]" /> 上传
                  </span>
                </div>
              </div>

              <StackedTrafficChart buckets={report?.buckets ?? []} />
            </section>
          )
        }

        if (widgetId === 'breakdown_table') {
          return (
            <section key={widgetId} {...dragProps} className={`sx-card p-4 space-y-3 ${dragCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-3" data-reorder-ignore="true">
                <SegmentedTabs<BreakdownTab>
                  value={tab}
                  onChange={setTab}
                  ariaLabel="流量明细维度"
                  testId="traffic-breakdown-tabs"
                  options={[
                    {
                      value: 'nics',
                      label: `网卡明细 (${report?.nics?.length ?? 0})`,
                      icon: BarChart3
                    },
                    {
                      value: 'rules',
                      label: `规则明细 (${report?.rules.length ?? 0})`,
                      icon: Shield
                    },
                    {
                      value: 'proxies',
                      label: `代理节点 (${report?.proxies.length ?? 0})`,
                      icon: Layers
                    },
                    {
                      value: 'apps',
                      label: `应用明细 (${report?.apps.length ?? 0})`,
                      icon: Activity
                    }
                  ]}
                />

                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    data-page-search="true"
                    aria-label="搜索网卡、规则、节点或进程名"
                    className="sx-input pl-8"
                    placeholder="搜索网卡 / 规则 / 节点 / 进程名..."
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
              </div>

              <div className="overflow-x-auto" data-reorder-ignore="true">
          <table className="w-full min-w-[560px] text-xs border-collapse">
            <thead>
              <tr className="border-b text-[var(--muted)] text-left whitespace-nowrap">
                <th className="py-2 pr-3 font-medium">
                  {tab === 'nics'
                    ? '电脑网卡'
                    : tab === 'rules'
                      ? '匹配规则'
                      : tab === 'proxies'
                        ? '出口节点'
                        : '应用 / 进程'}
                </th>
                <th
                  className="py-2 px-2 font-medium text-right whitespace-nowrap"
                  aria-sort={
                    sortKey === 'download' ? (sortAsc ? 'ascending' : 'descending') : 'none'
                  }
                >
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 bg-transparent border-0 cursor-pointer font-medium ${
                      sortKey === 'download' ? 'text-[var(--brand-text)]' : 'text-inherit'
                    }`}
                    onClick={() => handleSort('download')}
                  >
                    下载 <SortIcon active={sortKey === 'download'} asc={sortAsc} />
                  </button>
                </th>
                <th
                  className="py-2 px-2 font-medium text-right whitespace-nowrap"
                  aria-sort={
                    sortKey === 'upload' ? (sortAsc ? 'ascending' : 'descending') : 'none'
                  }
                >
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 bg-transparent border-0 cursor-pointer font-medium ${
                      sortKey === 'upload' ? 'text-[var(--brand-text)]' : 'text-inherit'
                    }`}
                    onClick={() => handleSort('upload')}
                  >
                    上传 <SortIcon active={sortKey === 'upload'} asc={sortAsc} />
                  </button>
                </th>
                <th
                  className="py-2 px-2 font-medium text-right whitespace-nowrap"
                  aria-sort={sortKey === 'total' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 bg-transparent border-0 cursor-pointer font-medium ${
                      sortKey === 'total' ? 'text-[var(--brand-text)]' : 'text-inherit'
                    }`}
                    onClick={() => handleSort('total')}
                  >
                    总计 <SortIcon active={sortKey === 'total'} asc={sortAsc} />
                  </button>
                </th>
                <th
                  className="py-2 pl-2 font-medium text-right whitespace-nowrap"
                  aria-sort={sortKey === 'count' ? (sortAsc ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 bg-transparent border-0 cursor-pointer font-medium ${
                      sortKey === 'count' ? 'text-[var(--brand-text)]' : 'text-inherit'
                    }`}
                    onClick={() => handleSort('count')}
                  >
                    连接数 <SortIcon active={sortKey === 'count'} asc={sortAsc} />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {normalizedRows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-[var(--muted)]">
                    {tab === 'nics'
                      ? '当前周期暂无网卡流量记录'
                      : '当前周期暂无代理流量记录'}
                  </td>
                </tr>
              ) : (
                normalizedRows.map((row) => {
                  const pctBase = tab === 'nics' ? nicTableTotalBytes : rangeTotalBytes
                  const pct =
                    pctBase > 0
                      ? Math.min(100, Math.round((row.total / pctBase) * 1000) / 10)
                      : 0
                  const isNicRow = tab === 'nics'
                  const isNicSelected = isNicRow && source !== 'proxy' && selectedNic === row.title
                  const clickable = !isNicRow && row.title !== '其他（合并项）'
                  const navigateRow = () => {
                    if (!clickable) return
                    if (tab === 'apps') navigateWithFilter('connections', row.title)
                    else if (tab === 'rules') navigateWithFilter('rules', row.title)
                    else if (tab === 'proxies') navigateWithFilter('proxies', row.title)
                  }
                  return (
                    <tr
                      key={row.id}
                      role={clickable ? 'button' : undefined}
                      tabIndex={clickable ? 0 : undefined}
                      onClick={clickable ? navigateRow : undefined}
                      onKeyDown={
                        clickable
                          ? (e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                navigateRow()
                              }
                            }
                          : undefined
                      }
                      title={clickable ? '点击跳转并筛选对应明细' : undefined}
                      className={`border-b border-[var(--line)]/60 transition-colors ${
                        isNicSelected
                          ? 'bg-[var(--brand-soft)]/55 hover:bg-[var(--brand-soft)]/75'
                          : isNicRow
                            ? 'hover:bg-[var(--surface-2)]/70'
                            : clickable
                              ? 'hover:bg-[var(--surface-2)]/70 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--brand)]'
                              : ''
                      }`}
                    >
                      <td className="py-2.5 pr-3 max-w-[320px]">
                        {isNicRow ? (
                          <button
                            type="button"
                            aria-pressed={isNicSelected}
                            onClick={() => toggleNicSelection(row.title)}
                            title={
                              isNicSelected
                                ? '点击恢复为全部物理网卡'
                                : `点击筛选网卡 ${row.title}`
                            }
                            className="w-full text-left bg-transparent border-0 p-0 cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]"
                          >
                            <div className="font-medium text-[var(--ink)] truncate">{row.title}</div>
                            <div className="text-[11px] text-[var(--muted)] truncate">
                              {row.subtitle}
                            </div>
                          </button>
                        ) : (
                          <>
                            <div className="font-medium text-[var(--ink)] truncate">{row.title}</div>
                            <div className="text-[11px] text-[var(--muted)] truncate">
                              {row.subtitle}
                            </div>
                          </>
                        )}
                        <div className="mt-1 h-1 w-full rounded-full bg-[var(--soft)] overflow-hidden">
                          {row.total > 0 && (
                            <div
                              className="h-full rounded-full bg-[var(--brand)] transition-all duration-300"
                              style={{ width: `${Math.max(2, pct)}%` }}
                            />
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[var(--brand-text)] tabular-nums whitespace-nowrap">
                        {formatBytes(row.download)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-[var(--amber-ink)] tabular-nums whitespace-nowrap">
                        {formatBytes(row.upload)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono font-semibold text-[var(--ink)] tabular-nums whitespace-nowrap">
                        {formatBytes(row.total)}
                        <span className="ml-1 text-[10px] font-normal text-[var(--muted)]">
                          ({pct}%)
                        </span>
                      </td>
                      <td className="py-2.5 pl-2 text-right font-mono text-[var(--muted)] tabular-nums whitespace-nowrap">
                        {tab === 'nics' ? '—' : row.count}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
          )
        }
        return null
      })})()}

      <Modal
        open={confirmClearOpen}
        title="清空持久化流量统计"
        subtitle="将清除本地记录的小时级历史流量、规则分布与节点排行"
        onClose={() => setConfirmClearOpen(false)}
        widthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              className="sx-btn"
              onClick={() => setConfirmClearOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="sx-btn sx-pressable bg-[var(--red-solid)] text-white border-transparent hover:opacity-90"
              onClick={() => void handleConfirmClear()}
              disabled={clearing}
            >
              {clearing ? '清空中...' : '确认清空'}
            </button>
          </>
        }
      >
        <p className="text-xs leading-relaxed text-[var(--ink-2)]">
          此操作仅清理 <code className="font-mono">traffic-stats.json</code> 中的历史统计，不会影响订阅配置、分流规则或内核运行状态。
        </p>
      </Modal>
    </div>
  )
}
