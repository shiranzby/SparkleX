import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, LocateFixed, Minus, Plus } from 'lucide-react'
import { FlagIcon } from './FlagIcon'
import { openExternalUrl } from '../utils/openExternalUrl'
import {
  formatIpLocationFull,
  resolveIpPurityPercent,
  translateIpNetworkTags
} from '../utils/ipPureFormat'

export interface IpPureData {
  ip: string
  country?: string | null
  countryCode?: string | null
  region?: string | null
  city?: string | null
  asn?: string | null
  org?: string | null
  isp?: string | null
  riskScore?: number | null
  purityScore?: number | null
  riskLevel?: string | null
  networkType?: string | null
  isNative?: boolean | null
  isResidential?: boolean | null
  latitude?: number | null
  longitude?: number | null
}

const MIN_ZOOM = 3
const MAX_ZOOM = 17
const DEFAULT_ZOOM = 11

export function latLonToTileWorld(lat: number, lon: number, zoom: number): {
  wx: number
  wy: number
  n: number
} {
  const la = Math.max(-85.0511, Math.min(85.0511, Number(lat)))
  const lo = Number(lon)
  const n = Math.pow(2, zoom)
  const wx = ((lo + 180) / 360) * n * 256
  const rad = (la * Math.PI) / 180
  const wy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n * 256
  return { wx, wy, n }
}

export function tileWorldToLatLon(wx: number, wy: number, zoom: number): {
  lat: number
  lon: number
} {
  const n = Math.pow(2, zoom)
  const lon = (wx / (n * 256)) * 360 - 180
  const n2 = Math.PI - 2 * Math.PI * (wy / (n * 256))
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n2) - Math.exp(-n2)))
  return {
    lat: Math.max(-85, Math.min(85, lat)),
    lon: ((((lon + 180) % 360) + 360) % 360) - 180
  }
}

export function getIpPureRiskMeta(riskScore?: number | null): {
  risk: number
  purity: number
  label: string
  badgeCls: string
  textColor: string
} | null {
  if (riskScore === null || riskScore === undefined || !Number.isFinite(riskScore)) {
    return null
  }
  const risk = Math.max(0, Math.min(100, Math.round(riskScore)))
  const purity = 100 - risk
  if (risk <= 15) {
    return {
      risk,
      purity,
      label: '极低风险',
      badgeCls: 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30',
      textColor: 'text-[var(--green-ink)]'
    }
  }
  if (risk <= 35) {
    return {
      risk,
      purity,
      label: '低风险',
      badgeCls: 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30',
      textColor: 'text-[var(--green-ink)]'
    }
  }
  if (risk <= 60) {
    return {
      risk,
      purity,
      label: '中性',
      badgeCls: 'bg-[var(--amber-bg)] text-[var(--amber-ink)] border-[var(--amber)]/35',
      textColor: 'text-[var(--amber-ink)]'
    }
  }
  if (risk <= 80) {
    return {
      risk,
      purity,
      label: '高风险',
      badgeCls: 'bg-[var(--red-bg)] text-[var(--red-ink)] border-[var(--red)]/35',
      textColor: 'text-[var(--red-ink)]'
    }
  }
  return {
    risk,
    purity,
    label: '极度风险',
    badgeCls: 'bg-[var(--red-bg)] text-[var(--red-ink)] border-[var(--red)]/35',
    textColor: 'text-[var(--red-ink)]'
  }
}

export function countryCodeToFlagEmoji(code?: string | null): string {
  if (!code || code.length !== 2) return '🌐'
  const upper = code.toUpperCase()
  const c1 = upper.charCodeAt(0)
  const c2 = upper.charCodeAt(1)
  if (c1 < 65 || c1 > 90 || c2 < 65 || c2 > 90) return '🌐'
  return String.fromCodePoint(127397 + c1, 127397 + c2)
}

function maskIp(ip: string): string {
  if (!ip) return '未检测'
  if (ip.includes(':')) {
    const parts = ip.split(':')
    return `${parts.slice(0, 2).join(':')}:*:*:*`
  }
  const parts = ip.split('.')
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.*.*`
  }
  return '*.*.*.*'
}

export interface IpPureSlippyMapProps {
  latitude: number
  longitude: number
  compact?: boolean
  fillHeight?: boolean
  initialZoom?: number
  maskCoords?: boolean
}

export function IpPureSlippyMap({
  latitude,
  longitude,
  compact = false,
  fillHeight = false,
  initialZoom = DEFAULT_ZOOM,
  maskCoords = false
}: IpPureSlippyMapProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const gridPatternId = `ippure-grid-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [size, setSize] = useState<{ w: number; h: number }>({
    w: compact ? 276 : 360,
    h: compact ? 104 : 138
  })
  const [zoom, setZoom] = useState<number>(() => {
    const rounded = Number.isFinite(initialZoom) ? Math.round(initialZoom) : DEFAULT_ZOOM
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, rounded))
  })
  const [center, setCenter] = useState<{ lat: number; lon: number }>({
    lat: latitude,
    lon: longitude
  })
  const [dragging, setDragging] = useState(false)
  const [failedTiles, setFailedTiles] = useState<Record<string, boolean>>({})
  const dragStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    wx: number
    wy: number
    zoom: number
  } | null>(null)

  useEffect(() => {
    setCenter({ lat: latitude, lon: longitude })
    setFailedTiles({})
  }, [latitude, longitude])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (w > 0 && h > 0) {
        setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const onNativeWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return
      e.preventDefault()
      e.stopPropagation()
      const delta = e.deltaY < 0 ? 1 : -1
      setZoom((z) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z + delta)))
    }
    el.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => el.removeEventListener('wheel', onNativeWheel)
  }, [])

  const layout = useMemo(() => {
    const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(zoom)))
    const centerWorld = latLonToTileWorld(center.lat, center.lon, z)
    const ipWorld = latLonToTileWorld(latitude, longitude, z)
    const cx = Math.floor(centerWorld.wx / 256)
    const cy = Math.floor(centerWorld.wy / 256)
    const halfCols = Math.min(4, Math.max(1, Math.ceil(size.w / 2 / 256)))
    const halfRows = Math.min(3, Math.max(1, Math.ceil(size.h / 2 / 256)))
    const tiles: Array<{ key: string; tileKey: string; url: string; left: number; top: number }> = []
    for (let dx = -halfCols; dx <= halfCols; dx += 1) {
      for (let dy = -halfRows; dy <= halfRows; dy += 1) {
        const tx = (((cx + dx) % centerWorld.n) + centerWorld.n) % centerWorld.n
        const ty = cy + dy
        if (
          !Number.isInteger(z) ||
          !Number.isInteger(tx) ||
          !Number.isInteger(ty) ||
          ty < 0 ||
          ty >= centerWorld.n
        ) {
          continue
        }
        const tileKey = `${z}/${tx}/${ty}`
        tiles.push({
          key: `${z}/${cx + dx}/${ty}`,
          tileKey,
          url: `https://tile.openstreetmap.org/${tileKey}.png`,
          left: Math.round((cx + dx) * 256 - centerWorld.wx + size.w / 2),
          top: Math.round(ty * 256 - centerWorld.wy + size.h / 2)
        })
      }
    }
    return {
      tiles,
      pinLeft: Math.round(ipWorld.wx - centerWorld.wx + size.w / 2),
      pinTop: Math.round(ipWorld.wy - centerWorld.wy + size.h / 2)
    }
  }, [center.lat, center.lon, latitude, longitude, size.h, size.w, zoom])

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const ds = dragStateRef.current
      if (!ds || ds.pointerId !== e.pointerId) return
      const dx = e.clientX - ds.startX
      const dy = e.clientY - ds.startY
      setCenter(tileWorldToLatLon(ds.wx - dx, ds.wy - dy, ds.zoom))
    }
    const onUp = (e: PointerEvent) => {
      const ds = dragStateRef.current
      if (!ds || ds.pointerId !== e.pointerId) return
      dragStateRef.current = null
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])

  const allFailed =
    layout.tiles.length > 0 && layout.tiles.every((t) => Boolean(failedTiles[t.tileKey]))

  const handleRecenter = useCallback(() => {
    setCenter({ lat: latitude, lon: longitude })
  }, [latitude, longitude])

  return (
    <div
      ref={wrapRef}
      data-reorder-ignore="true"
      data-testid="ippure-map"
      onPointerDown={(e) => {
        if (e.isPrimary === false || e.button !== 0) return
        if ((e.target as HTMLElement | null)?.closest('button')) return
        e.stopPropagation()
        const world = latLonToTileWorld(center.lat, center.lon, zoom)
        dragStateRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          wx: world.wx,
          wy: world.wy,
          zoom
        }
        setDragging(true)
      }}
      className={`relative w-full overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--surface-2)] select-none ${
        fillHeight
          ? 'min-h-[180px] @[420px]:flex-1 @[420px]:h-full @[420px]:min-h-[228px]'
          : compact
            ? 'h-[104px]'
            : 'h-[138px]'
      } ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
      aria-label={maskCoords ? 'IP 坐标地图（已隐藏）' : `IP 坐标地图 ${latitude.toFixed(2)}, ${longitude.toFixed(2)}`}
    >
      {/* Clean SVG coordinate grid fallback behind tiles (visible offline or while loading) */}
      <svg
        className="absolute inset-0 w-full h-full pointer-events-none opacity-60"
        aria-hidden="true"
      >
        <defs>
          <pattern id={gridPatternId} width="24" height="24" patternUnits="userSpaceOnUse">
            <path
              d="M 24 0 L 0 0 0 24"
              fill="none"
              stroke="var(--line-strong)"
              strokeWidth="0.6"
            />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${gridPatternId})`} />
      </svg>

      {/* OSM Slippy Map Tiles (omitted when maskCoords is true to prevent coordinate exposure) */}
      {!maskCoords && (
        <div className="absolute inset-0 pointer-events-none">
          {layout.tiles.map((t) =>
            failedTiles[t.tileKey] ? null : (
              <img
                key={t.key}
                src={t.url}
                alt=""
                width={256}
                height={256}
                draggable={false}
                onError={() => {
                  setFailedTiles((prev) =>
                    prev[t.tileKey] ? prev : { ...prev, [t.tileKey]: true }
                  )
                }}
                className="absolute max-w-none select-none"
                style={{ left: `${t.left}px`, top: `${t.top}px` }}
              />
            )
          )}
        </div>
      )}

      {/* Location Pin */}
      {!maskCoords && (
        <div
          className="absolute w-3.5 h-3.5 -ml-[7px] -mt-[7px] rounded-full bg-[var(--brand)] border-2 border-white shadow-[0_0_0_4px_rgba(0,111,238,0.28)] pointer-events-none z-10"
          style={{ left: `${layout.pinLeft}px`, top: `${layout.pinTop}px` }}
        />
      )}

      {/* Zoom & Recenter Controls */}
      <div className="absolute left-2 top-2 z-20 flex flex-col gap-1">
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 1))}
          title="放大"
          aria-label="放大地图"
          className="w-6 h-6 rounded-md border border-[var(--line-strong)] bg-[var(--popover-surface)] text-[var(--ink)] hover:bg-[var(--surface-solid)] flex items-center justify-center shadow-xs cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 1))}
          title="缩小"
          aria-label="缩小地图"
          className="w-6 h-6 rounded-md border border-[var(--line-strong)] bg-[var(--popover-surface)] text-[var(--ink)] hover:bg-[var(--surface-solid)] flex items-center justify-center shadow-xs cursor-pointer"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={handleRecenter}
          title="回到 IP 位置"
          aria-label="回到 IP 位置"
          className="w-6 h-6 rounded-md border border-[var(--line-strong)] bg-[var(--popover-surface)] text-[var(--ink)] hover:bg-[var(--surface-solid)] flex items-center justify-center shadow-xs cursor-pointer"
        >
          <LocateFixed className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Coordinate Pill */}
      <span
        data-testid="ippure-map-coords"
        className="absolute right-2 top-2 z-20 px-1.5 py-0.5 rounded-md border border-[var(--line-strong)] bg-[var(--popover-surface)] text-[10px] font-mono text-[var(--ink)] num shadow-xs pointer-events-none"
      >
        {maskCoords ? '**.**, **.**' : `${center.lat.toFixed(2)}, ${center.lon.toFixed(2)}`}
      </span>

      <span className="absolute right-2 bottom-1.5 z-20 px-1 py-0.5 rounded bg-[var(--popover-surface)] text-[10px] text-[var(--muted)] pointer-events-none">
        © OSM
      </span>

      {maskCoords && (
        <div
          className="absolute inset-0 z-10 backdrop-blur-[8px] bg-[var(--surface-solid)]/30 pointer-events-none"
          aria-hidden="true"
        />
      )}

      {!maskCoords && allFailed && (
        <span className="absolute left-2 bottom-2 z-20 px-1.5 py-0.5 rounded bg-[var(--popover-surface)] border border-[var(--line)] text-[10px] text-[var(--muted)] pointer-events-none">
          离线坐标网格 · z{zoom}
        </span>
      )}
    </div>
  )
}

export interface IpPureInspectorProps {
  data: IpPureData | null | undefined
  loading?: boolean
  mask?: boolean
  compact?: boolean
  showTable?: boolean
  showIpGeo?: boolean
  showRiskTags?: boolean
  showPurityBar?: boolean
  showMap?: boolean
  showExternalLink?: boolean
  onCopyIp?: () => void
  copiedIp?: boolean
  onOpenExternal?: () => void
  ipTestId?: string
}

export function IpPureInspector({
  data,
  loading = false,
  mask = false,
  compact = false,
  showTable = true,
  showIpGeo = true,
  showRiskTags = true,
  showPurityBar = true,
  showMap = true,
  showExternalLink = false,
  onCopyIp,
  copiedIp = false,
  onOpenExternal,
  ipTestId = 'ippure-ip-value'
}: IpPureInspectorProps) {
  const riskMeta = getIpPureRiskMeta(data?.riskScore)
  const effectivePurity = resolveIpPurityPercent(data) ?? riskMeta?.purity ?? null

  const hasCoords =
    typeof data?.latitude === 'number' &&
    typeof data?.longitude === 'number' &&
    Number.isFinite(data.latitude) &&
    Number.isFinite(data.longitude) &&
    Math.abs(data.latitude) <= 90 &&
    Math.abs(data.longitude) <= 180

  const locationText = formatIpLocationFull(data)

  const asnText = (() => {
    const org = data?.org ?? data?.isp
    if (data?.asn && org) return `${data.asn} - ${org}`
    if (data?.asn) return data.asn
    if (org) return org
    return '未知'
  })()

  const ipTags = translateIpNetworkTags(data)

  const handleOpen = () => {
    if (onOpenExternal) {
      onOpenExternal()
      return
    }
    openExternalUrl('https://ippure.com')
  }

  if (loading && !data?.ip) {
    return (
      <div
        data-reorder-ignore="true"
        className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/65 p-3 text-xs text-[var(--muted)]"
      >
        正在探测出口 IP 与纯净度信息...
      </div>
    )
  }

  if (!data?.ip) {
    return null
  }

  const useSplitLayout = !compact && showMap && hasCoords && (showTable || showPurityBar)
  const hasTableRows = showTable && (showIpGeo || showRiskTags)

  const purityBlock = showPurityBar && effectivePurity !== null && (() => {
    const derivedRiskMeta = riskMeta ?? getIpPureRiskMeta(100 - effectivePurity)!
    const markerLeftPct = Math.max(0, Math.min(100, 100 - effectivePurity))
    const embedded = !compact
    const showDivider = embedded && hasTableRows
    return (
      <div
        className={
          showDivider
            ? 'space-y-2 pt-3 mt-1 border-t border-[var(--line)]/70'
            : embedded
              ? 'space-y-2'
              : 'space-y-1.5'
        }
        data-testid="ippure-purity-meter"
      >
        <div
          className={`flex items-center justify-between font-medium num ${
            embedded ? 'text-xs' : 'text-[11px]'
          }`}
        >
          <span className="text-[var(--ink)]">IP 纯净度 {effectivePurity}%</span>
          <span className={derivedRiskMeta.textColor}>
            风险 {derivedRiskMeta.risk}% ({derivedRiskMeta.label})
          </span>
        </div>
        <div
          className={`relative rounded-full overflow-visible border border-black/5 ${
            embedded ? 'h-2.5' : 'h-2'
          }`}
          style={{
            background:
              'linear-gradient(90deg, #10b981 0%, #84cc16 35%, #f59e0b 65%, #ef4444 100%)'
          }}
        >
          <div
            className={`absolute top-1/2 -translate-y-1/2 rounded-full bg-[var(--ink)] ring-2 ring-[var(--surface)] shadow-sm transition-[left] duration-300 ${
              embedded ? 'w-[6px] h-4 -ml-[3px]' : 'w-[5px] h-3.5 -ml-[2.5px]'
            }`}
            style={{ left: `${markerLeftPct}%` }}
            aria-hidden="true"
          />
        </div>
      </div>
    )
  })()

  const renderInfoCard = () => {
    const showEmbeddedPurity = !compact && Boolean(purityBlock)
    if (!hasTableRows && !showEmbeddedPurity) return null
    return (
      <div
        data-testid="ippure-info-card"
        className={`rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/60 ${
          compact
            ? 'px-2.5 py-2 space-y-1.5 text-[11px]'
            : useSplitLayout
              ? 'h-full flex-1 flex flex-col justify-between gap-3 px-4 py-3.5 text-[13px]'
              : 'px-3.5 py-3 space-y-2 text-xs'
        }`}
      >
        {hasTableRows && (
          <div
            className={
              compact
                ? 'space-y-1.5'
                : useSplitLayout
                  ? 'flex-1 flex flex-col justify-evenly gap-2'
                  : 'space-y-2'
            }
          >
            {showIpGeo && (
              <>
                <div
                  className={`grid items-center gap-2 ${
                    compact ? 'grid-cols-[4.75rem_1fr]' : 'grid-cols-[5.5rem_1fr]'
                  }`}
                >
                  <span className={`text-[var(--muted)] shrink-0 ${compact ? '' : 'text-xs'}`}>
                    位置
                  </span>
                  <div className="flex items-center gap-1.5 min-w-0 text-[var(--ink)]">
                    <FlagIcon code={data.countryCode} size="sm" />
                    <span className="truncate">{locationText || '未知地区'}</span>
                    {showExternalLink && (
                      <button
                        type="button"
                        onClick={handleOpen}
                        title="访问 IPPure 官网"
                        aria-label="访问 IPPure 官网"
                        className="ml-auto inline-flex items-center gap-0.5 text-[10px] text-[var(--brand-text)] bg-transparent border-0 cursor-pointer hover:underline shrink-0"
                      >
                        <span>官网</span>
                        <ExternalLink className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>

                <div
                  className={`grid items-center gap-2 ${
                    compact ? 'grid-cols-[4.75rem_1fr]' : 'grid-cols-[5.5rem_1fr]'
                  }`}
                >
                  <span className={`text-[var(--muted)] shrink-0 ${compact ? '' : 'text-xs'}`}>
                    IP地址
                  </span>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`font-mono text-[var(--ink)] tabular-nums truncate ${
                        compact ? 'text-[11px] font-semibold' : 'text-[16px] font-bold tracking-tight'
                      }`}
                      data-testid={ipTestId}
                    >
                      {mask ? maskIp(data.ip) : data.ip}
                    </span>
                    {onCopyIp && (
                      <button
                        type="button"
                        onClick={onCopyIp}
                        aria-label="复制出口 IP"
                        className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] border-0 bg-transparent cursor-pointer shrink-0"
                      >
                        {copiedIp ? (
                          <Check className="w-3.5 h-3.5 text-[var(--green-ink)]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                <div
                  className={`grid items-start gap-2 ${
                    compact ? 'grid-cols-[4.75rem_1fr]' : 'grid-cols-[5.5rem_1fr]'
                  }`}
                >
                  <span className={`text-[var(--muted)] shrink-0 ${compact ? '' : 'text-xs'}`}>
                    ASN
                  </span>
                  <span
                    className={`font-mono text-[var(--ink-2)] break-words leading-snug ${
                      compact ? 'text-[11px]' : 'text-xs'
                    }`}
                  >
                    {asnText}
                  </span>
                </div>
              </>
            )}

            {showRiskTags && (
              <>
                {riskMeta && (
                  <div
                    className={`grid items-center gap-2 ${
                      compact ? 'grid-cols-[4.75rem_1fr]' : 'grid-cols-[5.5rem_1fr]'
                    }`}
                  >
                    <span className={`text-[var(--muted)] shrink-0 ${compact ? '' : 'text-xs'}`}>
                      IP风险系数
                    </span>
                    <div>
                      <span
                        data-testid="ippure-risk-badge"
                        className={`inline-flex items-center leading-none px-2 py-0.5 rounded-md border text-[11px] font-medium num ${riskMeta.badgeCls}`}
                      >
                        {riskMeta.risk}% {riskMeta.label}
                      </span>
                    </div>
                  </div>
                )}

                <div
                  className={`grid items-center gap-2 ${
                    compact ? 'grid-cols-[4.75rem_1fr]' : 'grid-cols-[5.5rem_1fr]'
                  }`}
                >
                  <span className={`text-[var(--muted)] shrink-0 ${compact ? '' : 'text-xs'}`}>
                    IP标签
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ipTags.length > 0 ? (
                      ipTags.map((tag) => {
                        const isPositive = tag === '原生 IP' || tag === '住宅 IP'
                        const isMobile = tag === '移动网络' || tag === '商业宽带' || tag === '教育网'
                        return (
                          <span
                            key={tag}
                            className={`inline-flex items-center leading-none px-2 py-0.5 rounded-md border text-[11px] font-medium ${
                              isPositive
                                ? 'bg-[var(--green-bg)] text-[var(--green-ink)] border-[var(--green)]/30'
                                : isMobile
                                  ? 'bg-[var(--brand-soft)] text-[var(--brand-text)] border-[var(--brand-line)]'
                                  : 'bg-[var(--amber-bg)] text-[var(--amber-ink)] border-[var(--amber)]/35'
                            }`}
                          >
                            {tag}
                          </span>
                        )
                      })
                    ) : (
                      <span className="inline-flex items-center leading-none px-2 py-0.5 rounded-md border text-[11px] bg-[var(--surface)] text-[var(--muted)] border-[var(--line)]">
                        待识别类型
                      </span>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        {showEmbeddedPurity && purityBlock}
      </div>
    )
  }

  const infoCard = renderInfoCard()

  if (useSplitLayout) {
    return (
      <div className="@container w-full flex-1 flex flex-col min-h-0" data-reorder-ignore="true">
        <div
          data-testid="ippure-split-layout"
          className="flex-1 h-full grid grid-cols-1 @[420px]:grid-cols-[minmax(216px,1.12fr)_minmax(180px,0.88fr)] gap-3 items-stretch"
        >
          <div className="flex flex-col flex-1 h-full min-w-0">
            {infoCard}
          </div>
          <div className="min-w-0 flex flex-col flex-1 h-full">
            <IpPureSlippyMap
              latitude={data.latitude as number}
              longitude={data.longitude as number}
              compact={false}
              fillHeight
              maskCoords={mask}
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div data-reorder-ignore="true" className={compact ? 'space-y-2' : 'space-y-2.5'}>
      {infoCard}
      {compact && purityBlock}
      {showMap && hasCoords && (
        <IpPureSlippyMap
          latitude={data.latitude as number}
          longitude={data.longitude as number}
          compact={compact}
          maskCoords={mask}
        />
      )}
    </div>
  )
}
