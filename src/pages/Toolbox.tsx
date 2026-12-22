import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Check,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  Gauge,
  Globe,
  HardDrive,
  Network,
  Radar,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
  Zap
} from 'lucide-react'
import { DnsQueryWorkbenchCard } from '../components/DnsQueryWorkbenchCard'
import { IpPureInspector } from '../components/IpPureInspector'
import { ModuleCustomizerPopover } from '../components/ModuleCustomizerPopover'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ServiceBrandIcon } from '../components/ServiceBrandIcon'
import { ServiceProbeCustomizerModal } from '../components/ServiceProbeCustomizerModal'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { api } from '../services/api'
import {
  buildExitMatrixSignature,
  getExitMatrixSnapshot,
  resetToolboxMatrixCacheForTests,
  subscribeExitMatrix,
  warmToolboxExitMatrix,
  type ExitMatrixSnapshot
} from '../services/exitMatrixCache'
import {
  getBaselineAuditSnapshot,
  subscribeBaselineAudit,
  warmBaselineAudit,
  warmUwpLoopbackApps,
  type BaselineAuditSnapshot
} from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import { copyTextWithFallback } from '../utils/clipboard'
import {
  BUILTIN_SERVICE_PROBES,
  DEFAULT_ADVANCED_CUSTOMIZATION,
  normalizeAdvancedCustomization,
  type DeepNetProbesReport,
  type DnsHijackReport,
  type ServiceStatusSnapshot,
  type TargetLatencyProbe
} from '../types/sparklex'

export { resetToolboxMatrixCacheForTests }

let savedToolboxFormDraft = {
  dnsHost: 'github.com',
  probeUrl: 'https://github.com',
  probeViaProxy: true,
  pmtuHost: '223.5.5.5'
}

const TOOLBOX_WIDGET_DEFS = [
  { id: 'env_audit', label: '网络基线体检与快照自愈' },
  { id: 'exit_matrix', label: '真实出口与双通道连通矩阵' },
  { id: 'dns_latency', label: 'DNS 劫持与三轮 TTFB 测速' },
  { id: 'deep_probes', label: '六维并发深层协议探测' },
  { id: 'terminal_proxy', label: '终端代理配置' },
  { id: 'kernel_maintenance', label: '内核缓存与数据目录维护' }
] as const

async function copyText(text: string): Promise<void> {
  const copied = await copyTextWithFallback(text)
  if (!copied) {
    throw new Error('剪贴板写入失败，请手动选中复制')
  }
}

function maskExitIp(ip: string): string {
  if (!ip) return ''
  if (ip.includes(':')) {
    const parts = ip.split(':')
    return `${parts.slice(0, 2).join(':')}:*:*:*`
  }
  const parts = ip.split('.')
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.*.*` : '*.*.*.*'
}

export function ToolboxPage() {
  const {
    settings,
    settingsSaving,
    coreStatus,
    profiles,
    proxies,
    chains,
    userRules,
    auditReport,
    layoutEditMode,
    patchAdvanced,
    syncFromBackendEvent,
    notify
  } = useAppStore()

  const adv = useMemo(
    () => normalizeAdvancedCustomization(settings?.advanced),
    [settings?.advanced]
  )
  const widgetOrder = adv.toolboxWidgets
  const widgetSet = useMemo(() => new Set(widgetOrder), [widgetOrder])
  const tbReorder = usePointerReorder({
    groupId: 'toolbox-widgets',
    items: widgetOrder,
    disabled: !layoutEditMode,
    onReorder: (next) => {
      const visibleOnly = next.filter((id) => widgetSet.has(id))
      void patchAdvanced({ toolboxWidgets: visibleOnly }).catch(() => undefined)
    }
  })
  const renderedWidgetOrder = tbReorder.previewOrder ?? widgetOrder

  // Module 1: Baseline Audit & Snapshots (SWR warm cache prevents refetch twitch on page entry)
  const [auditSnap, setAuditSnap] = useState<BaselineAuditSnapshot>(() => getBaselineAuditSnapshot())
  const localAudit = auditSnap.audit ?? auditReport
  const snapshots = auditSnap.snapshots
  const winDivert = auditSnap.winDivert

  // Module 2: Exit IP & Connectivity Matrix (shared reactive cache + auto-probe on entry & route change)
  const routeSignature = useMemo(
    () => buildExitMatrixSignature({ coreStatus, settings, profiles, proxies, chains, userRules }),
    [coreStatus, settings, profiles, proxies, chains, userRules]
  )
  const [matrixSnap, setMatrixSnap] = useState<ExitMatrixSnapshot>(() => getExitMatrixSnapshot())
  const [exitIpView, setExitIpView] = useState<'proxy' | 'direct'>('proxy')
  const [maskExitIps, setMaskExitIps] = useState(false)
  const [probeCustomizerOpen, setProbeCustomizerOpen] = useState(false)
  const [copiedExitIpValue, setCopiedExitIpValue] = useState<string | null>(null)
  const activeToolboxProbeLabels = useMemo(() => {
    const labelMap = new Map<string, string>()
    for (const b of BUILTIN_SERVICE_PROBES) labelMap.set(b.id, b.toolboxLabel)
    for (const c of adv.customServiceProbes) labelMap.set(c.id, c.name)
    const names = adv.toolboxProbeIds
      .map((id) => labelMap.get(id))
      .filter((n): n is string => Boolean(n))
    return names.length > 0 ? names.join(' / ') : 'Baidu / Google / Gemini / Claude / Cursor / GitHub / OpenAI / Cloudflare'
  }, [adv.toolboxProbeIds, adv.customServiceProbes])
  const [busy, setBusy] = useState<string | null>(null)
  const exitCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const exitProxy = matrixSnap.signature === routeSignature ? matrixSnap.exitProxy : null
  const exitDirect = matrixSnap.signature === routeSignature ? matrixSnap.exitDirect : null
  const matrixProxy = matrixSnap.signature === routeSignature ? matrixSnap.matrixProxy : []
  const matrixDirect = matrixSnap.signature === routeSignature ? matrixSnap.matrixDirect : []
  const matrixProbing = matrixSnap.probing && matrixSnap.signature === routeSignature
  const matrixError = matrixSnap.signature === routeSignature ? matrixSnap.error : null

  useEffect(() => {
    mountedRef.current = true
    const unsub = subscribeExitMatrix(setMatrixSnap)
    return () => {
      mountedRef.current = false
      unsub()
      if (exitCopyTimerRef.current !== null) {
        clearTimeout(exitCopyTimerRef.current)
        exitCopyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!settings || settingsSaving) return
    const snap = getExitMatrixSnapshot()
    if (
      snap.signature === routeSignature &&
      (snap.probing || snap.matrixProxy.length > 0 || snap.exitProxy !== null || snap.error !== null)
    ) {
      setMatrixSnap(snap)
      return
    }
    const timer = window.setTimeout(() => {
      void warmToolboxExitMatrix(routeSignature, false)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [routeSignature, settings, settingsSaving])

  // Module 3: DNS Hijack & 3-round HTTP TTFB Probe
  const [dnsHost, setDnsHost] = useState(savedToolboxFormDraft.dnsHost)
  const [dnsReport, setDnsReport] = useState<DnsHijackReport | null>(null)
  const [probeUrl, setProbeUrl] = useState(savedToolboxFormDraft.probeUrl)
  const [probeViaProxy, setProbeViaProxy] = useState(savedToolboxFormDraft.probeViaProxy)
  const [latencyReport, setLatencyReport] = useState<TargetLatencyProbe | null>(null)

  // Module 4: NetCompass Concurrent Deep Probes
  const [pmtuHost, setPmtuHost] = useState(savedToolboxFormDraft.pmtuHost)
  const [deepReport, setDeepReport] = useState<DeepNetProbesReport | null>(null)

  useEffect(() => {
    savedToolboxFormDraft = { dnsHost, probeUrl, probeViaProxy, pmtuHost }
  }, [dnsHost, probeUrl, probeViaProxy, pmtuHost])

  // Module 5: Terminal Snippets & Kernel Maintenance
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uwpApps = auditSnap.uwpApps
  const uwpLoaded = auditSnap.uwpLoaded
  const [dataDirPath, setDataDirPath] = useState<string | null>(null)
  const [serviceStatus, setServiceStatus] = useState<ServiceStatusSnapshot | null>(null)
  const [serviceStatusErr, setServiceStatusErr] = useState(false)
  const hasEnvAuditWidget = widgetSet.has('env_audit')

  useEffect(() => {
    if (!hasEnvAuditWidget) return
    let cancelled = false
    void api
      .getServiceStatus()
      .then((snap) => {
        if (!cancelled && mountedRef.current) {
          setServiceStatus(snap)
          setServiceStatusErr(false)
        }
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) {
          setServiceStatus(null)
          setServiceStatusErr(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [hasEnvAuditWidget])

  useEffect(() => {
    const unsubAudit = subscribeBaselineAudit(setAuditSnap)
    return () => {
      unsubAudit()
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const refreshAll = useCallback(async (force = false) => {
    const snap = await warmBaselineAudit(force)
    if (snap.error) {
      if (force && mountedRef.current) notify('err', `网络基线扫描失败：${snap.error}`)
      return snap.error
    }
    return null
  }, [notify])

  useEffect(() => {
    void warmBaselineAudit(false)
  }, [])

  const repairDeepSeqRef = useRef(0)
  const runRepair = async (actionId: string) => {
    setBusy(actionId)
    try {
      const snap = await api.executeSafeRepair(actionId)
      const refreshErr = await refreshAll(true)
      await syncFromBackendEvent()
      if (deepReport) {
        const seq = ++repairDeepSeqRef.current
        const refreshed = await api.runDeepNetProbes(pmtuHost.trim() || null)
        if (mountedRef.current && repairDeepSeqRef.current === seq) {
          setDeepReport(refreshed)
        }
      }
      if (!refreshErr) notify('ok', `已完成：${snap.description}`)
    } catch (e) {
      notify('err', String(e))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const rollback = async (id: string) => {
    setBusy(`rollback-${id}`)
    try {
      await api.rollbackRepairSnapshot(id)
      const refreshErr = await refreshAll(true)
      await syncFromBackendEvent()
      if (!refreshErr) notify('ok', '快照已成功回滚')
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const runExitAndMatrix = async (manual = true) => {
    const res = await warmToolboxExitMatrix(routeSignature, manual)
    if (manual && mountedRef.current && !res.cancelled && res.error) {
      notify('err', res.error)
    }
  }

  const handleCopyExitIp = async (ip: string) => {
    if (!ip) return
    try {
      await copyText(ip)
      if (!mountedRef.current) return
      setCopiedExitIpValue(ip)
      if (exitCopyTimerRef.current !== null) clearTimeout(exitCopyTimerRef.current)
      exitCopyTimerRef.current = setTimeout(() => {
        exitCopyTimerRef.current = null
        if (mountedRef.current) {
          setCopiedExitIpValue((curr) => (curr === ip ? null : curr))
        }
      }, 1600)
      notify('ok', '出口 IP 已复制')
    } catch (e) {
      if (mountedRef.current) notify('err', String(e))
    }
  }

  const runDnsProbe = async () => {
    const clean = dnsHost.trim()
    if (!clean) {
      notify('err', '请输入要检测的域名')
      return
    }
    setBusy('dns_probe')
    try {
      const res = await api.probeDnsHijack(clean)
      setDnsReport(res)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const runLatencyProbe = async () => {
    const clean = probeUrl.trim()
    if (!clean) {
      notify('err', '请输入要测速的目标 URL 或域名')
      return
    }
    setBusy('latency_probe')
    try {
      const res = await api.probeTargetLatency(clean, probeViaProxy)
      setLatencyReport(res)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const runDeepProbes = async () => {
    setBusy('deep_probes')
    try {
      const res = await api.runDeepNetProbes(pmtuHost.trim() || null)
      setDeepReport(res)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleLoadUwp = async () => {
    setBusy('uwp')
    try {
      await warmUwpLoopbackApps(true)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleKernelAction = async (kind: 'fakeip' | 'geo' | 'datadir') => {
    setBusy(kind)
    try {
      if (kind === 'fakeip') {
        await api.flushFakeipCache()
        notify('ok', '已清空内核 Fake-IP 缓存')
      } else if (kind === 'geo') {
        await api.updateGeoDatabases()
        notify('ok', 'GeoIP / GeoSite 数据库更新请求已执行')
      } else {
        const dir = await api.openDataDir()
        setDataDirPath(dir)
        notify('ok', `数据目录：${dir}`)
      }
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleCopySnippet = async (id: string, cmd: string) => {
    try {
      await copyText(cmd)
      setCopiedId(id)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopiedId((curr) => (curr === id ? null : curr))
      }, 1600)
      notify('ok', '终端命令已复制到剪贴板')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleLaunchTerminal = async () => {
    setBusy('launch_terminal')
    try {
      const msg = await api.launchProxiedTerminal()
      notify('ok', msg)
    } catch (e) {
      notify('err', String(e))
    } finally {
      setBusy(null)
    }
  }

  const mixedPort = settings?.mixedPort ?? 17890
  const proxyAddr = `http://127.0.0.1:${mixedPort}`

  const snippets = useMemo(
    () => [
      {
        id: 'powershell',
        title: 'PowerShell（当前会话环境变量）',
        cmd: `$env:HTTP_PROXY="${proxyAddr}"; $env:HTTPS_PROXY="${proxyAddr}"; $env:ALL_PROXY="socks5h://127.0.0.1:${mixedPort}"; $env:NO_PROXY="localhost,127.0.0.1,::1,.cn"`
      },
      {
        id: 'cmd',
        title: 'CMD 命令提示符',
        cmd: `set HTTP_PROXY=${proxyAddr} & set HTTPS_PROXY=${proxyAddr} & set ALL_PROXY=socks5://127.0.0.1:${mixedPort}`
      },
      {
        id: 'bash',
        title: 'Bash / WSL / Zsh',
        cmd: `export http_proxy="${proxyAddr}" https_proxy="${proxyAddr}" all_proxy="socks5://127.0.0.1:${mixedPort}" no_proxy="localhost,127.0.0.1,::1,.cn"`
      },
      {
        id: 'git',
        title: 'Git 全局代理设置 / 还原',
        cmd: `git config --global http.proxy ${proxyAddr} && git config --global https.proxy ${proxyAddr}`
      },
      {
        id: 'curl',
        title: 'curl 出口连通性实测',
        cmd: `curl -x ${proxyAddr} -sI --max-time 6 https://www.google.com/generate_204`
      }
    ],
    [mixedPort, proxyAddr]
  )

  const report = localAudit

  const renderWidget = (id: string) => {
    const dragProps = layoutEditMode ? tbReorder.bindDragSource(id) : {}
    const dragCls =
      layoutEditMode && tbReorder.draggingId === id
        ? 'cursor-grabbing'
        : layoutEditMode
          ? 'ring-1 ring-dashed ring-[var(--brand)]/50 cursor-grab'
          : ''

    if (id === 'env_audit') {
      return (
        <section
          key={id}
          {...dragProps}
          data-testid="toolbox-widget-env-audit"
          className={`sx-card p-5 space-y-4 xl:col-span-6 h-full flex flex-col ${dragCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[var(--brand)]" /> Windows 网络基线体检引擎
              </h2>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                检测 L1 DNS/Fake-IP、L2 WinINet/PAC/WPAD、L3 端口归属、L4 Env/Git/WinHTTP、L5 真实 IP 防覆写
              </p>
            </div>
            <button
              type="button"
              data-reorder-ignore="true"
              onClick={() => void refreshAll(true)}
              className="sx-btn sx-btn-sm text-xs flex items-center gap-1 sx-pressable"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${auditSnap.loading ? 'animate-spin' : ''}`} /> 重新扫描
            </button>
          </div>
          {auditSnap.error && (
            <div role="alert" className="px-3 py-2 rounded-[9px] border border-[var(--red)]/35 bg-[var(--red-bg)] text-[var(--red-ink)] text-xs">
              基线扫描失败：{auditSnap.error}
            </div>
          )}

          {report && report.portBindings && report.portBindings.length > 0 && (
            <div className="sx-card-subtle p-3">
              <div className="text-[11px] font-medium text-[var(--muted)] mb-1.5">
                本机活跃代理端口占用归属：
              </div>
              <div className="flex flex-wrap gap-2">
                {report.portBindings.map((b) => (
                  <span
                    key={`${b.port}-${b.pid}`}
                    className="text-xs px-2.5 py-1 rounded-full bg-[var(--surface)] border border-[var(--line)] font-mono text-[var(--ink)]"
                  >
                    {b.port} → {b.processName} (PID {b.pid})
                  </span>
                ))}
                {report.wpadEnabled && (
                  <span className="text-xs px-2.5 py-1 rounded-full bg-[var(--amber-bg)] text-[var(--amber-ink)] font-medium">
                    WPAD 自动代理已启用
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="space-y-2" data-reorder-ignore="true">
            {(report?.items ?? []).map((item) => (
              <div
                key={`${item.layer}-${item.title}`}
                className="sx-card-subtle p-3 flex items-start justify-between gap-3"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  {item.status === 'ok' ? (
                    <CheckCircle2 className="w-4 h-4 text-[var(--green-ink)] mt-0.5 shrink-0" />
                  ) : item.status === 'warn' ? (
                    <ShieldAlert className="w-4 h-4 text-[var(--amber-ink)] mt-0.5 shrink-0" />
                  ) : (
                    <ShieldAlert className="w-4 h-4 text-[var(--red-ink)] mt-0.5 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-[var(--ink)]">{item.title}</div>
                    <div className="text-xs text-[var(--muted)] mt-0.5 break-all">{item.detail}</div>
                  </div>
                </div>
                {item.fixableId && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void runRepair(item.fixableId!)}
                    className="sx-btn sx-btn-sm sx-btn-primary text-xs shrink-0 flex items-center gap-1 sx-pressable"
                  >
                    <Wrench className="w-3 h-3" /> 一键修复
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1" data-reorder-ignore="true">
            <div className="sx-card-subtle p-3.5 space-y-2">
              <div className="text-xs font-semibold text-[var(--ink)]">安全修复与引擎状态</div>
              <div className="text-[11px] text-[var(--muted)]">{winDivert?.message}</div>
              {(serviceStatus || serviceStatusErr) && (
                <div
                  data-testid="toolbox-service-status-line"
                  className="text-[11px] text-[var(--ink-2)] rounded-md bg-[var(--surface)] border border-[var(--line)] px-2.5 py-1.5"
                >
                  系统服务（只读）：
                  <span className="font-medium ml-1">
                    {serviceStatusErr || !serviceStatus
                      ? '状态暂不可用'
                      : serviceStatus.installed
                        ? serviceStatus.running
                          ? serviceStatus.pipeReachable
                            ? '已安装 · 运行中 · IPC 已连通'
                            : '已安装 · 运行中 · IPC 未连通'
                          : '已安装 · 未运行'
                        : '未安装（可选）'}
                  </span>
                </div>
              )}
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void runRepair('clear_orphan_sysproxy')}
                className="sx-btn sx-btn-sm w-full text-xs justify-between sx-pressable"
              >
                <span>清理孤儿系统代理与死链 PAC</span>
                <span className="text-[var(--brand-text)]">快照</span>
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void runRepair('disable_wpad')}
                className="sx-btn sx-btn-sm w-full text-xs justify-between sx-pressable"
              >
                <span>关闭 WPAD 自动探测 (Bit 0x08)</span>
                <span className="text-[var(--brand-text)]">快照</span>
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void runRepair('clean_dev_proxy_env')}
                className="sx-btn sx-btn-sm w-full text-xs justify-between sx-pressable"
              >
                <span>清理失效环境变量 / Git / WinHTTP</span>
                <span className="text-[var(--brand-text)]">快照</span>
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void runRepair('flush_dns')}
                className="sx-btn sx-btn-sm w-full text-xs justify-between sx-pressable"
              >
                <span>刷新系统 DNS 缓存</span>
                <span className="text-[var(--muted)]">Safe</span>
              </button>
            </div>

            <div className="sx-card-subtle p-3.5 space-y-2">
              <div className="text-xs font-semibold text-[var(--ink)]">
                快照回滚历史（{snapshots.length}）
              </div>
              {snapshots.length === 0 ? (
                <div className="text-[11px] text-[var(--muted)]">每次修复前自动记录完整还原点</div>
              ) : (
                <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                  {snapshots.map((s) => (
                    <div key={s.id} className="rounded-lg bg-[var(--surface)] border border-[var(--line)] p-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--ink)] truncate">{s.description}</div>
                        <div className="text-[10px] text-[var(--muted)] truncate num">
                          {new Date(s.createdAt).toLocaleString()} · ProxyEnable={s.proxyEnable ?? '-'}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void rollback(s.id)}
                        className="sx-btn sx-btn-sm text-[11px] flex items-center gap-1 shrink-0 disabled:opacity-50"
                      >
                        <RotateCcw className="w-3 h-3" /> 撤销
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )
    }

    if (id === 'exit_matrix') {
      return (
        <section
          key={id}
          {...dragProps}
          data-testid="toolbox-widget-exit-matrix"
          className={`sx-card p-5 space-y-4 xl:col-span-6 h-full flex flex-col ${dragCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
                <Globe className="w-4 h-4 text-[var(--brand)]" /> 真实出口 IP 与海外站点实测矩阵
              </h2>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                自动沿托管内核或本机系统代理与直连链路并发实测 HTTP 耗时
              </p>
            </div>
            <div className="flex items-center gap-2" data-reorder-ignore="true">
              {matrixProbing && (
                <span className="text-[11px] text-[var(--brand-text)] font-medium">
                  {matrixSnap.trigger === 'manual' ? '实测中...' : '自动实测中...'}
                </span>
              )}
              <button
                type="button"
                data-reorder-ignore="true"
                data-testid="toolbox-custom-probes-btn"
                onClick={() => setProbeCustomizerOpen(true)}
                className="sx-btn sx-btn-sm text-xs inline-flex items-center gap-1"
              >
                <Wrench className="w-3.5 h-3.5" />
                <span>自定义站点</span>
              </button>
              <button
                type="button"
                data-reorder-ignore="true"
                disabled={matrixProbing && matrixSnap.trigger === 'manual'}
                onClick={() => void runExitAndMatrix(true)}
                className="sx-btn sx-btn-sm sx-btn-primary text-xs flex items-center gap-1.5 sx-pressable disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <Activity className={`w-3.5 h-3.5 ${matrixProbing ? 'animate-pulse' : ''}`} />
                <span>一键实测出口与站点</span>
              </button>
            </div>
          </div>

          {matrixError && (
            <div role="alert" className="p-2.5 rounded-[10px] bg-[var(--red-bg)] text-[var(--red-ink)] text-xs" data-reorder-ignore="true">
              探测失败：{matrixError}（可点击右上角重试）
            </div>
          )}

          {(exitProxy || exitDirect) && (() => {
            const effectiveExitView: 'proxy' | 'direct' =
              exitIpView === 'direct' && exitDirect
                ? 'direct'
                : exitProxy
                  ? 'proxy'
                  : 'direct'
            return (
            <div className="space-y-2.5" data-reorder-ignore="true">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <SegmentedTabs<'proxy' | 'direct'>
                    size="xs"
                    variant="brand"
                    ariaLabel="出口 IP 通道"
                    value={effectiveExitView}
                    onChange={setExitIpView}
                    options={[
                      { value: 'proxy', label: '代理出口 IPPure', disabled: !exitProxy },
                      { value: 'direct', label: '直连物理出口', disabled: !exitDirect }
                    ]}
                  />
                  <button
                    type="button"
                    onClick={() => setMaskExitIps((v) => !v)}
                    title={maskExitIps ? '显示完整 IP 与地图瓦片' : '隐藏 IP 与地图坐标'}
                    aria-label={maskExitIps ? '显示完整 IP 与地图' : '脱敏隐藏 IP 与地图'}
                    className="p-1.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer"
                  >
                    {maskExitIps ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
                {exitDirect?.ip && effectiveExitView === 'proxy' && (
                  <span className="text-[11px] font-mono text-[var(--muted)]">
                    直连：{maskExitIps ? maskExitIp(exitDirect.ip) : exitDirect.ip}
                    {!maskExitIps && (exitDirect.city || exitDirect.country)
                      ? ` · ${[exitDirect.country, exitDirect.city].filter(Boolean).join(' ')}`
                      : ''}
                  </span>
                )}
              </div>

              {effectiveExitView === 'proxy' && exitProxy && (
                <div className="sx-card-subtle p-3 space-y-2">
                  <div className="text-[11px] font-medium text-[var(--muted)]">
                    代理出口 IPPure 详情与位置地图（托管/系统代理）
                  </div>
                  {exitProxy.ip ? (
                    <IpPureInspector
                      data={exitProxy}
                      mask={maskExitIps}
                      showMap
                      showExternalLink
                      copiedIp={copiedExitIpValue === exitProxy.ip}
                      onCopyIp={() => void handleCopyExitIp(exitProxy.ip)}
                    />
                  ) : (
                    <div role="alert" className="text-xs text-[var(--red-ink)]">
                      {exitProxy.error || '检测失败'}
                    </div>
                  )}
                </div>
              )}

              {effectiveExitView === 'direct' && exitDirect && (
                <div className="sx-card-subtle p-3 space-y-2">
                  <div className="text-[11px] font-medium text-[var(--muted)]">
                    直连真实 IP 与位置地图（物理网卡）
                  </div>
                  {exitDirect.ip ? (
                    <IpPureInspector
                      data={exitDirect}
                      mask={maskExitIps}
                      showMap
                      showExternalLink
                      ipTestId="ippure-direct-ip-value"
                      copiedIp={copiedExitIpValue === exitDirect.ip}
                      onCopyIp={() => void handleCopyExitIp(exitDirect.ip)}
                    />
                  ) : (
                    <div role="alert" className="text-xs text-[var(--red-ink)]">
                      {exitDirect.error || '检测失败'}
                    </div>
                  )}
                </div>
              )}
            </div>
            )
          })()}

          {matrixProxy.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5" data-reorder-ignore="true">
              {matrixProxy.map((m, idx) => {
                const d = matrixDirect[idx]
                return (
                  <div key={m.serviceId ?? m.name} data-testid={`matrix-row-${m.name}`} className="sx-card-subtle p-3">
                    <div className="text-xs font-semibold text-[var(--ink)] mb-1.5 flex items-center gap-1.5 min-w-0">
                      <ServiceBrandIcon
                        serviceId={m.serviceId}
                        label={m.name}
                        iconUrl={m.iconUrl}
                        size="sm"
                      />
                      <span className="truncate">{m.name}</span>
                    </div>
                    <div className="flex items-center justify-between text-xs mb-1 gap-2">
                      <span className="text-[var(--muted)] shrink-0">代理</span>
                      <span
                        className={
                          m.ok
                            ? 'text-[var(--green-ink)] font-medium num truncate'
                            : 'text-[var(--red-ink)] num truncate'
                        }
                        title={m.error || undefined}
                      >
                        {m.ok ? `${m.statusCode} · ${m.latencyMs}ms` : m.error || '失败'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs gap-2">
                      <span className="text-[var(--muted)] shrink-0">直连</span>
                      <span
                        className={
                          d?.ok ? 'text-[var(--green-ink)] num truncate' : 'text-[var(--muted)] num truncate'
                        }
                        title={d?.error || undefined}
                      >
                        {d?.ok ? `${d.statusCode} · ${d.latencyMs}ms` : d?.error || '失败'}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="sx-card-subtle p-6 text-center text-xs text-[var(--muted)]">
              {matrixProbing
                ? `正在并发实测真实出口 IP 与 ${activeToolboxProbeLabels} 连通性...`
                : `点击「一键实测出口与站点」，并发对比 ${activeToolboxProbeLabels}`}
            </div>
          )}
        </section>
      )
    }

    if (id === 'dns_latency') {
      return (
        <section
          key={id}
          {...dragProps}
          data-testid="toolbox-widget-dns-latency"
          className={`sx-card p-5 space-y-5 xl:col-span-6 h-full flex flex-col justify-between ${dragCls}`}
        >
          {/* DNS Hijack / DoH Compare */}
          <div className="space-y-3">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
                <Network className="w-4 h-4 text-[var(--brand)]" /> DNS 劫持与 Fake-IP 对比检测
              </h2>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                同步对比本机解析与权威 DoH（AliDNS / Cloudflare）A 记录交集，识别 Fake-IP 与 hosts 劫持
              </p>
            </div>

            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0" data-reorder-ignore="true">
              <input
                type="text"
                value={dnsHost}
                onChange={(e) => setDnsHost(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && busy !== 'dns_probe') {
                    e.preventDefault()
                    void runDnsProbe()
                  }
                }}
                placeholder="输入域名，例如 github.com / openai.com"
                className="sx-input flex-1 min-w-0 font-mono text-xs"
              />
              <button
                type="button"
                disabled={busy === 'dns_probe'}
                onClick={() => void runDnsProbe()}
                className="sx-btn sx-btn-primary text-xs inline-flex items-center gap-1 sx-pressable shrink-0 whitespace-nowrap"
              >
                <Zap className="w-3.5 h-3.5" /> {busy === 'dns_probe' ? '对比中...' : '开始 DNS 对比检测'}
              </button>
            </div>

            {dnsReport && (
              <div className="space-y-2.5" data-reorder-ignore="true">
                <div
                  className={`p-3 rounded-[10px] text-xs font-medium ${
                    dnsReport.hijackSuspected
                      ? 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                      : dnsReport.fakeIpDetected
                        ? 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
                        : 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  }`}
                >
                  {dnsReport.summary}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                  <div className="sx-card-subtle p-3">
                    <div className="text-[var(--muted)] mb-1">本机系统解析结果</div>
                    <div className="font-mono text-[var(--ink)] space-y-0.5">
                      {dnsReport.localIps.length > 0
                        ? dnsReport.localIps.map((ip) => <div key={ip}>{ip}</div>)
                        : '无结果'}
                    </div>
                  </div>
                  <div className="sx-card-subtle p-3">
                    <div className="text-[var(--muted)] mb-1">权威 DoH ({dnsReport.provider})</div>
                    <div className="font-mono text-[var(--ink)] space-y-0.5">
                      {dnsReport.dohIps.length > 0
                        ? dnsReport.dohIps.map((ip) => <div key={ip}>{ip}</div>)
                        : 'DoH 查询为空'}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="border-t border-[var(--line)] pt-4 space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                <Gauge className="w-4 h-4 text-[var(--brand)]" /> 三轮 HTTP TTFB 与抖动稳定性测速
              </h3>
            </div>

            <div className="space-y-3" data-reorder-ignore="true">
            <div className="flex flex-wrap items-center gap-1.5">
              {['https://github.com', 'https://chatgpt.com', 'https://claude.ai', 'https://www.google.com/generate_204'].map(
                (preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setProbeUrl(preset)}
                    className={`px-2 py-0.5 text-[11px] rounded-full border ${
                      probeUrl === preset
                        ? 'bg-[var(--brand)] text-[var(--brand-ink)] border-[var(--brand)]'
                        : 'bg-[var(--surface-2)] text-[var(--ink-2)] border-[var(--line)]'
                    }`}
                  >
                    {preset.replace(/^https:\/\/(www\.)?/, '').split('/')[0]}
                  </button>
                )
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={probeUrl}
                onChange={(e) => setProbeUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && busy !== 'latency_probe') {
                    e.preventDefault()
                    void runLatencyProbe()
                  }
                }}
                placeholder="https://github.com"
                className="sx-input flex-1 min-w-[160px] font-mono text-xs"
              />
              <div className="flex items-center gap-1.5 px-2.5 min-h-[var(--ctrl-h)] rounded-[9px] border border-[var(--line)] bg-[var(--surface-2)] text-xs">
                <ToggleSwitch
                  checked={probeViaProxy}
                  onChange={setProbeViaProxy}
                  ariaLabel="经本地代理端口测速"
                />
                <span>
                  {probeViaProxy
                    ? coreStatus?.running
                      ? `经代理 :${mixedPort}`
                      : '经代理 (自动/系统)'
                    : '系统直连'}
                </span>
              </div>
              <button
                type="button"
                disabled={busy === 'latency_probe'}
                onClick={() => void runLatencyProbe()}
                className="sx-btn sx-btn-primary text-xs inline-flex items-center gap-1 sx-pressable whitespace-nowrap"
              >
                <Activity className="w-3.5 h-3.5" /> {busy === 'latency_probe' ? '测速中...' : '运行三轮实测'}
              </button>
            </div>

            {latencyReport && (
              <div className="space-y-2.5">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs num">
                  <div className="sx-card-subtle p-2.5">
                    <div className="text-[var(--muted)]">平均 TTFB</div>
                    <div className="text-sm font-semibold text-[var(--ink)] mt-0.5">
                      {latencyReport.avgMs != null ? `${latencyReport.avgMs} ms` : '超时'}
                    </div>
                  </div>
                  <div className="sx-card-subtle p-2.5">
                    <div className="text-[var(--muted)]">P95 延迟</div>
                    <div className="text-sm font-semibold text-[var(--ink)] mt-0.5">
                      {latencyReport.p95Ms != null ? `${latencyReport.p95Ms} ms` : '-'}
                    </div>
                  </div>
                  <div className="sx-card-subtle p-2.5">
                    <div className="text-[var(--muted)]">抖动 (Jitter)</div>
                    <div className="text-sm font-semibold text-[var(--ink)] mt-0.5">
                      {latencyReport.jitterMs != null ? `${latencyReport.jitterMs} ms` : '-'}
                    </div>
                  </div>
                  <div className="sx-card-subtle p-2.5">
                    <div className="text-[var(--muted)]">丢包 / 状态</div>
                    <div className="text-sm font-semibold text-[var(--ink)] mt-0.5">
                      {latencyReport.lossPct}% · {latencyReport.stability}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs num">
                  {latencyReport.roundsMs.map((r, i) => (
                    <span key={i} className="px-2 py-0.5 rounded bg-[var(--surface-2)] font-mono">
                      第 {i + 1} 轮: {r != null ? `${r} ms` : '失败'}
                    </span>
                  ))}
                  {latencyReport.httpStatus != null && (
                    <span className="px-2 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)]">
                      HTTP {latencyReport.httpStatus}
                    </span>
                  )}
                </div>

                {latencyReport.error && (
                  <div role="alert" className="text-xs text-[var(--red-ink)]">{latencyReport.error}</div>
                )}
              </div>
            )}
            </div>
          </div>
        </section>
      )
    }

    if (id === 'deep_probes') {
      return (
        <section
          key={id}
          {...dragProps}
          data-testid="toolbox-widget-deep-probes"
          className={`sx-card p-5 space-y-4 xl:col-span-6 h-full flex flex-col ${dragCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
                <Radar className="w-4 h-4 text-[var(--brand)]" /> NetCompass 六维并发深层协议探测
              </h2>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                并发测试 UDP 53 DNS、STUN、QUIC UDP 443、SOCKS5 UDP ASSOCIATE、NCSI 门户、PMTU 分片黑洞及 WPAD
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2" data-reorder-ignore="true">
              <input
                type="text"
                value={pmtuHost}
                onChange={(e) => setPmtuHost(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && busy !== 'deep_probes') {
                    e.preventDefault()
                    void runDeepProbes()
                  }
                }}
                placeholder="PMTU 主机 (223.5.5.5)"
                className="sx-input w-40 font-mono text-xs"
              />
              <button
                type="button"
                disabled={busy === 'deep_probes'}
                onClick={() => void runDeepProbes()}
                className="sx-btn sx-btn-primary text-xs inline-flex items-center gap-1.5 sx-pressable whitespace-nowrap"
              >
                <Radar className="w-3.5 h-3.5" /> {busy === 'deep_probes' ? '并发探测中...' : '运行六项深度并发探测'}
              </button>
            </div>
          </div>

          <div className="sx-card-subtle p-3 flex flex-wrap items-center justify-between gap-3" data-reorder-ignore="true">
            <div className="text-xs">
              <span className="font-semibold text-[var(--ink)]">Windows WPAD 自动代理检测（Bit 0x08）：</span>
              <span
                className={
                  (deepReport?.wpadEnabled ?? report?.wpadEnabled)
                    ? 'text-[var(--amber-ink)] font-medium'
                    : 'text-[var(--green-ink)] font-medium'
                }
              >
                {(deepReport?.wpadEnabled ?? report?.wpadEnabled) ? '已开启（建议关闭）' : '已关闭（正常）'}
              </span>
            </div>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void runRepair('disable_wpad')}
              className="sx-btn sx-btn-sm text-xs sx-pressable"
            >
              关闭 WPAD 并校验
            </button>
          </div>

          {deepReport ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5" data-reorder-ignore="true">
              {deepReport.items.map((item) => {
                const statusBadge =
                  item.status === 'ok'
                    ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                    : item.status === 'warn'
                      ? 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                      : 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                return (
                  <div key={item.id} className="sx-card-subtle p-3.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--ink)]">{item.label}</span>
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium num shrink-0 ${statusBadge}`}>
                        {item.status.toUpperCase()} · {item.latencyMs}ms
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--muted)] leading-relaxed break-all">{item.detail}</div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="sx-card-subtle p-6 text-center text-xs text-[var(--muted)]">
              点击「运行六项深度并发探测」分析本机 UDP、QUIC、STUN 与 MTU 黑洞状态
            </div>
          )}
        </section>
      )
    }

    if (id === 'terminal_proxy') {
      return (
        <section
          key={id}
          {...dragProps}
          data-testid="toolbox-widget-terminal-proxy"
          className={`sx-card p-5 space-y-3 xl:col-span-6 h-full flex flex-col ${dragCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
                <Terminal className="w-4 h-4 text-[var(--brand)]" /> 终端代理配置
              </h2>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                点击任意命令框即可复制，仅对当前终端会话生效
              </p>
            </div>
            <button
              type="button"
              data-reorder-ignore="true"
              disabled={busy === 'launch_terminal'}
              onClick={() => void handleLaunchTerminal()}
              className="sx-btn sx-btn-sm sx-btn-primary text-xs inline-flex items-center gap-1.5 sx-pressable shrink-0"
            >
              <Terminal className="w-3.5 h-3.5" />
              {busy === 'launch_terminal' ? '启动中...' : '一键开启代理终端'}
            </button>
          </div>
          <div className="space-y-2.5 flex-1" data-reorder-ignore="true">
            {snippets.map((s) => {
              const isCopied = copiedId === s.id
              return (
                <button
                  key={s.id}
                  type="button"
                  data-testid={`terminal-snippet-${s.id}`}
                  onClick={() => void handleCopySnippet(s.id, s.cmd)}
                  className={`w-full text-left rounded-xl p-3 border transition-all cursor-pointer space-y-1.5 ${
                    isCopied
                      ? 'border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_10%,var(--surface-2))] ring-1 ring-[var(--brand)]/35'
                      : 'border-[var(--line)] bg-[var(--surface-2)]/65 hover:border-[var(--brand)]/60 hover:bg-[var(--surface-2)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--ink)]">{s.title}</span>
                    {isCopied && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-[var(--brand-soft)] text-[var(--brand-text)]">
                        <Check className="w-3 h-3" /> 已复制
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--ink-2)] break-all leading-relaxed">
                    {s.cmd}
                  </div>
                </button>
              )
            })}
          </div>
        </section>
      )
    }

    if (id === 'kernel_maintenance') {
      return (
        <section
          key={id}
          {...dragProps}
          data-testid="toolbox-widget-kernel-maintenance"
          className={`sx-card p-5 space-y-4 xl:col-span-6 h-full flex flex-col ${dragCls}`}
        >
          <div className="space-y-2.5">
            <h2 className="text-base font-semibold text-[var(--ink)] flex items-center gap-2">
              <Database className="w-4 h-4 text-[var(--brand)]" /> 内核缓存与数据目录维护
            </h2>
            <p className="text-xs text-[var(--muted)] mt-0.5">
              管理内核 Fake-IP 缓存、Geo 数据库与 Microsoft Store 回环豁免
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5" data-reorder-ignore="true">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleKernelAction('fakeip')}
                className="px-3 py-2.5 text-xs rounded-[10px] border border-[var(--line)] hover:border-[var(--brand)] flex flex-col items-start gap-1 sx-pressable"
              >
                <HardDrive className="w-4 h-4 text-[var(--brand)]" />
                <span className="font-medium text-[var(--ink)]">清空 Fake-IP 缓存</span>
                <span className="text-[10px] text-[var(--muted)]">POST /cache/fakeip/flush</span>
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleKernelAction('geo')}
                className="px-3 py-2.5 text-xs rounded-[10px] border border-[var(--line)] hover:border-[var(--brand)] flex flex-col items-start gap-1 sx-pressable"
              >
                <Globe className="w-4 h-4 text-[var(--brand)]" />
                <span className="font-medium text-[var(--ink)]">更新 Geo 数据库</span>
                <span className="text-[10px] text-[var(--muted)]">POST /configs/geo</span>
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleKernelAction('datadir')}
                className="px-3 py-2.5 text-xs rounded-[10px] border border-[var(--line)] hover:border-[var(--brand)] flex flex-col items-start gap-1 sx-pressable"
              >
                <FolderOpen className="w-4 h-4 text-[var(--brand)]" />
                <span className="font-medium text-[var(--ink)]">打开数据目录</span>
                <span className="text-[10px] text-[var(--muted)]">Explorer 定位配置</span>
              </button>
            </div>
            {dataDirPath && (
              <div className="text-[11px] font-mono text-[var(--brand-text)] break-all">
                数据路径：{dataDirPath}
              </div>
            )}
          </div>

          <div className="sx-card-subtle p-3.5 space-y-2.5 flex-1" data-reorder-ignore="true">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--ink)]">
                Windows UWP / Store 应用回环豁免列表
              </div>
              <button
                type="button"
                disabled={busy === 'uwp'}
                onClick={() => void handleLoadUwp()}
                className="sx-btn sx-btn-sm text-xs inline-flex items-center gap-1"
              >
                <RefreshCw className="w-3 h-3" /> {busy === 'uwp' ? '读取中...' : '查询已豁免 UWP'}
              </button>
            </div>

            {uwpLoaded ? (
              uwpApps.length === 0 ? (
                <div className="text-xs text-[var(--muted)]">当前未检测到已启用回环豁免的 UWP 应用</div>
              ) : (
                <div className="max-h-48 overflow-y-auto divide-y divide-[var(--line)] border border-[var(--line)] rounded-[10px] bg-[var(--surface)]">
                  {uwpApps.map((app) => (
                    <div key={app.sid} className="px-3 py-2 text-xs flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--ink)] truncate">{app.name}</span>
                      <span className="font-mono text-[11px] text-[var(--muted)] shrink-0">{app.sid}</span>
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div className="text-[11px] text-[var(--muted)]">
                通过 CheckNetIsolation 读取本地已被豁免允许连接本机环回代理端口的 Microsoft Store 应用容器。
              </div>
            )}
          </div>
        </section>
      )
    }

    return null
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)] num">
          <span>{layoutEditMode ? '拖拽卡片边框可自由调整工具箱布局' : '单页 Bento 诊断工作台'}</span>
          <span className="px-2 py-0.5 rounded bg-[var(--surface-2)]">Mixed :{mixedPort}</span>
          <span className="px-2 py-0.5 rounded bg-[var(--surface-2)]">
            {coreStatus?.running ? '内核运行中' : '内核已停止（代理测试自动借用系统代理）'}
          </span>
        </div>

        <ModuleCustomizerPopover
          buttonLabel="工具箱模块"
          title="网络工具箱卡片显示与排序"
          items={TOOLBOX_WIDGET_DEFS}
          orderedIds={widgetOrder}
          visibleIds={widgetOrder}
          onChangeVisible={(next) => {
            void patchAdvanced({ toolboxWidgets: next }).catch(() => undefined)
          }}
          onChangeOrder={(next) => {
            const visibleOnly = next.filter((id) => widgetSet.has(id))
            void patchAdvanced({ toolboxWidgets: visibleOnly }).catch(() => undefined)
          }}
          onReset={() => {
            void patchAdvanced({
              toolboxWidgets: [...DEFAULT_ADVANCED_CUSTOMIZATION.toolboxWidgets]
            }).catch(() => undefined)
          }}
          testId="toolbox-widgets-customizer"
        />
      </div>

      {renderedWidgetOrder.length === 0 ? (
        <div className="sx-card p-8 text-center text-xs text-[var(--muted)]">
          当前网络工具箱模块已全部隐藏，可在右上角「工具箱模块」重新开启
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
          {renderedWidgetOrder.map((w) => renderWidget(w))}
        </div>
      )}

      <ServiceProbeCustomizerModal
        open={probeCustomizerOpen}
        scope="toolbox"
        onClose={() => setProbeCustomizerOpen(false)}
      />

      <DnsQueryWorkbenchCard />
    </div>
  )
}
