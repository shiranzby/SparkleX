import { useEffect, useMemo, useRef } from 'react'
import { Layout } from './components/Layout'
import { AppProxyPage } from './pages/AppProxy'
import { ChainsPage } from './pages/Chains'
import { ConnectionsPage } from './pages/Connections'
import { DashboardPage } from './pages/Dashboard'
import { LinkAggregationPage } from './pages/LinkAggregation'
import { LogsPage } from './pages/Logs'
import { NodeMonitorPage } from './pages/NodeMonitor'
import { OverlayMeshPage } from './pages/OverlayMesh'
import { ProfilesPage } from './pages/Profiles'
import { ProxiesPage } from './pages/Proxies'
import { ProxyPoolPage } from './pages/ProxyPool'
import { ResourcesPage } from './pages/Resources'
import { RulesPage } from './pages/Rules'
import { SettingsPage } from './pages/Settings'
import { ToolboxPage } from './pages/Toolbox'
import { TrafficStatsPage } from './pages/TrafficStats'
import {
  buildEgressProbeSignature,
  buildExitMatrixSignature,
  warmToolboxExitMatrix
} from './services/exitMatrixCache'
import {
  warmAppPicker,
  warmBaselineAudit,
  warmDefaultTrafficStats,
  warmEgressProbe,
  warmLinkAggregation,
  warmLiveTelemetry,
  warmLogsSnapshot,
  warmNodeMonitor,
  warmOverlayMesh,
  warmProxyPool,
  warmRulesRuntime,
  warmSystemConnections,
  warmUwpLoopbackApps
} from './services/runtimeWarmCache'
import { api, isTauriEnv } from './services/api'
import { useAppStore } from './store/useAppStore'
import { setPendingDeepLinkUrl } from './utils/deepLink'

let coldStartDeepLinkPromise: Promise<string | null> | null = null

export function App() {
  const {
    page,
    loading,
    settings,
    settingsSaving,
    coreStatus,
    profiles,
    proxies,
    chains,
    userRules,
    bootstrap,
    syncFromBackendEvent,
    setPage
  } = useAppStore()

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  const exitMatrixSignature = useMemo(
    () => buildExitMatrixSignature({ coreStatus, settings, profiles, proxies, chains, userRules }),
    [coreStatus, settings, profiles, proxies, chains, userRules]
  )
  const egressProbeSignature = useMemo(
    () => buildEgressProbeSignature({ coreStatus, settings, profiles, proxies, chains, userRules }),
    [coreStatus, settings, profiles, proxies, chains, userRules]
  )
  const egressProbeSignatureRef = useRef(egressProbeSignature)
  egressProbeSignatureRef.current = egressProbeSignature

  const hasSettings = Boolean(settings)
  const activeProfileIdRef = useRef(profiles.activeId)
  activeProfileIdRef.current = profiles.activeId
  // Staggered one-time startup warm scan so every page renders immediately on first visit
  useEffect(() => {
    if (loading || !hasSettings || !isTauriEnv()) return
    const fastTimer = window.setTimeout(() => {
      void warmDefaultTrafficStats(false)
      void warmRulesRuntime(activeProfileIdRef.current, false)
      void warmSystemConnections(false)
      void warmProxyPool(false)
      void warmLinkAggregation(false)
      void warmOverlayMesh(false)
      void warmNodeMonitor(false)
      void warmLogsSnapshot(false)
    }, 120)
    const heavyTimer = window.setTimeout(() => {
      void warmAppPicker(false)
      void warmBaselineAudit(false)
      void warmLiveTelemetry(false)
      void warmUwpLoopbackApps(false)
      if (!useAppStore.getState().settingsSaving) {
        void warmEgressProbe('auto', egressProbeSignatureRef.current, false)
      }
    }, 350)
    return () => {
      window.clearTimeout(fastTimer)
      window.clearTimeout(heavyTimer)
    }
  }, [loading, hasSettings])

  useEffect(() => {
    if (loading || !hasSettings || settingsSaving || !isTauriEnv()) return
    const timer = window.setTimeout(() => {
      void warmToolboxExitMatrix(exitMatrixSignature, false)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [loading, hasSettings, settingsSaving, exitMatrixSignature])

  // Catch-up sync in case backend auto-start-core emitted before event listener attached
  useEffect(() => {
    if (loading || !hasSettings || !isTauriEnv()) return
    const snap = useAppStore.getState()
    if (snap.coreStatus?.running || !snap.profiles.activeId) return
    const timer = window.setTimeout(() => {
      void syncFromBackendEvent()
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [loading, hasSettings, syncFromBackendEvent])

  useEffect(() => {
    if (!isTauriEnv()) return
    let disposed = false
    let unlistenState: (() => void) | null = null
    let unlistenDeepLink: (() => void) | null = null
    let unlistenTrayErr: (() => void) | null = null
    let receivedWarmDeepLink = false

    void import('@tauri-apps/api/event')
      .then(async ({ listen }) => {
        if (disposed) return
        const fn1 = await listen('prismline://state-changed', () => {
          void syncFromBackendEvent()
        })
        if (disposed) {
          fn1()
          return
        }
        unlistenState = fn1
        const fn2 = await listen<string>('prismline://deep-link-import', (ev) => {
          if (typeof ev.payload === 'string' && ev.payload.trim()) {
            receivedWarmDeepLink = true
            setPendingDeepLinkUrl(ev.payload)
            void api.takePendingDeepLink(ev.payload).catch(() => null)
            setPage('profiles')
          }
        })
        if (disposed) {
          fn2()
          return
        }
        unlistenDeepLink = fn2
        const fn3 = await listen<string>('prismline://tray-error', (ev) => {
          if (typeof ev.payload === 'string' && ev.payload.trim()) {
            useAppStore.getState().notify('err', `托盘操作失败：${ev.payload}`)
          }
        })
        if (disposed) {
          fn3()
          return
        }
        unlistenTrayErr = fn3
        if (!coldStartDeepLinkPromise) {
          coldStartDeepLinkPromise = api.takePendingDeepLink().catch(() => null)
        }
        const link = await coldStartDeepLinkPromise
        if (!disposed && link && !receivedWarmDeepLink) {
          setPendingDeepLinkUrl(link)
          setPage('profiles')
        }
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      if (unlistenState) unlistenState()
      if (unlistenDeepLink) unlistenDeepLink()
      if (unlistenTrayErr) unlistenTrayErr()
    }
  }, [syncFromBackendEvent, setPage])

  if (loading) {
    return (
      <div
        role="status"
        className="h-screen w-screen flex items-center justify-center bg-[var(--bg)] text-[var(--muted)] text-sm"
      >
        正在初始化 Prismline...
      </div>
    )
  }

  return (
    <Layout>
      {page === 'dashboard' && <DashboardPage />}
      {page === 'proxies' && <ProxiesPage />}
      {page === 'node_monitor' && <NodeMonitorPage />}
      {page === 'chains' && <ChainsPage />}
      {page === 'proxy_pool' && <ProxyPoolPage />}
      {page === 'link_aggregation' && <LinkAggregationPage />}
      {page === 'overlay_mesh' && <OverlayMeshPage />}
      {page === 'apps' && <AppProxyPage />}
      {page === 'profiles' && <ProfilesPage />}
      {page === 'connections' && <ConnectionsPage />}
      {page === 'traffic' && <TrafficStatsPage />}
      {page === 'rules' && <RulesPage />}
      {page === 'resources' && <ResourcesPage />}
      {page === 'toolbox' && <ToolboxPage />}
      {page === 'logs' && <LogsPage />}
      {page === 'settings' && <SettingsPage />}
    </Layout>
  )
}

export default App
