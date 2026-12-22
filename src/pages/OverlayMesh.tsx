import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Square,
  Trash2,
  Waypoints
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Modal } from '../components/Modal'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { ToggleSwitch } from '../components/ToggleSwitch'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import { api } from '../services/api'
import { copyTextWithFallback } from '../utils/clipboard'
import {
  getCachedOverlayMesh,
  invalidateRulesRuntimeCache,
  setCachedOverlayMesh
} from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import {
  OVERLAY_OUTBOUND_NAME,
  type OverlayMeshConfig,
  type OverlayMeshMode,
  type OverlayMeshSnapshot
} from '../types/sparklex'

function formatProviderBadge(provider: string): { label: string; className: string } {
  const lower = provider.trim().toLowerCase()
  if (lower === 'tailscale') {
    return {
      label: 'Tailscale',
      className: 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
    }
  }
  return {
    label: 'EasyTier',
    className: 'bg-[var(--secondary-soft)] text-[var(--secondary-text)]'
  }
}

function buildClientCliPreview(cfg: OverlayMeshConfig, port: number): string {
  const parts = ['easytier-core', '--no-tun', '--socks5', String(port)]
  if (cfg.easytierIpv4.trim()) parts.push('-i', cfg.easytierIpv4.trim())
  if (cfg.easytierNetworkName.trim()) parts.push('--network-name', cfg.easytierNetworkName.trim())
  if (cfg.easytierNetworkSecret.trim()) parts.push('--network-secret', '***')
  for (const peer of cfg.easytierPeers) {
    if (peer.trim()) parts.push('-p', peer.trim())
  }
  return parts.join(' ')
}

export function OverlayMeshPage() {
  const { refreshProxies, notify } = useAppStore()
  const docVisible = useDocumentVisible()
  const initialSnap = useMemo(() => getCachedOverlayMesh(), [])
  const [snap, setSnap] = useState<OverlayMeshSnapshot | null>(initialSnap)
  const [draft, setDraft] = useState<OverlayMeshConfig | null>(initialSnap?.config ?? null)
  const [portText, setPortText] = useState(String(initialSnap?.config.easytierSocks5Port ?? 17902))
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [showSecret, setShowSecret] = useState(false)
  const [newCidr, setNewCidr] = useState('')
  const [newDomain, setNewDomain] = useState('')
  const [newPeer, setNewPeer] = useState('')
  const [pingPortText, setPingPortText] = useState('80')
  const [pingResults, setPingResults] = useState<Record<string, { ok: boolean; text: string }>>({})
  const [pingingId, setPingingId] = useState<string | null>(null)
  const [previewRules, setPreviewRules] = useState<string[]>(initialSnap?.injectedRulesPreview ?? [])
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [copiedFirewall, setCopiedFirewall] = useState(false)
  const [pendingPublicConfirm, setPendingPublicConfirm] = useState<{
    cfg: OverlayMeshConfig
    forceParsePortText: boolean
  } | null>(null)

  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const savingRef = useRef(false)
  const pollSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const refresh = useCallback(async (syncDraft = false) => {
    if (savingRef.current) return
    const reqId = ++pollSeqRef.current
    try {
      const next = await api.getOverlayMeshSnapshot()
      if (reqId !== pollSeqRef.current || savingRef.current) return
      setCachedOverlayMesh(next)
      setSnap(next)
      if (syncDraft || !dirtyRef.current) {
        previewSeqRef.current += 1
        setDraft(next.config)
        setPortText(String(next.config.easytierSocks5Port))
        setPreviewRules(next.injectedRulesPreview)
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
    }, 4000)
    return () => window.clearInterval(timer)
  }, [docVisible, refresh, initialSnap])

  const requestRulesPreview = useCallback(async (cfg: OverlayMeshConfig, portOverride?: number) => {
    const reqId = ++previewSeqRef.current
    const parsedPort = portOverride ?? Number(portText.trim())
    const effectivePort =
      Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65534
        ? parsedPort
        : cfg.easytierSocks5Port
    try {
      const lines = await api.previewOverlayYamlRules({
        ...cfg,
        easytierSocks5Port: effectivePort
      })
      if (reqId === previewSeqRef.current) {
        setPreviewRules(lines)
      }
    } catch (e) {
      if (reqId === previewSeqRef.current) {
        setErrorMsg(e instanceof Error ? e.message : String(e))
      }
    }
  }, [portText])

  const updateDraft = useCallback(
    (fn: (prev: OverlayMeshConfig) => OverlayMeshConfig, refreshPreview = false) => {
      if (!draft) return
      const next = fn(draft)
      setDraft(next)
      setDirty(true)
      setErrorMsg(null)
      if (refreshPreview) {
        void requestRulesPreview(next)
      }
    },
    [draft, requestRulesPreview]
  )

  const handleSave = async (
    overrideCfg?: OverlayMeshConfig,
    forceParsePortText = false,
    skipPublicConfirm = false
  ) => {
    if (savingRef.current) return
    const baseCfg = overrideCfg ?? draft
    if (!baseCfg) return
    const parsedPort =
      !overrideCfg || forceParsePortText ? Number(portText.trim()) : baseCfg.easytierSocks5Port
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65534) {
      setErrorMsg('EasyTier SOCKS5 监听端口必须为 1024–65534 之间的整数')
      return
    }
    if (
      !skipPublicConfirm &&
      snap?.windowsNetworkProfile === 'public' &&
      baseCfg.enabled &&
      baseCfg.mode === 'single_tun_userspace'
    ) {
      setPendingPublicConfirm({ cfg: { ...baseCfg, easytierSocks5Port: parsedPort }, forceParsePortText })
      return
    }
    const reqId = ++pollSeqRef.current
    previewSeqRef.current += 1
    savingRef.current = true
    setSaving(true)
    setErrorMsg(null)
    try {
      const payload: OverlayMeshConfig = {
        ...baseCfg,
        easytierSocks5Port: parsedPort
      }
      const next = await api.saveOverlayMeshConfig(payload)
      setCachedOverlayMesh(next)
      setSnap(next)
      setDraft(next.config)
      setPortText(String(next.config.easytierSocks5Port))
      setPreviewRules(next.injectedRulesPreview)
      setDirty(false)
      invalidateRulesRuntimeCache()
      void refreshProxies().catch(() => undefined)
      notify('ok', '异地组网配置已保存并应用')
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
    if (savingRef.current || !draft) return
    await handleSave({ ...draft, enabled }, true)
  }

  const handleToggleManaged = async (running: boolean) => {
    if (savingRef.current) return
    if (running && snap?.windowsNetworkProfile === 'public' && draft) {
      await handleSave(
        {
          ...draft,
          managedEasytierEnabled: true,
          enabled: true,
          mode: 'single_tun_userspace'
        },
        dirty
      )
      return
    }
    if (dirty && draft) {
      await handleSave(
        {
          ...draft,
          managedEasytierEnabled: running,
          ...(running ? { enabled: true, mode: 'single_tun_userspace' } : {})
        },
        true
      )
      return
    }
    const reqId = ++pollSeqRef.current
    previewSeqRef.current += 1
    savingRef.current = true
    setSaving(true)
    setErrorMsg(null)
    try {
      const next = await api.setManagedEasytierRunning(running)
      setCachedOverlayMesh(next)
      setSnap(next)
      setDraft(next.config)
      setPortText(String(next.config.easytierSocks5Port))
      setPreviewRules(next.injectedRulesPreview)
      setDirty(false)
      invalidateRulesRuntimeCache()
      void refreshProxies().catch(() => undefined)
      notify('ok', running ? '托管 EasyTier 已启动' : '托管 EasyTier 已停止')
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

  const handleAddCidr = () => {
    const val = newCidr.trim()
    if (!val) return
    if (!draft) return
    if (!val.includes('/') || /[,\r\n\0\s]/.test(val)) {
      setErrorMsg('CIDR 必须包含 /prefix 且不能包含空格或逗号（例如 10.144.144.0/24）')
      return
    }
    if (draft.virtualCidrs.some((c) => c.toLowerCase() === val.toLowerCase())) {
      setErrorMsg(`CIDR 已存在：${val}`)
      return
    }
    updateDraft((prev) => ({ ...prev, virtualCidrs: [...prev.virtualCidrs, val] }), true)
    setNewCidr('')
  }

  const handleAddDomain = () => {
    const val = newDomain.trim().toLowerCase()
    if (!val) return
    if (!draft) return
    if (!val.includes('.') || /[,\r\n\0\s]/.test(val)) {
      setErrorMsg('组网域名格式非法（示例：+.ts.net 或 +.et.net）')
      return
    }
    if (draft.meshDomains.includes(val)) {
      setErrorMsg(`组网域名已存在：${val}`)
      return
    }
    updateDraft((prev) => ({ ...prev, meshDomains: [...prev.meshDomains, val] }), true)
    setNewDomain('')
  }

  const handleAddPeer = () => {
    const val = newPeer.trim()
    if (!val) return
    if (!draft) return
    if (val.startsWith('-') || /[,\r\n\0\s]/.test(val) || !/^(tcp|udp|ws|wss|wg):\/\/.+/i.test(val)) {
      setErrorMsg('对等节点 URL 仅支持 tcp/udp/ws/wss/wg 协议，且不能以 - 开头或含空格/逗号')
      return
    }
    if (draft.easytierPeers.includes(val)) {
      setErrorMsg(`对等节点已存在：${val}`)
      return
    }
    updateDraft((prev) => ({ ...prev, easytierPeers: [...prev.easytierPeers, val] }))
    setNewPeer('')
  }

  const handlePingPeer = async (peerId: string, ip: string) => {
    const cleanIp = ip.trim()
    if (!cleanIp) {
      setErrorMsg('该节点暂无可用虚拟 IP 地址')
      return
    }
    const port = Number(pingPortText.trim())
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setErrorMsg('探测端口必须为 1–65535 之间的整数')
      return
    }
    setPingingId(peerId)
    setErrorMsg(null)
    try {
      const rtt = await api.pingOverlayPeer(cleanIp, port)
      setPingResults((prev) => ({
        ...prev,
        [peerId]: { ok: true, text: `${rtt} ms` }
      }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setPingResults((prev) => ({
        ...prev,
        [peerId]: { ok: false, text: '失败' }
      }))
      setErrorMsg(msg)
    } finally {
      setPingingId((cur) => (cur === peerId ? null : cur))
    }
  }

  const cfg = draft ?? snap?.config
  const mode: OverlayMeshMode =
    cfg?.mode === 'single_tun_userspace' ? 'single_tun_userspace' : 'external_coexist'
  const parsedPortNum = Number(portText.trim())
  const previewPort =
    Number.isInteger(parsedPortNum) && parsedPortNum >= 1024 && parsedPortNum <= 65534
      ? parsedPortNum
      : (cfg?.easytierSocks5Port ?? 17902)
  const liveCliPreview = cfg
    ? buildClientCliPreview(cfg, previewPort)
    : (snap?.cliPreview ?? '')

  const detectedNicCount =
    (snap?.detectedEasytierNics.length ?? 0) + (snap?.detectedTailscaleNics.length ?? 0)
  const firewallCmd =
    snap?.firewallLoopbackCommand ||
    [
      'netsh advfirewall firewall delete rule name="Prismline EasyTier SOCKS5 Block Non-Loopback"',
      `netsh advfirewall firewall add rule name="Prismline EasyTier SOCKS5 Block Non-Loopback" dir=in action=block protocol=TCP localport=${previewPort} remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255`,
      `netsh advfirewall firewall add rule name="Prismline EasyTier SOCKS5 Block Non-Loopback" dir=in action=block protocol=TCP localport=${previewPort} remoteip=::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff`,
      `netsh advfirewall firewall add rule name="Prismline EasyTier SOCKS5 Block Non-Loopback" dir=in action=block protocol=UDP localport=${previewPort} remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255`,
      `netsh advfirewall firewall add rule name="Prismline EasyTier SOCKS5 Block Non-Loopback" dir=in action=block protocol=UDP localport=${previewPort} remoteip=::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff`
    ].join('\n')
  const netProfileMeta = (() => {
    switch (snap?.windowsNetworkProfile) {
      case 'public':
        return { label: '公共网络（高风险）', cls: 'bg-[var(--red-bg)] text-[var(--red-ink)]' }
      case 'private':
        return { label: '专用网络', cls: 'bg-[var(--green-bg)] text-[var(--green-ink)]' }
      case 'domain':
        return { label: '域网络', cls: 'bg-[var(--brand-soft)] text-[var(--brand-text)]' }
      default:
        return { label: '未知网络', cls: 'bg-[var(--surface-2)] text-[var(--muted)]' }
    }
  })()

  return (
    <div className="space-y-4" data-testid="overlay-mesh-page">
      {/* Header & Coexistence Detection Banner */}
      <section className="sx-card p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[var(--brand-soft)] text-[var(--brand)] flex items-center justify-center shrink-0">
              <Waypoints className="w-4.5 h-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-[var(--ink)]">
                  异地组网共存（EasyTier / Tailscale）
                </h2>
                <span
                  data-testid="overlay-status-badge"
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    cfg?.enabled
                      ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                      : 'bg-[var(--surface-2)] text-[var(--muted)]'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      cfg?.enabled ? 'bg-[var(--green-ink)]' : 'bg-[var(--muted)]'
                    }`}
                  />
                  {cfg?.enabled
                    ? mode === 'single_tun_userspace'
                      ? '免网卡直通 Mode A'
                      : '外部网卡共存 Mode B'
                    : '未启用'}
                </span>
              </div>
              <p className="text-xs text-[var(--muted)] mt-0.5">
                无损探测本机 EasyTier 与 Tailscale 虚拟网卡及进程，防覆盖注入 DNS/直连规则；免网卡模式下提供 <code className="text-[11px]">{OVERLAY_OUTBOUND_NAME}</code> 出口供分流规则直连内网。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/60">
              <span className="text-xs text-[var(--ink-2)]">组网保护</span>
              <ToggleSwitch
                checked={Boolean(cfg?.enabled)}
                onChange={(v) => void handleToggleMaster(v)}
                ariaLabel="启用异地组网共存保护"
                disabled={saving || !cfg}
                testId="overlay-master-toggle"
              />
            </div>
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => void refresh(true)}
              disabled={saving}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>刷新探测</span>
            </button>
            <button
              type="button"
              className="sx-btn sx-btn-primary text-xs"
              onClick={() => void handleSave()}
              disabled={saving || !cfg}
              data-testid="overlay-save-btn"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? '保存中...' : dirty ? '保存并应用 *' : '保存并应用'}</span>
            </button>
          </div>
        </div>

        {/* Coexistence Status Strip */}
        <div
          className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5"
          data-testid="overlay-coexist-banner"
        >
          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0 h-full flex flex-col justify-between">
            <div className="text-[11px] text-[var(--muted)]">EasyTier 外部状态</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--ink)]">
              <span
                className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] ${
                  snap?.externalEasytierRunning
                    ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                    : 'bg-[var(--surface-2)] text-[var(--muted)]'
                }`}
              >
                {snap?.externalEasytierRunning ? '进程运行中' : '未运行'}
              </span>
              <span className="truncate font-mono text-[11px] text-[var(--ink-2)]">
                {snap?.detectedEasytierNics.length
                  ? snap.detectedEasytierNics.join(', ')
                  : '无虚拟网卡'}
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0 h-full flex flex-col justify-between">
            <div className="text-[11px] text-[var(--muted)]">Tailscale 外部状态</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--ink)]">
              <span
                className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] ${
                  snap?.externalTailscaleRunning
                    ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                    : 'bg-[var(--surface-2)] text-[var(--muted)]'
                }`}
              >
                {snap?.externalTailscaleRunning ? '进程运行中' : '未运行'}
              </span>
              <span className="truncate font-mono text-[11px] text-[var(--ink-2)]">
                {snap?.detectedTailscaleNics.length
                  ? snap.detectedTailscaleNics.join(', ')
                  : '无虚拟网卡'}
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0 h-full flex flex-col justify-between">
            <div className="text-[11px] text-[var(--muted)]">托管 EasyTier Sidecar</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--ink)]">
              <span
                data-testid="overlay-managed-badge"
                className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] num ${
                  snap?.managedEasytierRunning
                    ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                    : 'bg-[var(--surface-2)] text-[var(--muted)]'
                }`}
              >
                {snap?.managedEasytierRunning
                  ? `运行中 · PID ${snap.managedEasytierPid ?? '-'}`
                  : '已停止'}
              </span>
              <span className="text-[11px] text-[var(--muted)] truncate num">
                检测到 {detectedNicCount} 块组网网卡
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/45 p-3 min-w-0 h-full flex flex-col justify-between">
            <div className="text-[11px] text-[var(--muted)]">Mihomo 注入出口</div>
            <div className="mt-1 text-xs font-mono font-medium text-[var(--ink)] truncate">
              {mode === 'single_tun_userspace' ? OVERLAY_OUTBOUND_NAME : 'DIRECT（仅共存绕过）'}
            </div>
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-xs font-medium text-[var(--ink-2)]">组网共存模式</div>
          <SegmentedTabs<OverlayMeshMode>
            options={[
              {
                value: 'external_coexist',
                label: '外部网卡共存 (Mode B)',
                testId: 'overlay-mode-b'
              },
              {
                value: 'single_tun_userspace',
                label: '单 TUN 免网卡托管 (Mode A)',
                testId: 'overlay-mode-a'
              }
            ]}
            value={mode}
            onChange={(nextMode) =>
              updateDraft((prev) => ({ ...prev, mode: nextMode }), true)
            }
            size="sm"
            variant="brand"
            wrap
            ariaLabel="异地组网共存模式"
            testId="overlay-mode-tabs"
          />
        </div>

        {(errorMsg || snap?.lastError) && (
          <div
            role="alert"
            data-testid="overlay-error-alert"
            className="flex items-start gap-2 rounded-xl border border-[var(--red-ink)]/25 bg-[var(--red-bg)] px-3 py-2 text-xs text-[var(--red-ink)]"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="break-words">{errorMsg || snap?.lastError}</span>
          </div>
        )}
      </section>

      {/* Mode A: Managed EasyTier Card */}
      {mode === 'single_tun_userspace' && cfg && (
        <section className="sx-card p-4 space-y-4" data-testid="overlay-mode-a-panel">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[var(--ink)]">
                托管 EasyTier（免虚拟网卡用户态直通）
              </h3>
              <p className="text-[11px] text-[var(--muted)] mt-0.5">
                以 <code className="text-[11px]">--no-tun --socks5 &lt;port&gt;</code> 拉起本机 <code className="text-[11px]">easytier-core.exe</code>，避免双 TUN 驱动抢路由。
              </p>
            </div>
            <button
              type="button"
              className={`sx-btn text-xs ${snap?.managedEasytierRunning ? '' : 'sx-btn-primary'}`}
              onClick={() => void handleToggleManaged(!snap?.managedEasytierRunning)}
              disabled={saving}
              data-testid="overlay-managed-toggle-btn"
            >
              {snap?.managedEasytierRunning ? (
                <>
                  <Square className="w-3.5 h-3.5" />
                  <span>停止托管进程</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  <span>启动托管进程</span>
                </>
              )}
            </button>
          </div>

          <div
            data-testid="overlay-socks5-warning"
            className="flex items-start gap-2 rounded-xl border border-[var(--amber-ink)]/30 bg-[var(--amber-bg)] px-3 py-2.5 text-xs text-[var(--amber-ink)]"
          >
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="leading-relaxed">
              {snap?.socks5BindWarning ||
                '注意：easytier-core --socks5 <port> 仅接受纯端口号（不支持 ip:port），默认无鉴权监听全网卡 0.0.0.0:<port>；请在公共局域网使用 Windows 防火墙仅放行本机回环或受信任来源。'}
            </span>
          </div>

          <div
            data-testid="overlay-firewall-card"
            className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/55 p-3 space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium text-[var(--ink)]">防火墙局域网隔离建议</span>
                <span
                  data-testid="overlay-net-profile-badge"
                  className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${netProfileMeta.cls}`}
                >
                  {netProfileMeta.label}
                </span>
              </div>
              <button
                type="button"
                data-testid="overlay-copy-firewall-btn"
                className="sx-btn text-[11px] min-h-[26px] px-2.5 py-0.5"
                onClick={() => {
                  void copyTextWithFallback(firewallCmd).then((ok) => {
                    if (ok) {
                      setCopiedFirewall(true)
                      notify('ok', '已复制 Windows 防火墙阻断局域网访问命令')
                      if (copyTimerRef.current !== null) {
                        window.clearTimeout(copyTimerRef.current)
                      }
                      copyTimerRef.current = window.setTimeout(() => {
                        copyTimerRef.current = null
                        setCopiedFirewall(false)
                      }, 1600)
                    } else {
                      notify('info', '请手动复制上方防火墙命令并以管理员身份执行')
                    }
                  })
                }}
              >
                {copiedFirewall ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedFirewall ? '已复制' : '复制命令'}</span>
              </button>
            </div>
            <pre className="text-[11px] font-mono text-[var(--ink-2)] whitespace-pre-wrap break-all m-0">
              {firewallCmd}
            </pre>
            <div className="text-[10px] text-[var(--muted)]">
              在管理员终端（PowerShell / CMD）运行以上命令，可阻止 IPv4/IPv6 非回环设备连接无鉴权的 EasyTier SOCKS5 端口（仅本机回环可用）。
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label htmlFor="overlay-socks5-port" className="block text-[11px] font-medium text-[var(--ink-2)] mb-1">
                SOCKS5 纯端口号（1024–65534）
              </label>
              <input
                id="overlay-socks5-port"
                type="number"
                min={1024}
                max={65534}
                value={portText}
                onChange={(e) => {
                  setPortText(e.target.value)
                  setDirty(true)
                  setErrorMsg(null)
                }}
                className="sx-input w-full text-xs tabular-nums"
                placeholder="17902"
              />
            </div>

            <div>
              <label htmlFor="overlay-et-ipv4" className="block text-[11px] font-medium text-[var(--ink-2)] mb-1">
                虚拟 IPv4（可选）
              </label>
              <input
                id="overlay-et-ipv4"
                type="text"
                value={cfg.easytierIpv4}
                onChange={(e) =>
                  updateDraft((prev) => ({ ...prev, easytierIpv4: e.target.value }))
                }
                className="sx-input w-full text-xs font-mono"
                placeholder="10.144.144.2"
              />
            </div>

            <div>
              <label htmlFor="overlay-et-netname" className="block text-[11px] font-medium text-[var(--ink-2)] mb-1">
                网络名称（--network-name）
              </label>
              <input
                id="overlay-et-netname"
                type="text"
                value={cfg.easytierNetworkName}
                onChange={(e) =>
                  updateDraft((prev) => ({ ...prev, easytierNetworkName: e.target.value }))
                }
                className="sx-input w-full text-xs font-mono"
                placeholder="my-home-mesh"
              />
            </div>

            <div>
              <label htmlFor="overlay-et-secret" className="block text-[11px] font-medium text-[var(--ink-2)] mb-1">
                网络密钥（导出默认脱敏）
              </label>
              <div className="relative flex items-center">
                <input
                  id="overlay-et-secret"
                  type={showSecret ? 'text' : 'password'}
                  value={cfg.easytierNetworkSecret}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, easytierNetworkSecret: e.target.value }))
                  }
                  className="sx-input w-full text-xs font-mono pr-9"
                  placeholder="留空或填写共享密钥"
                />
                <button
                  type="button"
                  aria-label={showSecret ? '隐藏网络密钥' : '显示网络密钥'}
                  onClick={() => setShowSecret((v) => !v)}
                  className="absolute right-1.5 p-1 rounded-md text-[var(--muted)] hover:text-[var(--ink)] hover:bg-[var(--soft)] border-0 bg-transparent cursor-pointer"
                >
                  {showSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="overlay-et-bin" className="block text-[11px] font-medium text-[var(--ink-2)] mb-1">
                easytier-core.exe 路径（留空自动探测）
              </label>
              <input
                id="overlay-et-bin"
                type="text"
                value={cfg.easytierBinaryPath}
                onChange={(e) =>
                  updateDraft((prev) => ({ ...prev, easytierBinaryPath: e.target.value }))
                }
                className="sx-input w-full text-xs font-mono"
                placeholder={snap?.detectedEasytierBin || '自动从数据目录 bin/ 或 PATH 探测'}
              />
            </div>
          </div>

          {/* Peer URLs */}
          <div className="space-y-2">
            <label htmlFor="overlay-new-peer" className="block text-[11px] font-medium text-[var(--ink-2)]">
              EasyTier 对等节点 URL（-p）
            </label>
            <div className="flex flex-wrap gap-2">
              <input
                id="overlay-new-peer"
                type="text"
                value={newPeer}
                onChange={(e) => setNewPeer(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    handleAddPeer()
                  }
                }}
                className="sx-input flex-1 min-w-[200px] text-xs font-mono"
                placeholder="tcp://public.easytier.top:11010"
              />
              <button type="button" className="sx-btn text-xs" onClick={handleAddPeer}>
                <Plus className="w-3.5 h-3.5" />
                <span>添加节点</span>
              </button>
            </div>
            {cfg.easytierPeers.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {cfg.easytierPeers.map((peer) => (
                  <span
                    key={peer}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/70 px-2 py-1 text-[11px] font-mono text-[var(--ink-2)]"
                  >
                    <span className="truncate max-w-[280px]">{peer}</span>
                    <button
                      type="button"
                      aria-label={`移除节点 ${peer}`}
                      onClick={() =>
                        updateDraft((prev) => ({
                          ...prev,
                          easytierPeers: prev.easytierPeers.filter((x) => x !== peer)
                        }))
                      }
                      className="p-0.5 rounded hover:bg-[var(--red-bg)] hover:text-[var(--red-ink)] border-0 bg-transparent cursor-pointer text-[var(--muted)]"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Redacted CLI Preview */}
          <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/55 p-3 space-y-1">
            <div className="text-[11px] font-medium text-[var(--muted)]">
              启动命令行预览（密钥已脱敏）
            </div>
            <pre
              data-testid="overlay-cli-preview"
              className="text-[11px] font-mono text-[var(--ink)] whitespace-pre-wrap break-all m-0"
            >
              {liveCliPreview}
            </pre>
          </div>
        </section>
      )}

      {/* Virtual CIDRs, Mesh Domains & Tailscale DNS */}
      {cfg && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
          <div className="sx-card p-4 h-full flex flex-col justify-between gap-3">
            <div className="space-y-3">
            <h3 className="text-sm font-semibold text-[var(--ink)]">虚拟网段 (CIDR)</h3>
            <div className="flex gap-2">
              <label htmlFor="overlay-new-cidr" className="sr-only">
                新增虚拟网段 CIDR
              </label>
              <input
                id="overlay-new-cidr"
                type="text"
                value={newCidr}
                onChange={(e) => setNewCidr(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    handleAddCidr()
                  }
                }}
                className="sx-input flex-1 min-w-0 text-xs font-mono"
                placeholder="10.144.144.0/24 或 fd7a:115c:a1e0::/48"
              />
              <button
                type="button"
                className="sx-btn text-xs"
                onClick={handleAddCidr}
                data-testid="overlay-add-cidr-btn"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加</span>
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {cfg.virtualCidrs.map((cidr) => (
                <span
                  key={cidr}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/70 px-2 py-1 text-[11px] font-mono text-[var(--ink-2)]"
                >
                  <span>{cidr}</span>
                  <button
                    type="button"
                    aria-label={`移除网段 ${cidr}`}
                    onClick={() =>
                      updateDraft(
                        (prev) => ({
                          ...prev,
                          virtualCidrs: prev.virtualCidrs.filter((x) => x !== cidr)
                        }),
                        true
                      )
                    }
                    className="p-0.5 rounded hover:bg-[var(--red-bg)] hover:text-[var(--red-ink)] border-0 bg-transparent cursor-pointer text-[var(--muted)]"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </span>
              ))}
              {cfg.virtualCidrs.length === 0 && (
                <span className="text-xs text-[var(--muted)]">暂无自定义虚拟网段</span>
              )}
            </div>
            </div>
          </div>

          <div className="sx-card p-4 h-full flex flex-col justify-between gap-3">
            <div className="space-y-3">
            <h3 className="text-sm font-semibold text-[var(--ink)]">组网域名与 MagicDNS</h3>
            <div className="flex gap-2">
              <label htmlFor="overlay-new-domain" className="sr-only">
                新增组网域名
              </label>
              <input
                id="overlay-new-domain"
                type="text"
                value={newDomain}
                onChange={(e) => setNewDomain(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    handleAddDomain()
                  }
                }}
                className="sx-input flex-1 min-w-0 text-xs font-mono"
                placeholder="+.ts.net 或 +.et.net"
              />
              <button
                type="button"
                className="sx-btn text-xs"
                onClick={handleAddDomain}
                data-testid="overlay-add-domain-btn"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加</span>
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {cfg.meshDomains.map((dom) => (
                <span
                  key={dom}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--surface-2)]/70 px-2 py-1 text-[11px] font-mono text-[var(--ink-2)]"
                >
                  <span>{dom}</span>
                  <button
                    type="button"
                    aria-label={`移除域名 ${dom}`}
                    onClick={() =>
                      updateDraft(
                        (prev) => ({
                          ...prev,
                          meshDomains: prev.meshDomains.filter((x) => x !== dom)
                        }),
                        true
                      )
                    }
                    className="p-0.5 rounded hover:bg-[var(--red-bg)] hover:text-[var(--red-ink)] border-0 bg-transparent cursor-pointer text-[var(--muted)]"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
            </div>
            <div>
              <label htmlFor="overlay-ts-dns" className="block text-[11px] font-medium text-[var(--ink-2)] mb-1">
                Tailscale MagicDNS 服务器 IP
              </label>
              <input
                id="overlay-ts-dns"
                type="text"
                value={cfg.tailscaleDnsServer}
                onChange={(e) =>
                  updateDraft((prev) => ({ ...prev, tailscaleDnsServer: e.target.value }))
                }
                className="sx-input w-full text-xs font-mono"
                placeholder="100.100.100.100"
              />
            </div>
          </div>
        </section>
      )}

      {/* Discovered Peers Table */}
      <section className="sx-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-[var(--ink)]">
              已发现对等节点（{snap?.peers.length ?? 0}）
            </h3>
            <p className="text-[11px] text-[var(--muted)]">
              只读汇总 Tailscale 与 EasyTier 虚拟网段节点；TCP 探测仅允许 CGNAT / RFC1918 / Tailscale ULA 或已配置虚拟网段 IP。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="overlay-ping-port" className="text-[11px] text-[var(--muted)] whitespace-nowrap">
              探测端口
            </label>
            <input
              id="overlay-ping-port"
              type="number"
              min={1}
              max={65535}
              value={pingPortText}
              onChange={(e) => setPingPortText(e.target.value)}
              className="sx-input w-[84px] text-xs tabular-nums"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[560px]">
            <thead>
              <tr className="border-b border-[var(--line)] text-left text-[11px] text-[var(--muted)]">
                <th className="py-2 pr-3 font-medium">主机 / 适配器</th>
                <th className="py-2 px-3 font-medium">来源</th>
                <th className="py-2 px-3 font-medium">虚拟 IP</th>
                <th className="py-2 px-3 font-medium">链路方式</th>
                <th className="py-2 px-3 font-medium">状态</th>
                <th className="py-2 pl-3 font-medium text-right">TCP 测速</th>
              </tr>
            </thead>
            <tbody>
              {(snap?.peers ?? []).map((peer) => {
                const badge = formatProviderBadge(peer.provider)
                const pingState = pingResults[peer.id]
                return (
                  <tr
                    key={peer.id}
                    className="border-b border-[var(--line)]/70 last:border-b-0"
                  >
                    <td className="py-2 pr-3 font-medium text-[var(--ink)]">{peer.hostname}</td>
                    <td className="py-2 px-3">
                      <span className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.className}`}>
                        {badge.label}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-mono text-[var(--ink-2)]">{peer.virtualIp || '-'}</td>
                    <td className="py-2 px-3 text-[var(--muted)]">{peer.relayOrDirect}</td>
                    <td className="py-2 px-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          peer.online
                            ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                            : 'bg-[var(--surface-2)] text-[var(--muted)]'
                        }`}
                      >
                        {peer.online ? '在线' : '离线'}
                      </span>
                    </td>
                    <td className="py-2 pl-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        {pingState && (
                          <span
                            data-testid={`overlay-ping-result-${peer.id}`}
                            className={`text-[11px] tabular-nums ${
                              pingState.ok ? 'text-[var(--green-ink)]' : 'text-[var(--red-ink)]'
                            }`}
                          >
                            {pingState.text}
                          </span>
                        )}
                        <button
                          type="button"
                          className="sx-btn text-[11px] py-1 px-2"
                          disabled={pingingId === peer.id || !peer.virtualIp}
                          onClick={() => void handlePingPeer(peer.id, peer.virtualIp)}
                          data-testid={`overlay-ping-btn-${peer.id}`}
                        >
                          <Activity className="w-3 h-3" />
                          <span>{pingingId === peer.id ? '探测中' : '测速'}</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
              {(snap?.peers.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-xs text-[var(--muted)]">
                    未检测到活跃的 Tailscale 或 EasyTier 对等节点
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* YAML Rules Preview */}
      <section className="sx-card p-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[var(--ink)]">
            合成 Mihomo 共存规则预览（{previewRules.length} 条）
          </h3>
          <span className="text-[11px] text-[var(--muted)]">
            注入优先级低于环回保护规则、高于订阅规则；DNS 共存不受覆写保护清除
          </span>
        </div>
        <pre
          data-testid="overlay-yaml-preview"
          className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)]/55 p-3 text-[11px] font-mono text-[var(--ink-2)] whitespace-pre-wrap break-all max-h-[220px] overflow-y-auto m-0"
        >
          {previewRules.length > 0 ? previewRules.join('\n') : '# 当前未启用异地组网规则注入'}
        </pre>
      </section>
      <Modal
        open={pendingPublicConfirm !== null}
        title="公共网络高风险暴露确认"
        subtitle="当前 Windows 网络配置包含公共网络 (Public)"
        onClose={() => setPendingPublicConfirm(null)}
        widthClass="max-w-lg"
        footer={
          <>
            <button
              type="button"
              className="sx-btn"
              onClick={() => {
                void copyTextWithFallback(firewallCmd).then((ok) => {
                  notify(
                    ok ? 'ok' : 'info',
                    ok ? '已复制防火墙阻断命令' : '请手动复制页面中的防火墙阻断命令'
                  )
                })
              }}
            >
              <Copy className="w-3.5 h-3.5" />
              <span>复制防火墙命令</span>
            </button>
            <button
              type="button"
              className="sx-btn"
              onClick={() => setPendingPublicConfirm(null)}
            >
              取消
            </button>
            <button
              type="button"
              data-testid="overlay-confirm-public-btn"
              className="sx-btn bg-[var(--red-solid)] text-white border-transparent hover:opacity-90"
              onClick={() => {
                if (!pendingPublicConfirm) return
                const { cfg: nextCfg, forceParsePortText } = pendingPublicConfirm
                setPendingPublicConfirm(null)
                void handleSave(nextCfg, forceParsePortText, true)
              }}
            >
              我已了解风险，继续启用
            </button>
          </>
        }
      >
        <div className="space-y-2 text-xs text-[var(--ink-2)] leading-relaxed" data-testid="overlay-public-net-modal">
          <p>
            Mode A 的 <code className="font-mono">--socks5</code> 参数默认监听 <code className="font-mono">0.0.0.0:{pendingPublicConfirm?.cfg.easytierSocks5Port ?? previewPort}</code> 且无认证。在公共 Wi-Fi 或不可信局域网中可能被他人接入。
          </p>
          <p className="text-[var(--amber-ink)]">
            强烈建议先点击下方「复制防火墙命令」并在管理员终端（PowerShell / CMD）执行阻断规则，仅允许本机回环访问。
          </p>
        </div>
      </Modal>
    </div>
  )
}
