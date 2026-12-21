import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Eye,
  EyeOff,
  GripVertical,
  RotateCcw,
  Sparkles,
  X
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import {
  DEFAULT_PROXY_NODE_CARD_LAYOUT,
  PROXY_NODE_ABOVE_PURITY_IDS,
  normalizeProxyNodeCardLayout,
  type ExitIpInfo,
  type ProxyGroupView,
  type ProxyNodeAbovePurityId,
  type ProxyNodeCardLayout,
  type ProxyNodeDetail
} from '../types/sparklex'
import { SegmentedTabs } from './SegmentedTabs'
import { ToggleSwitch } from './ToggleSwitch'

const VALID_PART_ID_SET = new Set<string>(PROXY_NODE_ABOVE_PURITY_IDS)

function isValidPartId(value: string): value is ProxyNodeAbovePurityId {
  return VALID_PART_ID_SET.has(value)
}

type ColumnKey = 'left' | 'right' | 'hidden'

const COLUMN_META: ReadonlyArray<{ key: ColumnKey; title: string; hint: string }> = [
  { key: 'left', title: '左列显示', hint: '主信息左对齐' },
  { key: 'right', title: '右列显示', hint: '数值/标签右对齐' },
  { key: 'hidden', title: '已隐藏组件', hint: '拖回左右列即可恢复' }
]

const SAMPLE_PREVIEW_GROUP: ProxyGroupView = {
  name: '美国 · 预览组',
  groupType: 'Selector',
  now: '🇺🇸 美国04-0.1倍 | 电信联通移动推荐 · 链式',
  all: ['🇺🇸 美国04-0.1倍 | 电信联通移动推荐 · 链式'],
  icon: null,
  hidden: false
}

const SAMPLE_PREVIEW_DETAIL: ProxyNodeDetail = {
  name: '🇺🇸 美国04-0.1倍 | 电信联通移动推荐 · 链式',
  proxyType: 'hysteria2',
  now: null,
  all: [],
  delay: 262,
  dialerProxy: '第一层链式代理',
  udp: true
}

const SAMPLE_PREVIEW_IP: ExitIpInfo = {
  ip: '2605:8340:0:4d::2',
  country: 'United States',
  countryCode: 'US',
  region: 'Arizona',
  city: 'Phoenix',
  asn: 'AS14315',
  org: '畑沢, 拓真',
  isp: '畑沢, 拓真',
  riskScore: 0,
  purityScore: 100,
  riskLevel: 'low',
  networkType: 'datacenter',
  isNative: true,
  isResidential: false,
  latitude: 33.4484,
  longitude: -112.074,
  viaProxy: true,
  error: null
}

export interface NodeCardLayoutStudioProps {
  layout: ProxyNodeCardLayout
  partLabels: Record<ProxyNodeAbovePurityId | 'purity', string>
  autoProbeOnHover: boolean
  density: 'compact' | 'standard' | 'comfortable'
  renderPreviewCard: (sample: {
    group: ProxyGroupView
    nodeName: string
    detail: ProxyNodeDetail
    resolvedDialerNow: string | null
    ipInfo: ExitIpInfo
    cardLayout: ProxyNodeCardLayout
    density: 'compact' | 'standard' | 'comfortable'
  }) => ReactNode
  onChangeLayout: (next: ProxyNodeCardLayout) => void
  onChangeAutoProbe: (next: boolean) => void
  onChangeDensity: (next: 'compact' | 'standard' | 'comfortable') => void
  onClose?: () => void
  previewOverride?: {
    group: ProxyGroupView
    nodeName: string
    detail: ProxyNodeDetail
    resolvedDialerNow: string | null
    ipInfo?: ExitIpInfo
  } | null
}

function movePart(
  layout: ProxyNodeCardLayout,
  partId: ProxyNodeAbovePurityId,
  targetCol: ColumnKey,
  targetIndex?: number
): ProxyNodeCardLayout {
  const next: Record<ColumnKey, ProxyNodeAbovePurityId[]> = {
    left: layout.left.filter((id) => id !== partId),
    right: layout.right.filter((id) => id !== partId),
    hidden: layout.hidden.filter((id) => id !== partId)
  }
  const dest = next[targetCol]
  const insertAt =
    targetIndex === undefined ? dest.length : Math.max(0, Math.min(dest.length, targetIndex))
  dest.splice(insertAt, 0, partId)
  return normalizeProxyNodeCardLayout({
    left: next.left,
    right: next.right,
    hidden: next.hidden,
    showPurity: layout.showPurity
  })
}

function shiftPart(
  layout: ProxyNodeCardLayout,
  col: ColumnKey,
  partId: ProxyNodeAbovePurityId,
  delta: -1 | 1
): ProxyNodeCardLayout {
  const list = [...layout[col]]
  const idx = list.indexOf(partId)
  const target = idx + delta
  if (idx < 0 || target < 0 || target >= list.length) return layout
  ;[list[idx], list[target]] = [list[target], list[idx]]
  return normalizeProxyNodeCardLayout({
    ...layout,
    [col]: list
  })
}

export function NodeCardLayoutStudio({
  layout,
  partLabels,
  autoProbeOnHover,
  density,
  renderPreviewCard,
  onChangeLayout,
  onChangeAutoProbe,
  onChangeDensity,
  onClose,
  previewOverride
}: NodeCardLayoutStudioProps) {
  const [dragPart, setDragPart] = useState<ProxyNodeAbovePurityId | null>(null)
  const [overZone, setOverZone] = useState<string | null>(null)

  const resolveDraggedPart = (rawData: string | undefined): ProxyNodeAbovePurityId | null => {
    if (rawData && isValidPartId(rawData)) return rawData
    if (!rawData && dragPart) return dragPart
    return null
  }

  const handleReset = () => {
    onChangeLayout({
      left: [...DEFAULT_PROXY_NODE_CARD_LAYOUT.left],
      right: [...DEFAULT_PROXY_NODE_CARD_LAYOUT.right],
      hidden: [],
      showPurity: true
    })
  }

  const previewSample = previewOverride?.ipInfo?.ip
    ? {
        group: previewOverride.group,
        nodeName: previewOverride.nodeName,
        detail: previewOverride.detail,
        resolvedDialerNow: previewOverride.resolvedDialerNow,
        ipInfo: previewOverride.ipInfo,
        cardLayout: layout,
        density
      }
    : {
        group: SAMPLE_PREVIEW_GROUP,
        nodeName: SAMPLE_PREVIEW_DETAIL.name,
        detail: SAMPLE_PREVIEW_DETAIL,
        resolvedDialerNow: '🇸🇬 |SG-HY2 · 新加坡',
        ipInfo: SAMPLE_PREVIEW_IP,
        cardLayout: layout,
        density
      }

  return (
    <section
      data-testid="node-card-layout-studio"
      aria-label="节点卡片可视化布局工作台"
      className="sx-card p-4 border-[var(--brand-line)] bg-[var(--popover-surface)] space-y-4 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[var(--brand)] shrink-0" />
            <h2 className="text-sm font-semibold text-[var(--ink)]">
              节点卡片实时排版（8 分区拖拽 + 纯净度条）
            </h2>
          </div>
          <p className="text-[11px] text-[var(--muted)]">
            拖拽任意组件跨「左列 / 右列 / 已隐藏」或调整上下顺序，右侧预览卡与页面全部节点卡片同步实时渲染。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="node-layout-reset-btn"
            onClick={handleReset}
            className="sx-btn text-xs"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>恢复默认布局</span>
          </button>
          {onClose && (
            <button
              type="button"
              aria-label="关闭排版工作台"
              onClick={onClose}
              className="sx-btn text-xs px-2"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 2xl:grid-cols-[minmax(0,1.45fr)_minmax(290px,0.9fr)] gap-4 items-start">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {COLUMN_META.map(({ key, title, hint }) => {
            const items = layout[key]
            const zoneActive = overZone === key
            return (
              <div
                key={key}
                data-testid={`layout-col-${key}`}
                onDragOver={(e) => {
                  e.preventDefault()
                  if (overZone !== key) setOverZone(key)
                }}
                onDragLeave={(e) => {
                  if (
                    (overZone === key || overZone?.startsWith(`${key}:`)) &&
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    setOverZone(null)
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  const resolved = resolveDraggedPart(e.dataTransfer?.getData('text/plain'))
                  if (!resolved) {
                    setDragPart(null)
                    setOverZone(null)
                    return
                  }
                  onChangeLayout(movePart(layout, resolved, key))
                  setDragPart(null)
                  setOverZone(null)
                }}
                className={`rounded-xl border p-2.5 min-h-[172px] flex flex-col gap-1.5 transition-colors ${
                  zoneActive
                    ? 'border-[var(--brand)] bg-[var(--brand-soft)]/50'
                    : 'border-dashed border-[var(--line-strong)] bg-[var(--surface-2)]/55'
                }`}
              >
                <div className="flex items-center justify-between gap-1 px-0.5 pb-1 border-b border-[var(--line)]/60">
                  <span className="text-xs font-semibold text-[var(--ink)]">{title}</span>
                  <span className="text-[10px] text-[var(--muted)]">{hint}</span>
                </div>

                {items.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center text-[11px] text-[var(--muted)] py-4">
                    拖放组件至此
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {items.map((partId, idx) => {
                      const label = partLabels[partId] ?? partId
                      const isDragging = dragPart === partId
                      const chipZone = `${key}:${partId}`
                      return (
                        <div
                          key={partId}
                          draggable
                          data-testid={`layout-chip-${partId}`}
                          data-layout-column={key}
                          onDragStart={(e) => {
                            if ((e.target as HTMLElement | null)?.closest('button')) {
                              e.preventDefault()
                              return
                            }
                            setDragPart(partId)
                            e.dataTransfer?.setData('text/plain', partId)
                            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
                          }}
                          onDragEnd={() => {
                            setDragPart(null)
                            setOverZone(null)
                          }}
                          onDragOver={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            if (overZone !== chipZone) setOverZone(chipZone)
                          }}
                          onDragLeave={(e) => {
                            if (
                              overZone === chipZone &&
                              !e.currentTarget.contains(e.relatedTarget as Node | null)
                            ) {
                              setOverZone(key)
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            const resolved = resolveDraggedPart(
                              e.dataTransfer?.getData('text/plain')
                            )
                            if (!resolved) {
                              setDragPart(null)
                              setOverZone(null)
                              return
                            }
                            onChangeLayout(movePart(layout, resolved, key, idx))
                            setDragPart(null)
                            setOverZone(null)
                          }}
                          className={`rounded-lg border px-2 py-1.5 bg-[var(--surface-solid)] flex items-center justify-between gap-1.5 text-xs select-none cursor-grab active:cursor-grabbing transition-all ${
                            isDragging
                              ? 'opacity-45 border-[var(--brand)] border-dashed'
                              : overZone === chipZone
                                ? 'border-[var(--brand)] ring-1 ring-[var(--brand)]/40'
                                : 'border-[var(--line)] hover:border-[var(--line-strong)]'
                          }`}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <GripVertical className="w-3.5 h-3.5 text-[var(--muted)] shrink-0" />
                            <span className="truncate font-medium text-[var(--ink)]">{label}</span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {key !== 'hidden' && (
                              <>
                                <button
                                  type="button"
                                  disabled={idx === 0}
                                  aria-label={`上移 ${label}`}
                                  onClick={() => onChangeLayout(shiftPart(layout, key, partId, -1))}
                                  className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-30 border-0 bg-transparent cursor-pointer"
                                >
                                  <ArrowUp className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={idx === items.length - 1}
                                  aria-label={`下移 ${label}`}
                                  onClick={() => onChangeLayout(shiftPart(layout, key, partId, 1))}
                                  className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-30 border-0 bg-transparent cursor-pointer"
                                >
                                  <ArrowDown className="w-3 h-3" />
                                </button>
                              </>
                            )}
                            {key === 'left' && (
                              <button
                                type="button"
                                aria-label={`移至右列 ${label}`}
                                title="移至右列"
                                onClick={() => onChangeLayout(movePart(layout, partId, 'right'))}
                                className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--brand)] border-0 bg-transparent cursor-pointer"
                              >
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            )}
                            {key === 'right' && (
                              <button
                                type="button"
                                aria-label={`移至左列 ${label}`}
                                title="移至左列"
                                onClick={() => onChangeLayout(movePart(layout, partId, 'left'))}
                                className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--brand)] border-0 bg-transparent cursor-pointer"
                              >
                                <ArrowLeft className="w-3 h-3" />
                              </button>
                            )}
                            {key === 'hidden' ? (
                              <button
                                type="button"
                                aria-label={`显示 ${label}`}
                                title="恢复到左列"
                                onClick={() => onChangeLayout(movePart(layout, partId, 'left'))}
                                className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--green-ink)] border-0 bg-transparent cursor-pointer"
                              >
                                <Eye className="w-3 h-3" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                aria-label={`隐藏 ${label}`}
                                title="隐藏组件"
                                onClick={() => onChangeLayout(movePart(layout, partId, 'hidden'))}
                                className="p-0.5 rounded hover:bg-[var(--soft)] text-[var(--muted)] hover:text-[var(--red-ink)] border-0 bg-transparent cursor-pointer"
                              >
                                <EyeOff className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        <div className="space-y-3 rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3">
          <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
            <span className="font-semibold text-[var(--ink)]">实时预览渲染</span>
            <span>{previewOverride?.ipInfo?.ip ? '当前节点数据' : '示例链路数据'}</span>
          </div>
          <div data-testid="node-layout-live-preview">{renderPreviewCard(previewSample)}</div>

          <div className="pt-2 border-t border-[var(--line)]/60 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ink-2)]">底部 IP 纯净度条</span>
              <ToggleSwitch
                checked={layout.showPurity}
                ariaLabel="显示 IP 纯净度条"
                onChange={(checked) =>
                  onChangeLayout(
                    normalizeProxyNodeCardLayout({
                      left: layout.left,
                      right: layout.right,
                      hidden: layout.hidden,
                      showPurity: checked
                    })
                  )
                }
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ink-2)]">悬停自动探测（选中始终探测）</span>
              <ToggleSwitch
                checked={autoProbeOnHover}
                ariaLabel="排版台悬停自动探测"
                onChange={onChangeAutoProbe}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ink-2)]">卡片密度</span>
              <SegmentedTabs<'compact' | 'standard' | 'comfortable'>
                size="xs"
                role="group"
                ariaLabel="预览卡片密度"
                value={density}
                onChange={onChangeDensity}
                options={[
                  { value: 'compact', label: '紧凑' },
                  { value: 'standard', label: '标准' },
                  { value: 'comfortable', label: '宽松' }
                ]}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
