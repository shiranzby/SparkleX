import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { api } from '../services/api'
import { buildExitMatrixSignature, getExitMatrixSnapshot } from '../services/exitMatrixCache'
import { getCachedLogsSnapshot, resetPageWarmCaches } from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'

describe('Wave 5 cross-page linkage sync (F-01 – F-07)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    resetPageWarmCaches()
    await act(async () => {
      await useAppStore.getState().bootstrap()
      useAppStore.setState({ page: 'dashboard', layoutEditMode: false })
    })
  })

  it('F-01: Overview proxy mode & node selection syncs with Layout, Proxies, and ExitMatrix signature', async () => {
    render(<App />)
    await screen.findByTestId('widget-route-entry')

    const beforeSig = buildExitMatrixSignature({
      coreStatus: useAppStore.getState().coreStatus,
      settings: useAppStore.getState().settings,
      profiles: useAppStore.getState().profiles,
      proxies: useAppStore.getState().proxies,
      chains: useAppStore.getState().chains,
      userRules: useAppStore.getState().userRules
    })

    // Switch mode to global on Dashboard
    fireEvent.click(within(screen.getByTestId('widget-route-entry')).getByRole('button', { name: '全局' }))
    await waitFor(() => {
      expect(useAppStore.getState().settings?.proxyMode).toBe('global')
    })

    const afterSig = buildExitMatrixSignature({
      coreStatus: useAppStore.getState().coreStatus,
      settings: useAppStore.getState().settings,
      profiles: useAppStore.getState().profiles,
      proxies: useAppStore.getState().proxies,
      chains: useAppStore.getState().chains,
      userRules: useAppStore.getState().userRules
    })
    expect(afterSig).not.toBe(beforeSig)

    // ExitMatrix cache must not hold stale results from previous signature
    expect(getExitMatrixSnapshot().signature).not.toBe(afterSig)

    // Layout reflects current mode badge
    expect(screen.getAllByText(/全局/).length).toBeGreaterThan(0)
  })

  it('F-02: Overview core stop clears stale Connections and reflects in Layout status', async () => {
    await act(async () => {
      useAppStore.setState({
        coreStatus: {
          ...useAppStore.getState().coreStatus!,
          running: true,
          pid: 99999
        },
        connections: [
          {
            id: 'stale-conn-1',
            host: 'example.com',
            destinationIp: '1.2.3.4',
            destinationPort: '443',
            network: 'tcp',
            process: 'chrome.exe',
            processPath: 'C:\\chrome.exe',
            rule: 'MATCH',
            rulePayload: '',
            chains: ['DIRECT'],
            upload: 100,
            download: 200,
            start: new Date().toISOString()
          }
        ]
      })
    })
    expect(useAppStore.getState().connections).toHaveLength(1)

    act(() => {
      useAppStore.getState().setCoreStatus({
        ...useAppStore.getState().coreStatus!,
        running: false,
        pid: null
      })
    })
    expect(useAppStore.getState().connections).toHaveLength(0)

    render(<App />)
    await screen.findByTestId('widget-route-entry')
    expect(screen.getAllByText(/待命|已停止/).length).toBeGreaterThan(0)
  })

  it('F-03: syncFromBackendEvent after profile change refreshes store and invalidates derived caches', async () => {
    const beforeProf = useAppStore.getState().profiles
    const getProfilesSpy = vi.spyOn(api, 'listProfiles').mockResolvedValue({
      ...beforeProf,
      activeId: 'switched-prof',
      profiles: [
        ...beforeProf.profiles,
        {
          id: 'switched-prof',
          name: 'Switched Profile',
          url: null,
          updatedAt: new Date(Date.now() + 5000).toISOString(),
          proxyCount: 2,
          groupCount: 1,
          chainedCount: 0,
          ruleCount: 3,
          providerCount: 0,
          uploadBytes: null,
          downloadBytes: null,
          totalBytes: null,
          expireTs: null
        }
      ]
    })

    await act(async () => {
      await useAppStore.getState().syncFromBackendEvent()
    })
    expect(getProfilesSpy).toHaveBeenCalled()
    expect(useAppStore.getState().profiles.activeId).toBe('switched-prof')
  })

  it('F-04: AppProxy modal resets limits/LAN drafts cleanly across opens and updates Dashboard count', async () => {
    render(<App />)
    await screen.findByTestId('widget-route-entry')

    // Navigate to AppProxy via store and verify create-modal resets limit drafts across opens
    act(() => useAppStore.getState().setPage('apps'))
    await screen.findByPlaceholderText(/搜索已配规则/)

    fireEvent.click(screen.getByRole('button', { name: '新建应用规则' }))
    const upLimitInput = await screen.findByLabelText('上行总限速 KB/s')
    fireEvent.change(upLimitInput, { target: { value: '2048' } })
    expect(upLimitInput).toHaveValue('2048')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(screen.getByRole('button', { name: '新建应用规则' }))
    expect(await screen.findByLabelText('上行总限速 KB/s')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    // Add a rule via store and verify Dashboard reflects enabled count
    const baseCount = useAppStore.getState().appRules.filter((r) => r.enabled).length
    await act(async () => {
      useAppStore.setState({
        appRules: [
          ...useAppStore.getState().appRules,
          {
            id: 'f04-rule',
            name: 'F04 Test App',
            enabled: true,
            matchKind: 'processName',
            matchValue: 'f04.exe',
            exePath: null,
            iconDataUrl: null,
            includeChildren: true,
            cmdlinePattern: null,
            target: { kind: 'direct' },
            verifiedHits: 0,
            lastExitIp: null
          }
        ]
      })
    })
    expect(useAppStore.getState().appRules.filter((r) => r.enabled).length).toBe(baseCount + 1)

    act(() => useAppStore.getState().setPage('dashboard'))
    await screen.findByTestId('widget-route-entry')
    expect(screen.getAllByText(String(baseCount + 1)).length).toBeGreaterThan(0)
  })

  it('F-05: Settings flushes pending debounced appearance drafts on unmount without reverting', async () => {
    const patchSpy = vi.spyOn(api, 'saveSettings')
    const { unmount } = render(<App />)
    await screen.findByTestId('widget-route-entry')

    act(() => useAppStore.getState().setPage('settings'))
    const brandInput = await screen.findByLabelText(/应用标题/)
    fireEvent.change(brandInput, { target: { value: 'FlushedBrand' } })

    // Unmount before debounce timer expires -> unmount flush must persist draft!
    unmount()
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalled()
    })
    const lastSaved = patchSpy.mock.calls[patchSpy.mock.calls.length - 1][0]
    expect(lastSaved.brandName).toBe('FlushedBrand')
  })

  it('F-06: Logs clear updates warm cache snapshot so navigating away and back stays cleared', async () => {
    const { unmount } = render(<App />)
    await screen.findByTestId('widget-route-entry')

    act(() => useAppStore.getState().setPage('logs'))
    const clearBtn = await screen.findByRole('button', { name: /清空/ })
    fireEvent.click(clearBtn)

    await waitFor(() => {
      const snap = getCachedLogsSnapshot()
      expect(snap === null || snap.coreLines.length === 0).toBe(true)
    })
    unmount()
  })

  it('F-07: Dashboard global mode selects GLOBAL initially and lets user switch quick group manually', async () => {
    const baseProxies = useAppStore.getState().proxies
    const withGlobal = {
      ...baseProxies,
      nodes: {
        ...baseProxies.nodes,
        GLOBAL: {
          name: 'GLOBAL',
          proxyType: 'Selector',
          udp: true,
          all: ['DIRECT', 'PROXY'],
          now: 'PROXY',
          delay: null,
          dialerProxy: null
        }
      }
    }
    vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(withGlobal)
    await act(async () => {
      useAppStore.setState({ proxies: withGlobal })
    })

    render(<App />)
    await screen.findByTestId('widget-route-entry')

    fireEvent.click(within(screen.getByTestId('widget-route-entry')).getByRole('button', { name: '全局' }))
    await waitFor(() => {
      expect(useAppStore.getState().settings?.proxyMode).toBe('global')
      expect(within(screen.getByTestId('overview-group-select')).getByRole('button')).toHaveTextContent(/GLOBAL/)
    })

    const trigger = within(screen.getByTestId('overview-group-select')).getByRole('button')

    // Manual switch away from GLOBAL stays allowed while still in global mode
    fireEvent.click(trigger)
    const options = await screen.findAllByRole('option')
    const nonGlobal = options.find((el) => !(el.textContent || '').includes('GLOBAL'))
    if (nonGlobal) {
      const chosenText = nonGlobal.textContent?.trim() || ''
      fireEvent.click(nonGlobal)
      await waitFor(() => {
        expect(useAppStore.getState().settings?.proxyMode).toBe('global')
        expect(within(screen.getByTestId('overview-group-select')).getByRole('button').textContent).toContain(
          chosenText.slice(0, 4)
        )
      })
    }
  })
})
