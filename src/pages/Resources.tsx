import {
  Activity,
  ChevronDown,
  ChevronRight,
  Database,
  Globe,
  Layers,
  RefreshCw,
  Save,
  Search,
  Server
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CSelect } from '../components/CSelect'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { api } from '../services/api'
import { useAppStore } from '../store/useAppStore'
import {
  isSafePublicHttpUrl,
  normalizeAdvancedCustomization,
  type GeoAssetInfo,
  type ProxyProviderView,
  type RuleProviderView
} from '../types/sparklex'
import { formatQuotaGigabytes } from '../utils/format'

type ResourceTab = 'proxy' | 'rule' | 'geo'

const GEO_ASSET_LABELS: Record<string, { title: string; desc: string }> = {
  geoip: { title: 'GeoIP 数据库', desc: 'IP 归属地与 GEOIP 规则匹配' },
  geosite: { title: 'GeoSite 数据库', desc: '域名分类集合与 GEOSITE 规则匹配' },
  mmdb: { title: 'Country MMDB', desc: '精简国家 IP 库（MaxMind 格式）' },
  asn: { title: 'ASN 数据库', desc: '自治系统号归属匹配（IP-ASN）' }
}

const METACUBEX_GEOX_PRESET = {
  geoxGeoipUrl: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat',
  geoxGeositeUrl: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat',
  geoxMmdbUrl: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb',
  geoxAsnUrl: 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/GeoLite2-ASN.mmdb'
}

function formatBytesSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function formatUpdatedAt(iso?: string | null): string {
  if (!iso) return '未更新'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1970) return '未更新'
  return d.toLocaleString('zh-CN', { hour12: false })
}

export function ResourcesPage() {
  const { settings, coreStatus, patchAdvanced, notify } = useAppStore()
  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )

  const [tab, setTab] = useState<ResourceTab>('proxy')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [proxyProviders, setProxyProviders] = useState<ProxyProviderView[]>([])
  const [ruleProviders, setRuleProviders] = useState<RuleProviderView[]>([])
  const [geoAssets, setGeoAssets] = useState<GeoAssetInfo[]>([])
  const [expandedProxies, setExpandedProxies] = useState<Record<string, boolean>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [bulkProxyBusy, setBulkProxyBusy] = useState(false)
  const [bulkRuleBusy, setBulkRuleBusy] = useState(false)
  const [geoUpdating, setGeoUpdating] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [geodataModeDraft, setGeodataModeDraft] = useState(Boolean(adv.geodataMode))
  const [geodataLoaderDraft, setGeodataLoaderDraft] = useState<'standard' | 'memconservative'>(
    adv.geodataLoader === 'memconservative' ? 'memconservative' : 'standard'
  )
  const [geoAutoUpdateDraft, setGeoAutoUpdateDraft] = useState(Boolean(adv.geoAutoUpdate))
  const [geoIntervalDraft, setGeoIntervalDraft] = useState(String(adv.geoUpdateIntervalHours ?? 24))
  const [geoxGeoipDraft, setGeoxGeoipDraft] = useState(adv.geoxGeoipUrl ?? '')
  const [geoxGeositeDraft, setGeoxGeositeDraft] = useState(adv.geoxGeositeUrl ?? '')
  const [geoxMmdbDraft, setGeoxMmdbDraft] = useState(adv.geoxMmdbUrl ?? '')
  const [geoxAsnDraft, setGeoxAsnDraft] = useState(adv.geoxAsnUrl ?? '')
  const [savingGeo, setSavingGeo] = useState(false)

  useEffect(() => {
    setGeodataModeDraft(Boolean(adv.geodataMode))
    setGeodataLoaderDraft(adv.geodataLoader === 'memconservative' ? 'memconservative' : 'standard')
    setGeoAutoUpdateDraft(Boolean(adv.geoAutoUpdate))
    setGeoIntervalDraft(String(adv.geoUpdateIntervalHours ?? 24))
    setGeoxGeoipDraft(adv.geoxGeoipUrl ?? '')
    setGeoxGeositeDraft(adv.geoxGeositeUrl ?? '')
    setGeoxMmdbDraft(adv.geoxMmdbUrl ?? '')
    setGeoxAsnDraft(adv.geoxAsnUrl ?? '')
  }, [
    adv.geodataMode,
    adv.geodataLoader,
    adv.geoAutoUpdate,
    adv.geoUpdateIntervalHours,
    adv.geoxGeoipUrl,
    adv.geoxGeositeUrl,
    adv.geoxMmdbUrl,
    adv.geoxAsnUrl
  ])

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(null)
    const coreRunning = Boolean(coreStatus?.running)
    const errors: string[] = []
    try {
      const [pp, rp, ga] = await Promise.all([
        coreRunning
          ? api.getProxyProviders().catch((e) => {
              errors.push(`代理集合：${String(e)}`)
              return [] as ProxyProviderView[]
            })
          : Promise.resolve([] as ProxyProviderView[]),
        coreRunning
          ? api.getRuleProviders().catch((e) => {
              errors.push(`规则集合：${String(e)}`)
              return [] as RuleProviderView[]
            })
          : Promise.resolve([] as RuleProviderView[]),
        api.getGeoAssets().catch((e) => {
          errors.push(`Geo 资源：${String(e)}`)
          return [] as GeoAssetInfo[]
        })
      ])
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      setProxyProviders(pp)
      setRuleProviders(rp)
      setGeoAssets(ga)
      if (errors.length > 0) {
        setLoadError(errors.join('；'))
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [coreStatus?.running])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const filteredProxyProviders = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return proxyProviders
    return proxyProviders.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.vehicleType.toLowerCase().includes(q) ||
        p.proxyNames.some((n) => n.toLowerCase().includes(q))
    )
  }, [proxyProviders, search])

  const filteredRuleProviders = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return ruleProviders
    return ruleProviders.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.behavior.toLowerCase().includes(q) ||
        p.vehicleType.toLowerCase().includes(q)
    )
  }, [ruleProviders, search])

  const totalNodes = useMemo(
    () => proxyProviders.reduce((sum, p) => sum + (p.proxyCount || 0), 0),
    [proxyProviders]
  )
  const totalRules = useMemo(
    () => ruleProviders.reduce((sum, p) => sum + (p.ruleCount || 0), 0),
    [ruleProviders]
  )
  const readyGeoCount = useMemo(
    () => geoAssets.filter((g) => g.exists).length,
    [geoAssets]
  )

  const handleUpdateProxyProvider = async (name: string) => {
    setBusyKey(`pp-upd:${name}`)
    try {
      await api.updateProxyProvider(name)
      const pp = await api.getProxyProviders()
      if (!mountedRef.current) return
      setProxyProviders(pp)
      notify('ok', `已更新代理集合「${name}」`)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusyKey((cur) => (cur === `pp-upd:${name}` ? null : cur))
    }
  }

  const handleHealthcheckProxyProvider = async (name: string) => {
    setBusyKey(`pp-hc:${name}`)
    try {
      await api.healthcheckProxyProvider(name)
      const pp = await api.getProxyProviders()
      if (!mountedRef.current) return
      setProxyProviders(pp)
      notify('ok', `已完成代理集合「${name}」测速健康检查`)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusyKey((cur) => (cur === `pp-hc:${name}` ? null : cur))
    }
  }

  const handleUpdateAllProxyProviders = async () => {
    if (proxyProviders.length === 0) return
    setBulkProxyBusy(true)
    let okCount = 0
    let failCount = 0
    try {
      for (const p of proxyProviders) {
        if (!mountedRef.current) return
        try {
          await api.updateProxyProvider(p.name)
          okCount += 1
        } catch {
          failCount += 1
        }
      }
      if (!mountedRef.current) return
      const pp = await api.getProxyProviders()
      if (!mountedRef.current) return
      setProxyProviders(pp)
      if (failCount === 0) {
        notify('ok', `已全部更新 ${okCount} 个代理集合`)
      } else if (okCount === 0) {
        notify('err', `代理集合更新全部失败（共 ${failCount} 个）`)
      } else {
        notify('info', `代理集合更新完成：成功 ${okCount}，失败 ${failCount}`)
      }
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      if (mountedRef.current) setBulkProxyBusy(false)
    }
  }

  const handleUpdateRuleProvider = async (name: string) => {
    setBusyKey(`rp-upd:${name}`)
    try {
      await api.updateRuleProvider(name)
      const rp = await api.getRuleProviders()
      if (!mountedRef.current) return
      setRuleProviders(rp)
      notify('ok', `已更新规则集合「${name}」`)
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusyKey((cur) => (cur === `rp-upd:${name}` ? null : cur))
    }
  }

  const handleUpdateAllRuleProviders = async () => {
    if (ruleProviders.length === 0) return
    setBulkRuleBusy(true)
    let okCount = 0
    let failCount = 0
    try {
      for (const p of ruleProviders) {
        if (!mountedRef.current) return
        try {
          await api.updateRuleProvider(p.name)
          okCount += 1
        } catch {
          failCount += 1
        }
      }
      if (!mountedRef.current) return
      const rp = await api.getRuleProviders()
      if (!mountedRef.current) return
      setRuleProviders(rp)
      if (failCount === 0) {
        notify('ok', `已全部更新 ${okCount} 个规则集合`)
      } else if (okCount === 0) {
        notify('err', `规则集合更新全部失败（共 ${failCount} 个）`)
      } else {
        notify('info', `规则集合更新完成：成功 ${okCount}，失败 ${failCount}`)
      }
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      if (mountedRef.current) setBulkRuleBusy(false)
    }
  }

  const handleUpdateGeoDatabases = async () => {
    setGeoUpdating(true)
    try {
      await api.updateGeoDatabases()
      const ga = await api.getGeoAssets()
      if (!mountedRef.current) return
      setGeoAssets(ga)
      notify('ok', 'Geo 数据库已触发更新')
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    } finally {
      if (mountedRef.current) setGeoUpdating(false)
    }
  }

  const handleSaveGeoSettings = async () => {
    const rawInterval = geoIntervalDraft.trim()
    if (!/^\d+$/.test(rawInterval)) {
      notify('err', 'Geo 自动更新间隔需为 1 - 720 之间的整数小时')
      return
    }
    const trimmedInterval = Number(rawInterval)
    if (trimmedInterval < 1 || trimmedInterval > 720) {
      notify('err', 'Geo 自动更新间隔需在 1 - 720 小时之间')
      return
    }
    const urlChecks: Array<[string, string]> = [
      ['GeoIP URL', geoxGeoipDraft.trim()],
      ['GeoSite URL', geoxGeositeDraft.trim()],
      ['MMDB URL', geoxMmdbDraft.trim()],
      ['ASN URL', geoxAsnDraft.trim()]
    ]
    for (const [label, raw] of urlChecks) {
      if (raw && !isSafePublicHttpUrl(raw)) {
        notify('err', `${label} 必须是有效的公网 http(s) 地址`)
        return
      }
    }
    setSavingGeo(true)
    try {
      await patchAdvanced({
        geodataMode: geodataModeDraft,
        geodataLoader: geodataLoaderDraft,
        geoAutoUpdate: geoAutoUpdateDraft,
        geoUpdateIntervalHours: Math.round(trimmedInterval),
        geoxGeoipUrl: geoxGeoipDraft.trim(),
        geoxGeositeUrl: geoxGeositeDraft.trim(),
        geoxMmdbUrl: geoxMmdbDraft.trim(),
        geoxAsnUrl: geoxAsnDraft.trim()
      })
      notify('ok', '已保存 Geo 配置并同步运行时 YAML')
    } catch (e) {
      notify('err', String(e))
    } finally {
      setSavingGeo(false)
    }
  }

  return (
    <div className="space-y-4">
      {/* KPI Summary Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="sx-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--muted)]">代理集合 (Proxy Providers)</div>
            <div className="text-xl font-bold text-[var(--ink)] num mt-0.5">
              {proxyProviders.length}
              <span className="text-xs font-normal text-[var(--muted)] ml-1.5">
                / {totalNodes} 节点
              </span>
            </div>
          </div>
          <span className="w-9 h-9 rounded-xl bg-[var(--brand-soft)] text-[var(--brand-text)] flex items-center justify-center shrink-0">
            <Server className="w-4 h-4" />
          </span>
        </div>

        <div className="sx-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--muted)]">规则集合 (Rule Providers)</div>
            <div className="text-xl font-bold text-[var(--ink)] num mt-0.5">
              {ruleProviders.length}
              <span className="text-xs font-normal text-[var(--muted)] ml-1.5">
                / {totalRules} 条
              </span>
            </div>
          </div>
          <span className="w-9 h-9 rounded-xl bg-[var(--secondary-soft)] text-[var(--secondary-text)] flex items-center justify-center shrink-0">
            <Layers className="w-4 h-4" />
          </span>
        </div>

        <div className="sx-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--muted)]">本地 Geo 数据库</div>
            <div className="text-xl font-bold text-[var(--ink)] num mt-0.5">
              {readyGeoCount}
              <span className="text-xs font-normal text-[var(--muted)] ml-1.5">
                / {Math.max(4, geoAssets.length)} 已就绪
              </span>
            </div>
          </div>
          <span className="w-9 h-9 rounded-xl bg-[var(--green-bg)] text-[var(--green-ink)] flex items-center justify-center shrink-0">
            <Database className="w-4 h-4" />
          </span>
        </div>
      </div>

      {/* Toolbar */}
      <div className="sx-card p-3.5 flex flex-wrap items-center justify-between gap-3">
        <SegmentedTabs<ResourceTab>
          role="group"
          size="sm"
          ariaLabel="外部资源分类"
          testId="resources-tabs"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'proxy', label: `代理集合 (${proxyProviders.length})`, icon: Server },
            { value: 'rule', label: `规则集合 (${ruleProviders.length})`, icon: Layers },
            { value: 'geo', label: `Geo 数据库 (${readyGeoCount}/${Math.max(4, geoAssets.length)})`, icon: Database }
          ]}
        />

        <div className="flex flex-wrap items-center gap-2">
          {tab !== 'geo' && (
            <div className="relative w-52 max-w-full">
              <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                data-page-search="true"
                aria-label={tab === 'proxy' ? '搜索代理集合或节点' : '搜索规则集合'}
                className="sx-input pl-8 text-xs"
                placeholder={tab === 'proxy' ? '搜索代理集合或节点...' : '搜索规则集合...'}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          )}

          <button
            type="button"
            disabled={loading}
            className="sx-btn text-xs"
            onClick={() => void loadAll()}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新全部</span>
          </button>

          {tab === 'proxy' && (
            <button
              type="button"
              disabled={bulkProxyBusy || proxyProviders.length === 0}
              className="sx-btn sx-btn-primary text-xs"
              onClick={() => void handleUpdateAllProxyProviders()}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${bulkProxyBusy ? 'animate-spin' : ''}`} />
              <span>全部更新</span>
            </button>
          )}

          {tab === 'rule' && (
            <button
              type="button"
              disabled={bulkRuleBusy || ruleProviders.length === 0}
              className="sx-btn sx-btn-primary text-xs"
              onClick={() => void handleUpdateAllRuleProviders()}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${bulkRuleBusy ? 'animate-spin' : ''}`} />
              <span>全部更新</span>
            </button>
          )}

          {tab === 'geo' && (
            <button
              type="button"
              disabled={geoUpdating}
              className="sx-btn sx-btn-primary text-xs"
              data-testid="resources-update-geo-btn"
              onClick={() => void handleUpdateGeoDatabases()}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${geoUpdating ? 'animate-spin' : ''}`} />
              <span>{geoUpdating ? '更新中...' : '立即更新全部 Geo'}</span>
            </button>
          )}
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="sx-card p-3 border-[var(--red)] bg-[var(--red-bg)]/40 text-xs text-[var(--red-ink)]"
          data-testid="resources-load-error"
        >
          读取外部资源失败：{loadError}
        </div>
      )}

      {/* Tab 1: Proxy Providers */}
      {tab === 'proxy' && (
        <div className="space-y-3" data-testid="resources-proxy-panel">
          {filteredProxyProviders.length === 0 ? (
            <div className="sx-card p-10 text-center text-xs text-[var(--muted)]">
              {coreStatus?.running
                ? '当前订阅未包含外部 proxy-providers，或无匹配筛选条件'
                : 'Mihomo 内核尚未启动，启动后可实时查看与更新 proxy-providers'}
            </div>
          ) : (
            filteredProxyProviders.map((pv) => {
              const expanded = Boolean(expandedProxies[pv.name])
              const usedBytes = (pv.uploadBytes ?? 0) + (pv.downloadBytes ?? 0)
              const totalBytes = pv.totalBytes ?? 0
              const pct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : null
              return (
                <div key={pv.name} className="sx-card p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--ink)]">{pv.name}</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-[var(--brand-soft)] text-[var(--brand-text)]">
                          {pv.vehicleType}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] bg-[var(--surface-2)] text-[var(--ink-2)] num">
                          {pv.proxyCount} 个节点
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--muted)] num">
                        更新时间：{formatUpdatedAt(pv.updatedAt)}
                        {pv.expireTs
                          ? ` · 到期：${new Date(pv.expireTs * 1000).toLocaleDateString('zh-CN')}`
                          : ''}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={bulkProxyBusy || busyKey === `pp-hc:${pv.name}`}
                        className="sx-btn text-xs"
                        onClick={() => void handleHealthcheckProxyProvider(pv.name)}
                      >
                        <Activity className="w-3.5 h-3.5" />
                        <span>测速健康检查</span>
                      </button>
                      <button
                        type="button"
                        disabled={bulkProxyBusy || busyKey === `pp-upd:${pv.name}`}
                        className="sx-btn sx-btn-primary text-xs"
                        onClick={() => void handleUpdateProxyProvider(pv.name)}
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${busyKey === `pp-upd:${pv.name}` ? 'animate-spin' : ''}`}
                        />
                        <span>立即更新</span>
                      </button>
                    </div>
                  </div>

                  {pct !== null && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-[var(--muted)] num">
                        <span>
                          已用 {formatQuotaGigabytes(usedBytes)} / {formatQuotaGigabytes(totalBytes)}
                        </span>
                        <span>{pct}%</span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-[var(--surface-2)] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[var(--brand)] transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {pv.proxyNames.length > 0 && (
                    <div className="pt-1 border-t border-[var(--line)]">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        className="inline-flex items-center gap-1 text-[11px] text-[var(--brand-text)] bg-transparent border-0 cursor-pointer"
                        onClick={() =>
                          setExpandedProxies((prev) => ({ ...prev, [pv.name]: !prev[pv.name] }))
                        }
                      >
                        {expanded ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        <span>{expanded ? '收起节点预览' : `展开节点预览（${pv.proxyNames.length}）`}</span>
                      </button>
                      {expanded && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {pv.proxyNames.map((n, idx) => (
                            <span
                              key={`${n}-${idx}`}
                              className="px-2 py-0.5 rounded-md bg-[var(--surface-2)] border border-[var(--line)] text-[11px] text-[var(--ink-2)]"
                            >
                              {n}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}

      {/* Tab 2: Rule Providers */}
      {tab === 'rule' && (
        <div className="sx-card p-4 space-y-2.5" data-testid="resources-rule-panel">
          {filteredRuleProviders.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--muted)]">
              {coreStatus?.running
                ? '当前订阅未包含 rule-providers，或无匹配筛选条件'
                : 'Mihomo 内核尚未启动，启动后可实时查看与更新 rule-providers'}
            </div>
          ) : (
            filteredRuleProviders.map((rv) => (
              <div
                key={rv.name}
                className="sx-card-subtle px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--ink)]">{rv.name}</span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-[var(--secondary-soft)] text-[var(--secondary-text)]">
                      {rv.behavior}
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-[var(--surface)] border border-[var(--line)] text-[var(--ink-2)]">
                      {rv.vehicleType}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--muted)] num">
                    {rv.ruleCount} 条规则 · 更新时间：{formatUpdatedAt(rv.updatedAt)}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={bulkRuleBusy || busyKey === `rp-upd:${rv.name}`}
                  className="sx-btn text-xs shrink-0"
                  onClick={() => void handleUpdateRuleProvider(rv.name)}
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${busyKey === `rp-upd:${rv.name}` ? 'animate-spin' : ''}`}
                  />
                  <span>立即更新</span>
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {/* Tab 3: Geo Databases & GeoX-URL */}
      {tab === 'geo' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start" data-testid="resources-geo-panel">
          <div className="space-y-3">
            {geoAssets.map((asset) => {
              const meta = GEO_ASSET_LABELS[asset.key] ?? {
                title: asset.fileName,
                desc: 'Geo 规则数据库文件'
              }
              return (
                <div key={asset.key} className="sx-card p-4 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--ink)]">{meta.title}</div>
                      <div className="text-[11px] text-[var(--muted)]">{meta.desc}</div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                        asset.exists
                          ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                          : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                      }`}
                    >
                      {asset.exists ? '已就绪' : '缺失'}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--ink-2)] font-mono flex flex-wrap items-center gap-x-3 gap-y-0.5 pt-1 border-t border-[var(--line)]">
                    <span>{asset.fileName}</span>
                    {asset.exists && <span className="num">{formatBytesSize(asset.sizeBytes)}</span>}
                    {asset.exists && <span>更新于 {formatUpdatedAt(asset.modifiedAt)}</span>}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="sx-card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                <Globe className="w-4 h-4 text-[var(--brand-text)]" />
                <span>GeoData 与 GeoX-URL 配置</span>
              </h2>
              <button
                type="button"
                className="sx-btn text-xs min-h-[28px] px-2.5 py-1"
                onClick={() => {
                  setGeoxGeoipDraft(METACUBEX_GEOX_PRESET.geoxGeoipUrl)
                  setGeoxGeositeDraft(METACUBEX_GEOX_PRESET.geoxGeositeUrl)
                  setGeoxMmdbDraft(METACUBEX_GEOX_PRESET.geoxMmdbUrl)
                  setGeoxAsnDraft(METACUBEX_GEOX_PRESET.geoxAsnUrl)
                  notify('info', '已填入 MetaCubeX 官方加速镜像预设，点击保存后生效')
                }}
              >
                填入官方预设
              </button>
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-medium text-[var(--ink)]">启用 GeoData 模式 (geodata-mode)</div>
                  <div className="text-[11px] text-[var(--muted)]">使用 geoip.dat 替代 country.mmdb 进行高精度匹配</div>
                </div>
                <ToggleSwitch
                  checked={geodataModeDraft}
                  ariaLabel="启用 GeoData 模式"
                  onChange={setGeodataModeDraft}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[var(--muted)] mb-1">加载器 (geodata-loader)</label>
                  <CSelect
                    ariaLabel="GeoData 加载器"
                    value={geodataLoaderDraft}
                    options={[
                      { value: 'standard', label: 'standard（标准）' },
                      { value: 'memconservative', label: 'memconservative（省内存）' }
                    ]}
                    onChange={(v) =>
                      setGeodataLoaderDraft(v === 'memconservative' ? 'memconservative' : 'standard')
                    }
                  />
                </div>
                <div>
                  <label htmlFor="geo-update-interval" className="block text-xs text-[var(--muted)] mb-1">
                    自动更新间隔（小时）
                  </label>
                  <input
                    id="geo-update-interval"
                    type="text"
                    inputMode="numeric"
                    className="sx-input text-xs font-mono"
                    value={geoIntervalDraft}
                    onChange={(e) => setGeoIntervalDraft(e.target.value)}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--ink-2)]">开启内核自动更新 Geo 数据库 (geo-auto-update)</span>
                <ToggleSwitch
                  checked={geoAutoUpdateDraft}
                  ariaLabel="开启 Geo 自动更新"
                  onChange={setGeoAutoUpdateDraft}
                />
              </div>
            </div>

            <div className="space-y-2.5 pt-2 border-t border-[var(--line)]">
              <div className="text-xs font-medium text-[var(--ink-2)]">
                自定义 GeoX 下载源（留空保留订阅默认配置）
              </div>
              {(
                [
                  ['geox-geoip', 'GeoIP URL', geoxGeoipDraft, setGeoxGeoipDraft],
                  ['geox-geosite', 'GeoSite URL', geoxGeositeDraft, setGeoxGeositeDraft],
                  ['geox-mmdb', 'Country MMDB URL', geoxMmdbDraft, setGeoxMmdbDraft],
                  ['geox-asn', 'ASN MMDB URL', geoxAsnDraft, setGeoxAsnDraft]
                ] as const
              ).map(([id, label, val, setter]) => (
                <div key={id}>
                  <label htmlFor={id} className="block text-[11px] text-[var(--muted)] mb-1">
                    {label}
                  </label>
                  <input
                    id={id}
                    type="text"
                    className="sx-input text-xs font-mono"
                    placeholder="https://..."
                    value={val}
                    onChange={(e) => setter(e.target.value)}
                  />
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={savingGeo}
                data-testid="resources-save-geo-btn"
                className="sx-btn sx-btn-primary text-xs"
                onClick={() => void handleSaveGeoSettings()}
              >
                <Save className="w-3.5 h-3.5" />
                <span>{savingGeo ? '保存中...' : '保存并同步 YAML'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
