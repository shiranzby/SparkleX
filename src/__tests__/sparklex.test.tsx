import fs from 'node:fs'
import path from 'node:path'
import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CascadeRoutePicker } from '../components/CascadeRoutePicker'
import { CSelect } from '../components/CSelect'
import { FlagText } from '../components/FlagIcon'
import { Layout } from '../components/Layout'
import { Modal } from '../components/Modal'
import { OutboundTargetPicker } from '../components/OutboundTargetPicker'
import { buildFontFamilyStack, applyFontSettingsToDocument } from '../services/fontManager'
import { api, resetMockNodeIppureCacheForTests, resetMockTrafficStatsForTests } from '../services/api'
import { App } from '../App'
import { AppProxyPage } from '../pages/AppProxy'
import { ChainsPage } from '../pages/Chains'
import { ConnectionsPage } from '../pages/Connections'
import {
  IpPureInspector,
  latLonToTileWorld,
  tileWorldToLatLon
} from '../components/IpPureInspector'
import { NodeCardLayoutStudio } from '../components/NodeCardLayoutStudio'
import { ServiceBrandIcon } from '../components/ServiceBrandIcon'
import { RangeSlider } from '../components/RangeSlider'
import { usePointerReorder } from '../hooks/usePointerReorder'
import { buildEgressProbeSignature, buildExitMatrixSignature } from '../services/exitMatrixCache'
import {
  resetRuntimeWarmCacheForTests,
  warmAppPicker,
  warmBaselineAudit,
  warmDefaultTrafficStats,
  warmEgressProbe,
  warmLiveTelemetry,
  warmLogsSnapshot,
  warmProxyPool,
  warmRulesRuntime,
  warmSystemConnections,
  setCachedProxyPool,
  getCachedProxyPool
} from '../services/runtimeWarmCache'
import {
  formatIpLocationFull,
  translateIpNetworkTags,
  translateIpNetworkType
} from '../utils/ipPureFormat'
import {
  getNodeProbeSnapshot,
  hydrateCachedNodeIppure,
  invalidateNodeProbeEntries,
  probeSingleNodeIppure,
  resetNodeProbeCacheForTests
} from '../services/nodeProbeCache'
import {
  buildCatmullRomPaths,
  DashboardPage,
  formatAiRegionLabel,
  resetEgressProbeCacheForTests
} from '../pages/Dashboard'
import {
  isInfoOnlyProxyGroup,
  orderQuickSwitchGroups,
  pickPrimaryProxyGroup
} from '../utils/proxyGroups'
import { LogsPage, sanitizeLogForIssue } from '../pages/Logs'
import { NodeMonitorPage } from '../pages/NodeMonitor'
import { ProfilesPage } from '../pages/Profiles'
import { ProxiesPage } from '../pages/Proxies'
import { ProxyPoolPage } from '../pages/ProxyPool'
import { parseRulesFromYaml, RulesPage } from '../pages/Rules'
import { SettingsPage } from '../pages/Settings'
import { resetToolboxMatrixCacheForTests, ToolboxPage } from '../pages/Toolbox'
import {
  buildRangeWindows,
  computeNiceScaleMax,
  TrafficStatsPage
} from '../pages/TrafficStats'
import { calcBchFormat, encodeQrSvgMatrix } from '../utils/qrSvg'
import { unwrapSubscriptionDeepLink } from '../utils/deepLink'
import { useAppStore } from '../store/useAppStore'
import {
  buildDeterministicAppRuleId,
  findReusableAppRule,
  getSynthesizedChainNodeNames,
  inspectRouteTargetHealth,
  resolveRouteTargetFromChains,
  validateChainRuleCandidate
} from '../utils/appRouting'
import {
  BUILTIN_SERVICE_PROBES,
  DEFAULT_DASHBOARD_PROBE_IDS,
  DEFAULT_PROXY_NODE_CARD_LAYOUT,
  DEFAULT_TOOLBOX_PROBE_IDS,
  isSafePublicHttpUrl,
  normalizeAdvancedCustomization,
  PROXY_NODE_FIELD_IDS,
  type AppProxyRule,
  type ChainedProxyRule,
  type ConnectionItem,
  type ExitIpInfo,
  type ProxiesSnapshot,
  type RouteTarget
} from '../types/sparklex'

const sampleProxies: ProxiesSnapshot = {
  coreRunning: true,
  groups: [
    {
      name: 'PROXY',
      groupType: 'Selector',
      now: 'SG-VPS',
      all: ['SG-VPS', 'HK-Edge'],
      icon: null,
      hidden: false
    },
    {
      name: 'SG-VPS',
      groupType: 'Selector',
      now: 'SG|SG-HY2',
      all: ['SG|SG-HY2', 'SG|AWS01'],
      icon: null,
      hidden: false
    }
  ],
  nodes: {
    'HK-Edge': { name: 'HK-Edge', proxyType: 'Hysteria2', now: null, all: [], delay: 90, dialerProxy: null, udp: true },
    'SG|SG-HY2': { name: 'SG|SG-HY2', proxyType: 'Hysteria2', now: null, all: [], delay: 155, dialerProxy: 'HK-Edge', udp: true },
    'SG|AWS01': { name: 'SG|AWS01', proxyType: 'VLESS', now: null, all: [], delay: 180, dialerProxy: null, udp: true }
  }
}

const sampleChains: ChainedProxyRule[] = [
  { id: 'c1', name: '港中转->SG', landingNode: 'SG|SG-HY2', dialerProxy: 'HK-Edge', enabled: true, note: '' }
]

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('SparkleX core UI & interactions', () => {
  it('CascadeRoutePicker supports selecting a proxy group first and then locking a node inside it', () => {
    const onChange = vi.fn()
    const current: RouteTarget = { kind: 'direct' }

    const { rerender } = render(
      <CascadeRoutePicker value={current} onChange={onChange} proxies={sampleProxies} chains={sampleChains} />
    )

    // Stage 1: open and pick proxy group SG-VPS
    const stage1Btn = screen.getByTestId('cascade-stage1').querySelector('button')!
    fireEvent.click(stage1Btn)
    fireEvent.click(screen.getByText('SG-VPS'))
    expect(onChange).toHaveBeenCalledWith({ kind: 'proxyGroup', group: 'SG-VPS' })

    // Rerender with selected group to expose stage 2 node picker
    rerender(
      <CascadeRoutePicker
        value={{ kind: 'proxyGroup', group: 'SG-VPS' }}
        onChange={onChange}
        proxies={sampleProxies}
        chains={sampleChains}
      />
    )

    const stage2Btn = screen.getByTestId('cascade-stage2').querySelector('button')!
    fireEvent.click(stage2Btn)
    fireEvent.click(screen.getByText('⛓ SG|SG-HY2'))
    expect(onChange).toHaveBeenCalledWith({
      kind: 'proxyNode',
      group: 'SG-VPS',
      node: 'SG|SG-HY2'
    })
  })

  it('FontManager resolves PingFang fallback, auto customFontId fallback, root font-size/weight, and systemCustom', async () => {
    const autoStack = buildFontFamilyStack(
      { preference: 'auto', customFontId: null, fontSize: 14, fontWeight: 400, clearTypeSharp: true },
      { pingfangInstalled: false, systemFonts: [], customFonts: [] }
    )
    expect(autoStack).toContain('HarmonyOS Sans SC Builtin')
    expect(autoStack.indexOf('HarmonyOS Sans SC Builtin')).toBeLessThan(autoStack.indexOf('MiSans'))

    // In 'auto' mode with customFontId=null, fallback uses imported customFonts[0]
    const autoCustomStack = await applyFontSettingsToDocument(
      { preference: 'auto', customFontId: null, fontSize: 16, fontWeight: 500, clearTypeSharp: true },
      {
        pingfangInstalled: false,
        systemFonts: [],
        customFonts: [
          {
            id: 'f-reg',
            displayName: 'PingFangSC-Regular',
            familyName: 'SparkleX-PingFang-Regular-w400',
            fileName: 'f-reg.ttf',
            format: 'truetype',
            weight: 400,
            sizeBytes: 1000,
            importedAt: '2026-12-17'
          },
          {
            id: 'f-med',
            displayName: 'PingFangSC-Medium',
            familyName: 'SparkleX-PingFang-Medium-w500',
            fileName: 'f-med.ttf',
            format: 'truetype',
            weight: 500,
            sizeBytes: 1000,
            importedAt: '2026-12-17'
          }
        ]
      },
      async () => 'data:font/ttf;base64,AAAA'
    )
    expect(autoCustomStack).toContain('SparkleX-PingFang-Regular-w400')
    expect(document.documentElement.style.getPropertyValue('--app-font-size')).toBe('16px')
    expect(document.documentElement.style.getPropertyValue('--app-font-weight')).toBe('500')
    expect(document.documentElement.dataset.fontSharp).toBe('1')

    const sysStack = buildFontFamilyStack(
      {
        preference: 'systemCustom',
        customFontId: null,
        systemFontFamily: 'MiSans',
        fontSize: 14,
        fontWeight: 400,
        clearTypeSharp: true
      },
      null
    )
    expect(sysStack.startsWith('"MiSans"')).toBe(true)
  })

  it('App renders without native <select> elements and allows switching to Proxies & Settings', async () => {
    render(<App />)
    await waitFor(() => expect(screen.queryByText('正在初始化 Prismline...')).not.toBeInTheDocument())

    expect(document.querySelectorAll('select').length).toBe(0)

    fireEvent.click(screen.getByText('设置'))
    expect(await screen.findByText('导入字体文件')).toBeInTheDocument()
    expect(screen.queryByText('简洁模式')).not.toBeInTheDocument()
    expect(screen.queryByText('高级模式')).not.toBeInTheDocument()
    expect(document.querySelectorAll('select, input[type="checkbox"], input[type="range"]').length).toBe(0)
  })

  it('SettingsPage debounces text/port edits, commits on blur, and validates 1024-65535 and mutual exclusion', async () => {
    await useAppStore.getState().bootstrap()
    const saveSpy = vi.spyOn(api, 'saveSettings')

    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<SettingsPage />)

    // Verify "全部设置" tab & removed font clutter are gone
    expect(screen.queryByRole('tab', { name: '全部设置' })).not.toBeInTheDocument()
    expect(screen.queryByText(/字体优先级策略/)).not.toBeInTheDocument()
    expect(screen.queryByText(/ClearType 锐利字效/)).not.toBeInTheDocument()

    const brandInput = screen.getByLabelText(/应用标题/) as HTMLInputElement

    // 1. Text input debounces rapid keystrokes and commits once after delay (appearance tab)
    fireEvent.focus(brandInput)
    fireEvent.change(brandInput, { target: { value: 'S' } })
    fireEvent.change(brandInput, { target: { value: 'SparkX' } })
    expect(saveSpy).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1))
    expect(saveSpy.mock.calls[0][0].brandName).toBe('SparkX')
    // Blurring unchanged committed value must not double-save
    fireEvent.blur(brandInput)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(saveSpy).toHaveBeenCalledTimes(1)

    // Switch to "代理与内核" tab where port inputs live
    saveSpy.mockClear()
    fireEvent.click(screen.getByRole('tab', { name: /代理与内核/ }))
    const mixedInput = screen.getByLabelText(/Mixed 代理端口/) as HTMLInputElement

    // 2. Rejects out-of-range port (< 1024) and does not call saveSettings
    fireEvent.focus(mixedInput)
    fireEvent.change(mixedInput, { target: { value: '80' } })
    expect(screen.getByText('端口必须在 1024 - 65535 之间')).toBeInTheDocument()
    fireEvent.blur(mixedInput)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(saveSpy).not.toHaveBeenCalled()

    // 3. Rejects port > 65535
    fireEvent.focus(mixedInput)
    fireEvent.change(mixedInput, { target: { value: '70000' } })
    expect(screen.getByText('端口必须在 1024 - 65535 之间')).toBeInTheDocument()
    fireEvent.blur(mixedInput)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(saveSpy).not.toHaveBeenCalled()

    // 4. Rejects mixedPort === controllerPort (mutual exclusion)
    fireEvent.focus(mixedInput)
    fireEvent.change(mixedInput, { target: { value: '17897' } })
    expect(screen.getAllByText('Mixed 代理端口与外部控制器端口不能相同').length).toBeGreaterThan(0)
    fireEvent.blur(mixedInput)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(saveSpy).not.toHaveBeenCalled()

    // 5. Rapid keystrokes debounce and commit once on blur without firing intermediate ports
    fireEvent.focus(mixedInput)
    for (const draft of ['1', '18', '188', '1888', '18888']) {
      fireEvent.change(mixedInput, { target: { value: draft } })
    }
    expect(saveSpy).not.toHaveBeenCalled()
    fireEvent.blur(mixedInput)
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1))
    expect(saveSpy.mock.calls[0][0].mixedPort).toBe(18888)
  })

  it('LogsPage renders core logs, filters by keyword, and supports auto-refresh toggle', async () => {
    let callCount = 0
    const getLogsSpy = vi.spyOn(api, 'getCoreLogs').mockImplementation(async () => {
      callCount += 1
      if (callCount === 1) {
        return [
          'time="2026-12-17T04:00:00+08:00" level=info msg="Mihomo controller ready"',
          'time="2026-12-17T04:00:01+08:00" level=error msg="Proxy dial timeout"'
        ]
      }
      return [
        'time="2026-12-17T04:00:00+08:00" level=info msg="Mihomo controller ready"',
        'time="2026-12-17T04:00:01+08:00" level=error msg="Proxy dial timeout"',
        'time="2026-12-17T04:00:02+08:00" level=info msg="Selected node SG-Landing"'
      ]
    })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<LogsPage />)

    expect(await screen.findByText(/Mihomo controller ready/)).toBeInTheDocument()
    expect(screen.getByText(/Proxy dial timeout/)).toBeInTheDocument()

    // Keyword filter
    const filterInput = screen.getByPlaceholderText('过滤日志关键字...')
    fireEvent.change(filterInput, { target: { value: 'timeout' } })
    expect(screen.queryByText(/Mihomo controller ready/)).not.toBeInTheDocument()
    expect(screen.getByText(/Proxy dial timeout/)).toBeInTheDocument()

    // Clear keyword
    fireEvent.click(screen.getByLabelText('清空过滤关键字'))
    expect(screen.getByText(/Mihomo controller ready/)).toBeInTheDocument()

    // Auto-refresh polls and displays new line
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600)
    })
    expect(await screen.findByText(/Selected node SG-Landing/)).toBeInTheDocument()
    const countAfterPoll = getLogsSpy.mock.calls.length

    // Pause auto-refresh stops further polling
    fireEvent.click(screen.getByText('自动刷新中'))
    expect(screen.getByText('自动刷新已暂停')).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3200)
    })
    expect(getLogsSpy.mock.calls.length).toBe(countAfterPoll)
  })

  it('SettingsPage reverts failed drafts on backend rejection and rejects non-ASCII controllerSecret inline', async () => {
    await useAppStore.getState().bootstrap()
    const before = useAppStore.getState().settings!
    const origMixed = before.mixedPort
    const origCtrl = before.controllerPort

    const saveSpy = vi
      .spyOn(api, 'saveSettings')
      .mockRejectedValueOnce(new Error('端口已被占用'))

    render(<SettingsPage />)
    fireEvent.click(screen.getByRole('tab', { name: /代理与内核/ }))
    const mixedInput = screen.getByLabelText(/Mixed 代理端口/) as HTMLInputElement
    const ctrlInput = screen.getByLabelText(/外部控制器端口/) as HTMLInputElement
    const secretInput = screen.getByLabelText(/控制器密钥/) as HTMLInputElement

    // Non-ASCII secret shows inline error and does not call saveSettings
    fireEvent.focus(secretInput)
    fireEvent.change(secretInput, { target: { value: '中文密码' } })
    expect(screen.getByText('控制器密钥仅允许英文、数字与 ASCII 可见符号')).toBeInTheDocument()
    fireEvent.blur(secretInput)
    expect(saveSpy).not.toHaveBeenCalled()
    fireEvent.change(secretInput, { target: { value: '' } })

    // Failed mixedPort commit reverts draft back to committed value so next edit won't re-submit failed port
    fireEvent.focus(mixedInput)
    fireEvent.change(mixedInput, { target: { value: '19001' } })
    fireEvent.blur(mixedInput)

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mixedInput.value).toBe(String(origMixed)))

    // Next edit on controllerPort submits original mixedPort, NOT failed 19001
    const nextCtrl = origCtrl === 19002 ? 19003 : 19002
    fireEvent.focus(ctrlInput)
    fireEvent.change(ctrlInput, { target: { value: String(nextCtrl) } })
    fireEvent.blur(ctrlInput)

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2))
    expect(saveSpy.mock.calls[1][0].mixedPort).toBe(origMixed)
    expect(saveSpy.mock.calls[1][0].controllerPort).toBe(nextCtrl)
  })

  it('ProxiesPage handleTestGroup uses Promise.allSettled so one node error does not skip refreshProxies', async () => {
    useAppStore.setState({
      proxies: {
        coreRunning: true,
        groups: [
          {
            name: 'PROXY',
            groupType: 'Selector',
            now: 'Node-OK',
            all: ['Node-OK', 'Node-Timeout', 'DIRECT'],
            icon: null,
            hidden: false
          }
        ],
        nodes: {
          'Node-OK': { name: 'Node-OK', proxyType: 'VLESS', now: null, all: [], delay: null, dialerProxy: null, udp: true },
          'Node-Timeout': { name: 'Node-Timeout', proxyType: 'SS', now: null, all: [], delay: null, dialerProxy: null, udp: true },
          DIRECT: { name: 'DIRECT', proxyType: 'Direct', now: null, all: [], delay: 1, dialerProxy: null, udp: true }
        }
      }
    })

    const delaySpy = vi.spyOn(api, 'testProxyDelay').mockImplementation(async (name) => {
      if (name === 'Node-Timeout') throw new Error('测速失败 (HTTP 504): Timeout')
      return 110
    })
    const refreshSpy = vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue({
      coreRunning: true,
      groups: [
        {
          name: 'PROXY',
          groupType: 'Selector',
          now: 'Node-OK',
          all: ['Node-OK', 'Node-Timeout', 'DIRECT'],
          icon: null,
          hidden: false
        }
      ],
      nodes: {
        'Node-OK': { name: 'Node-OK', proxyType: 'VLESS', now: null, all: [], delay: 110, dialerProxy: null, udp: true },
        'Node-Timeout': { name: 'Node-Timeout', proxyType: 'SS', now: null, all: [], delay: null, dialerProxy: null, udp: true },
        DIRECT: { name: 'DIRECT', proxyType: 'Direct', now: null, all: [], delay: 1, dialerProxy: null, udp: true }
      }
    })

    // Provide VirtuosoMockContext or mock bounding rect so GroupedVirtuoso renders group header in jsdom
    const { VirtuosoMockContext } = await import('react-virtuoso')
    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 80 }}>
        <ProxiesPage />
      </VirtuosoMockContext.Provider>
    )

    const testGroupBtn = await screen.findByTitle('整组测速')
    fireEvent.click(testGroupBtn)

    await waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1))
    expect(delaySpy).toHaveBeenCalledWith('Node-OK')
    expect(delaySpy).toHaveBeenCalledWith('Node-Timeout')
    expect(delaySpy).not.toHaveBeenCalledWith('DIRECT')
    expect(useAppStore.getState().proxies.nodes['Node-OK'].delay).toBe(110)
  })

  it('ProfilesPage renders subscription traffic/expiry quota and surfaces async update/delete errors via Toast', async () => {
    await useAppStore.getState().bootstrap()
    const notifySpy = vi.spyOn(useAppStore.getState(), 'notify')
    vi.spyOn(api, 'updateProfileUrl').mockRejectedValueOnce(new Error('订阅服务器 502'))
    vi.spyOn(api, 'deleteProfile').mockRejectedValueOnce(new Error('删除失败：文件被占用'))

    render(<ProfilesPage />)

    // Renders formatted GB traffic quota from mock profile
    expect(screen.getByText(/流量 54\.00 GB \/ 200\.00 GB/)).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText(/^更新订阅 /))
    await waitFor(() => expect(notifySpy).toHaveBeenCalledWith('err', expect.stringContaining('订阅服务器 502')))

    fireEvent.click(screen.getByLabelText(/删除订阅/))
    fireEvent.click(await screen.findByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(notifySpy).toHaveBeenCalledWith('err', expect.stringContaining('删除失败')))
  })

  it('RulesPage parses quoted/complex rules with js-yaml and renders >300 rules without truncation or native checkboxes', async () => {
    const lines = [
      'rules:',
      '  - "PROCESS-NAME,chrome.exe,PROXY"',
      '  - "DOMAIN-SUFFIX,quoted.example.com,PROXY"',
      '  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve'
    ]
    for (let i = 4; i <= 450; i += 1) {
      lines.push(`  - DOMAIN,rule-${i}.example.com,PROXY`)
    }
    const yaml450 = lines.join('\n')
    expect(parseRulesFromYaml(yaml450).length).toBe(450)

    vi.spyOn(api, 'getRuntimeYaml').mockResolvedValue(yaml450)
    const { VirtuosoMockContext } = await import('react-virtuoso')

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 20000, itemHeight: 40 }}>
        <RulesPage />
      </VirtuosoMockContext.Provider>
    )

    expect(await screen.findByText('共 450 / 450 条')).toBeInTheDocument()
    expect(await screen.findByText('quoted.example.com')).toBeInTheDocument()
    expect(await screen.findByText('rule-450.example.com')).toBeInTheDocument()
    expect(document.querySelectorAll('input[type="checkbox"]').length).toBe(0)
  })

  it('ConnectionsPage generates collision-free IDs for Chinese & multi-path processes, resolves multi-hop chains, reuses rules, and kicks connections', async () => {
    const idWechat = buildDeterministicAppRuleId('微信.exe', null)
    const idMeeting = buildDeterministicAppRuleId('腾讯会议.exe', null)
    const idDing = buildDeterministicAppRuleId('钉钉', null)
    expect(idWechat).toMatch(/^app-[a-z0-9-]+$/)
    expect(new Set([idWechat, idMeeting, idDing]).size).toBe(3)

    const idNodeA = buildDeterministicAppRuleId('node.exe', 'D:\\Work\\node.exe')
    const idNodeB = buildDeterministicAppRuleId('node.exe', 'C:\\Other\\node.exe')
    expect(idNodeA).not.toBe(idNodeB)
    expect(buildDeterministicAppRuleId('node.exe', 'd:/work/node.exe')).toBe(idNodeA)

    // Multi-hop chains resolution (both Mihomo leaf->root, root->leaf, dialer-proxy hop, and standalone chain)
    expect(
      resolveRouteTargetFromChains(['SG|SG-HY2', 'SG-VPS', 'PROXY'], sampleProxies, sampleChains)
    ).toEqual({ kind: 'proxyNode', group: 'SG-VPS', node: 'SG|SG-HY2' })

    expect(
      resolveRouteTargetFromChains(['PROXY', 'SG-VPS', 'SG|SG-HY2'], sampleProxies, sampleChains)
    ).toEqual({ kind: 'proxyNode', group: 'SG-VPS', node: 'SG|SG-HY2' })

    expect(
      resolveRouteTargetFromChains(
        ['HK-Edge', 'SG|SG-HY2', 'SG-VPS', 'PROXY'],
        sampleProxies,
        sampleChains
      )
    ).toEqual({ kind: 'proxyNode', group: 'SG-VPS', node: 'SG|SG-HY2' })

    expect(
      resolveRouteTargetFromChains(['HK-Edge', '港中转->SG'], sampleProxies, sampleChains)
    ).toEqual({ kind: 'chainedProxy', chainId: 'c1' })

    const mockConns: ConnectionItem[] = [
      {
        id: 'conn-wechat',
        host: 'wx.qq.com',
        destinationIp: '101.226.1.1',
        destinationPort: '443',
        network: 'tcp',
        process: '微信.exe',
        processPath: '',
        rule: 'MATCH',
        rulePayload: '',
        chains: ['HK-Edge', 'SG|SG-HY2', 'SG-VPS', 'PROXY'],
        upload: 512,
        download: 2048,
        start: '2026-12-17T05:00:00Z'
      },
      {
        id: 'conn-node-work',
        host: 'api.openai.com',
        destinationIp: '104.18.1.1',
        destinationPort: '443',
        network: 'tcp',
        process: 'node.exe',
        processPath: 'D:\\Work\\node.exe',
        rule: 'MATCH',
        rulePayload: '',
        chains: ['DIRECT'],
        upload: 1024,
        download: 4096,
        start: '2026-12-17T05:00:00Z'
      }
    ]

    let savedRules: AppProxyRule[] = []
    vi.spyOn(api, 'getConnections').mockImplementation(async () => structuredClone(mockConns))
    vi.spyOn(api, 'listAppRules').mockImplementation(async () => structuredClone(savedRules))
    vi.spyOn(api, 'listChains').mockResolvedValue(sampleChains)
    const saveRuleSpy = vi.spyOn(api, 'saveAppRule').mockImplementation(async (rule) => {
      const idx = savedRules.findIndex((r) => r.id === rule.id)
      if (idx >= 0) savedRules[idx] = rule
      else savedRules.push(rule)
      return structuredClone(savedRules)
    })
    const kickSpy = vi
      .spyOn(api, 'closeProcessConnections')
      .mockResolvedValue({ matched: 1, closed: 1 })

    useAppStore.setState({
      proxies: sampleProxies,
      chains: sampleChains,
      appRules: [],
      connections: mockConns
    })

    render(<ConnectionsPage />)

    // 1. Pin node on multi-hop Chinese process connection -> resolves SG-VPS -> SG|SG-HY2 and kicks process connections
    const pinBtn = await screen.findByText('锁定当前节点')
    fireEvent.click(pinBtn)

    await waitFor(() => expect(saveRuleSpy).toHaveBeenCalledTimes(1))
    expect(saveRuleSpy.mock.calls[0][0]).toMatchObject({
      id: idWechat,
      matchValue: '微信.exe',
      target: { kind: 'proxyNode', group: 'SG-VPS', node: 'SG|SG-HY2' }
    })
    expect(kickSpy).toHaveBeenCalledWith('微信.exe', null)
    expect(await screen.findByText(/已配规则：锁定节点 · SG\|SG-HY2（SG-VPS）/)).toBeInTheDocument()

    // Simulate accumulated hit on the saved rule, refresh store, then switch 微信.exe to Direct -> reuses same rule ID & preserves hits
    savedRules[0] = { ...savedRules[0], verifiedHits: 7 }
    await act(async () => {
      await useAppStore.getState().refreshRulesAndChains()
    })

    const directBtns = screen.getAllByText('直连此应用')
    fireEvent.click(directBtns[0])
    await waitFor(() => expect(saveRuleSpy).toHaveBeenCalledTimes(2))
    expect(saveRuleSpy.mock.calls[1][0].id).toBe(idWechat)
    expect(saveRuleSpy.mock.calls[1][0].verifiedHits).toBe(7)
    expect(saveRuleSpy.mock.calls[1][0].target).toEqual({ kind: 'direct' })
    expect(await screen.findByText(/已配规则：直连 \(DIRECT\) · 命中 7/)).toBeInTheDocument()

    // 2. Cascade picker modal on D:\Work\node.exe -> saves path-scoped rule ID and kicks exact exePath
    const cascadeBtns = screen.getAllByText('级联指定')
    fireEvent.click(cascadeBtns[1])
    expect(await screen.findByText('级联指定应用出口')).toBeInTheDocument()

    const stage1Btn = screen.getByTestId('cascade-stage1').querySelector('button')!
    fireEvent.click(stage1Btn)
    fireEvent.click(screen.getByText('⛓ 港中转->SG'))

    fireEvent.click(screen.getByText('保存规则并踢断旧连接'))
    await waitFor(() => expect(saveRuleSpy).toHaveBeenCalledTimes(3))
    expect(saveRuleSpy.mock.calls[2][0]).toMatchObject({
      id: idNodeA,
      exePath: 'D:\\Work\\node.exe',
      target: { kind: 'chainedProxy', chainId: 'c1' }
    })
    expect(kickSpy).toHaveBeenCalledWith('node.exe', 'D:\\Work\\node.exe')

    // Reusable matcher isolates D:\Work\node.exe from C:\Other\node.exe
    expect(findReusableAppRule(savedRules, 'node.exe', 'C:\\Other\\node.exe')).toBeNull()
  })

  it('AppProxyPage preserves rule fields on edit, highlights running procs by exact pid, warns in RuleInject mode, and handles drag-drop .lnk/.exe', async () => {
    await useAppStore.getState().bootstrap()

    const existingRule: AppProxyRule = {
      id: 'app-existing-1',
      name: 'Codex Runner',
      enabled: false,
      matchKind: 'exePath',
      matchValue: 'node.exe',
      exePath: 'C:\\Program Files\\nodejs\\node.exe',
      iconDataUrl: 'data:image/png;base64,EXISTINGICON',
      includeChildren: true,
      cmdlinePattern: 'codex-mcp',
      target: { kind: 'proxyNode', group: 'SG-VPS', node: 'SG|SG-HY2' },
      verifiedHits: 42,
      lastExitIp: '203.0.113.50'
    }

    let dragCallback: ((ev: { type: 'enter' | 'over' | 'drop' | 'leave'; paths?: string[] }) => void) | null = null
    vi.spyOn(api, 'subscribeDragDrop').mockImplementation(async (cb) => {
      dragCallback = cb as typeof dragCallback
      return () => {}
    })
    vi.spyOn(api, 'resolveShortcut').mockResolvedValue('C:\\Apps\\Telegram\\Telegram.exe')
    vi.spyOn(api, 'extractAppIcon').mockResolvedValue('data:image/png;base64,DROPPEDICON')
    vi.spyOn(api, 'scanInstalledApps').mockResolvedValue([
      {
        id: 'msix-nanazip',
        name: 'NanaZip',
        exePath: 'C:\\Program Files\\WindowsApps\\NanaZip\\NanaZip.Modern.exe',
        source: 'MSIX',
        publisher: 'MouriNaruto',
        iconDataUrl: 'data:image/png;base64,NANAZIPICON'
      }
    ])
    vi.spyOn(api, 'scanRunningProcesses').mockResolvedValue([
      {
        pid: 4096,
        name: 'node.exe',
        exePath: 'C:\\Program Files\\nodejs\\node.exe',
        cmdline: 'node.exe codex-mcp'
      },
      {
        pid: 9001,
        name: 'node.exe',
        exePath: 'D:\\Projects\\node.exe',
        cmdline: 'node.exe vite-dev'
      }
    ])

    let rulesStore: AppProxyRule[] = [existingRule]
    const saveSpy = vi.spyOn(api, 'saveAppRule').mockImplementation(async (rule) => {
      const idx = rulesStore.findIndex((r) => r.id === rule.id)
      if (idx >= 0) rulesStore[idx] = rule
      else rulesStore.push(rule)
      return structuredClone(rulesStore)
    })
    vi.spyOn(api, 'listAppRules').mockImplementation(async () => structuredClone(rulesStore))

    useAppStore.setState({
      settings: { ...useAppStore.getState().settings!, engineMode: 'ruleInject' },
      appRules: [existingRule],
      proxies: sampleProxies,
      chains: sampleChains
    })

    render(<AppProxyPage />)

    // 1. Saved list displays real icon, verifiedHits, and lastExitIp
    expect(screen.getByText('命中 42 次')).toBeInTheDocument()
    expect(screen.getByText(/203\.0\.113\.50/)).toBeInTheDocument()
    const imgs = document.querySelectorAll('img')
    expect(Array.from(imgs).some((img) => img.getAttribute('src') === 'data:image/png;base64,EXISTINGICON')).toBe(true)

    // 2. Editing preserves enabled=false, iconDataUrl, verifiedHits=42, lastExitIp='203.0.113.50' and shows RuleInject hint
    fireEvent.click(screen.getByTitle('编辑规则'))
    const boundaryHint = await screen.findByTestId('rule-inject-boundary-hint')
    expect(boundaryHint).toHaveTextContent('命令行过滤（codex-mcp）')
    expect(boundaryHint).toHaveTextContent('子进程继承')
    expect(boundaryHint).toHaveTextContent('RuleInject')

    const nameInput = screen.getByPlaceholderText('例如：Google Antigravity') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: 'Codex Runner Edited' } })
    fireEvent.click(screen.getByText('保存并热重载'))

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1))
    expect(saveSpy.mock.calls[0][0]).toMatchObject({
      id: 'app-existing-1',
      name: 'Codex Runner Edited',
      enabled: false,
      iconDataUrl: 'data:image/png;base64,EXISTINGICON',
      verifiedHits: 42,
      lastExitIp: '203.0.113.50'
    })

    // 3. Running process list highlights ONLY exact selected PID when multiple same-name processes exist
    fireEvent.click(screen.getByText('新建应用规则'))
    expect(await screen.findByText('商店应用')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /运行中进程 \(/ }))
    const proc4096 = (await screen.findByText(/PID 4096/)).closest('button')!
    const proc9001 = screen.getByText(/PID 9001/).closest('button')!
    fireEvent.click(proc4096)

    expect(proc4096).toHaveAttribute('data-selected', 'true')
    expect(proc9001).toHaveAttribute('data-selected', 'false')

    // 4. Tauri onDragDropEvent populates form from dropped .lnk file and extracts icon
    expect(dragCallback).not.toBeNull()
    await act(async () => {
      dragCallback?.({ type: 'drop', paths: ['C:\\Users\\Demo\\Desktop\\Telegram.lnk'] })
    })

    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText('可选，留空则按进程名匹配') as HTMLInputElement).value
      ).toBe('C:\\Apps\\Telegram\\Telegram.exe')
    )
    expect((screen.getByPlaceholderText('例如：Antigravity.exe') as HTMLInputElement).value).toBe(
      'Telegram.exe'
    )
    const droppedImgs = Array.from(document.querySelectorAll('img')).map((img) =>
      img.getAttribute('src')
    )
    expect(droppedImgs).toContain('data:image/png;base64,DROPPEDICON')
  })

  it('CSelect portals menu outside overflow-hidden containers and supports keyboard navigation', async () => {
    const onChange = vi.fn()
    const parentEscSpy = vi.fn()
    const opts = [
      { value: 'a', label: 'Alpha', badge: '1' },
      { value: 'b', label: 'Beta', badge: '2' },
      { value: 'c', label: 'Gamma', badge: '3' }
    ]

    render(
      <div onKeyDown={(e) => e.key === 'Escape' && parentEscSpy()}>
        <div className="overflow-hidden" data-testid="clipped-box">
          <CSelect value="a" options={opts} onChange={onChange} ariaLabel="测试选择器" />
        </div>
      </div>
    )

    const trigger = screen.getByRole('button', { name: '测试选择器' })
    trigger.focus()

    // Open via ArrowDown -> menu renders in document.body outside clipped-box without bottom pixel lock
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const listbox = await screen.findByRole('listbox')
    expect(screen.getByTestId('clipped-box')).not.toContainElement(listbox)
    expect(listbox.getAttribute('data-flipped')).toBe('false')
    expect(['', 'auto']).toContain(listbox.style.bottom)
    expect(listbox.style.top).toMatch(/^\d+(\.\d+)?px$/)

    // Move highlight to Beta via ArrowDown and select via Enter
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const options = screen.getAllByRole('option')
    expect(options[1]).toHaveAttribute('data-highlighted', 'true')
    fireEvent.keyDown(trigger, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('b')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    // Open via Space and close via Escape without bubbling Escape to parent dialog
    fireEvent.keyDown(trigger, { key: ' ' })
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(parentEscSpy).not.toHaveBeenCalled()

    // When trigger sits near bottom of viewport, menu flips upward and releases `top`
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 730,
      bottom: 766,
      left: 40,
      right: 260,
      width: 220,
      height: 36,
      x: 40,
      y: 730,
      toJSON: () => ({})
    } as DOMRect)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const flippedMenu = await screen.findByRole('listbox')
    expect(flippedMenu).toHaveAttribute('data-flipped', 'true')
    expect(['', 'auto']).toContain(flippedMenu.style.top)
    expect(flippedMenu.style.bottom).toMatch(/^\d+px$/)
    fireEvent.keyDown(trigger, { key: 'Escape' })
  })

  it('CascadeRoutePicker detects invalid group/node/chain targets including cross-group removed nodes and provides one-click repair', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <CascadeRoutePicker
        value={{ kind: 'proxyNode', group: 'SG-VPS', node: 'DELETED-NODE' }}
        onChange={onChange}
        proxies={sampleProxies}
        chains={sampleChains}
      />
    )

    const alert1 = screen.getByTestId('cascade-invalid-alert')
    expect(alert1).toHaveTextContent('DELETED-NODE')
    fireEvent.click(screen.getByRole('button', { name: /一键修复/ }))
    expect(onChange).toHaveBeenCalledWith({ kind: 'proxyGroup', group: 'SG-VPS' })

    // Node removed from target group SG-VPS but still present in another group (proxies.nodes) MUST trigger invalid alert
    onChange.mockClear()
    rerender(
      <CascadeRoutePicker
        value={{ kind: 'proxyNode', group: 'SG-VPS', node: 'HK-Edge' }}
        onChange={onChange}
        proxies={sampleProxies}
        chains={sampleChains}
      />
    )
    const crossGroupAlert = screen.getByTestId('cascade-invalid-alert')
    expect(crossGroupAlert).toHaveTextContent('HK-Edge')
    expect(crossGroupAlert).toHaveTextContent('SG-VPS')
    fireEvent.click(screen.getByRole('button', { name: /一键修复/ }))
    expect(onChange).toHaveBeenCalledWith({ kind: 'proxyGroup', group: 'SG-VPS' })

    onChange.mockClear()
    rerender(
      <CascadeRoutePicker
        value={{ kind: 'proxyGroup', group: 'MISSING-GROUP' }}
        onChange={onChange}
        proxies={sampleProxies}
        chains={sampleChains}
      />
    )
    expect(screen.getByTestId('cascade-invalid-alert')).toHaveTextContent('MISSING-GROUP')
    fireEvent.click(screen.getByRole('button', { name: /一键修复/ }))
    expect(onChange).toHaveBeenCalledWith({ kind: 'proxyGroup', group: 'PROXY' })
  })

  it('ProxiesPage validates dialer-proxy cycles, preserves open state after async load, avoids search space collapse, tests >20 nodes, and edits/toggles chains', async () => {
    // 1. Cycle detection unit checks
    expect(
      validateChainRuleCandidate(
        { name: 'LoopSelf', landingNode: 'SG|SG-HY2', dialerProxy: 'LoopSelf', enabled: true },
        sampleChains,
        sampleProxies
      )
    ).toContain('自循环')
    expect(
      validateChainRuleCandidate(
        { name: 'LoopGroup', landingNode: 'SG|SG-HY2', dialerProxy: '⛓ 链式代理', enabled: true },
        sampleChains,
        sampleProxies
      )
    ).toContain('环路')
    expect(
      validateChainRuleCandidate(
        { name: 'ValidChain', landingNode: 'SG|AWS01', dialerProxy: 'HK-Edge', enabled: true },
        sampleChains,
        sampleProxies
      )
    ).toBeNull()

    // Editing an already-synthesized chain Chain-1 -> Chain-2 when Chain-2 -> Chain-1 must catch the 2-hop cycle
    const twoChains: ChainedProxyRule[] = [
      { id: 'c1', name: 'Chain-1', landingNode: 'SG|AWS01', dialerProxy: 'HK-Edge', enabled: true, note: '' },
      { id: 'c2', name: 'Chain-2', landingNode: 'SG|AWS01', dialerProxy: 'Chain-1', enabled: true, note: '' }
    ]
    const runtimeWithTwoChains: ProxiesSnapshot = {
      coreRunning: true,
      groups: [
        ...sampleProxies.groups,
        { name: '⛓ 链式代理', groupType: 'Selector', now: 'Chain-1', all: ['Chain-1', 'Chain-2'], icon: null, hidden: false }
      ],
      nodes: {
        ...sampleProxies.nodes,
        'Chain-1': { name: 'Chain-1', proxyType: 'VLESS', now: null, all: [], delay: 100, dialerProxy: 'HK-Edge', udp: true },
        'Chain-2': { name: 'Chain-2', proxyType: 'VLESS', now: null, all: [], delay: 120, dialerProxy: 'Chain-1', udp: true }
      }
    }
    expect(
      validateChainRuleCandidate(
        { id: 'c1', name: 'Chain-1', landingNode: 'SG|AWS01', dialerProxy: 'Chain-2', enabled: true },
        twoChains,
        runtimeWithTwoChains
      )
    ).toContain('环路')

    // 2. Build >20 node group to ensure no 20-node truncation
    const manyNodes = Array.from({ length: 25 }, (_, i) => `Node-${i + 1}`)
    const nodesRecord: ProxiesSnapshot['nodes'] = { ...sampleProxies.nodes }
    for (const n of manyNodes) {
      nodesRecord[n] = {
        name: n,
        proxyType: 'VLESS',
        now: null,
        all: [],
        delay: 100,
        dialerProxy: null,
        udp: true
      }
    }
    const bigSnapshot: ProxiesSnapshot = {
      coreRunning: true,
      groups: [
        ...sampleProxies.groups,
        {
          name: 'BigGroup',
          groupType: 'Selector',
          now: 'Node-22',
          all: manyNodes,
          icon: null,
          hidden: false
        }
      ],
      nodes: nodesRecord
    }

    localStorage.removeItem('prismline-proxy-open-groups')
    localStorage.removeItem('sparklex-proxy-open-groups')
    useAppStore.setState({
      proxies: { groups: [], nodes: {}, coreRunning: false },
      chains: sampleChains,
      proxyOpenGroups: {}
    })

    const delaySpy = vi.spyOn(api, 'testProxyDelay').mockResolvedValue(99)
    vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(bigSnapshot)
    const saveChainSpy = vi.spyOn(api, 'saveChain').mockImplementation(async (c) => [c])
    vi.spyOn(api, 'listChains').mockResolvedValue(sampleChains)
    vi.spyOn(api, 'listAppRules').mockResolvedValue([])

    const { VirtuosoMockContext } = await import('react-virtuoso')
    const { rerender } = render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 2400, itemHeight: 80 }}>
        <ProxiesPage />
      </VirtuosoMockContext.Provider>
    )

    // Async arrival of groups automatically expands first group PROXY
    await act(async () => {
      useAppStore.setState({ proxies: bigSnapshot })
    })
    const proxyHeaderBtn = (await screen.findByTestId('proxy-group-PROXY')).querySelector('[role="button"]')!
    expect(proxyHeaderBtn).toHaveAttribute('aria-expanded', 'true')

    // Typing space/enter inside group search input must NOT collapse PROXY
    const searchInput = await screen.findByPlaceholderText('筛选节点')
    fireEvent.keyDown(searchInput, { key: ' ' })
    fireEvent.change(searchInput, { target: { value: 'SG ' } })
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    expect(proxyHeaderBtn).toHaveAttribute('aria-expanded', 'true')

    // Full-group delay test runs all 25 nodes in BigGroup without 20-node truncation
    const testBtns = await screen.findAllByTitle('整组测速')
    fireEvent.click(testBtns[2])
    await waitFor(() => expect(delaySpy).toHaveBeenCalledTimes(25))
    expect(delaySpy).toHaveBeenCalledWith('Node-25')

    // Locate BigGroup expands it and persists open state across rerender/remount
    fireEvent.click(screen.getByLabelText('定位到 BigGroup'))
    const bigHeaderBtn = screen.getByTestId('proxy-group-BigGroup').querySelector('[role="button"]')!
    expect(bigHeaderBtn).toHaveAttribute('aria-expanded', 'true')
    rerender(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 2400, itemHeight: 80 }}>
        <ProxiesPage />
      </VirtuosoMockContext.Provider>
    )
    expect(screen.getByTestId('proxy-group-BigGroup').querySelector('[role="button"]')).toHaveAttribute(
      'aria-expanded',
      'true'
    )

    const synthSnapshot: ProxiesSnapshot = {
      ...bigSnapshot,
      groups: [
        ...bigSnapshot.groups,
        {
          name: '⛓ 链式代理',
          groupType: 'Selector',
          now: '港中转->SG',
          all: ['港中转->SG'],
          icon: null,
          hidden: false
        }
      ],
      nodes: {
        ...bigSnapshot.nodes,
        '港中转->SG': {
          name: '港中转->SG',
          proxyType: 'Hysteria2',
          now: null,
          all: [],
          delay: 140,
          dialerProxy: 'HK-Edge',
          udp: true
        }
      }
    }
    await act(async () => {
      useAppStore.setState({ proxies: synthSnapshot })
    })

    // Smooth CSS Grid accordion keeps previously opened body mounted with data-open="false"
    const bigAccordion = screen.getByTestId('proxy-group-BigGroup').querySelector('.sx-accordion-grid')!
    expect(bigAccordion).toHaveAttribute('data-open', 'true')
    fireEvent.click(screen.getByTestId('proxy-group-BigGroup').querySelector('[role="button"]')!)
    expect(bigAccordion).toHaveAttribute('data-open', 'false')

    // Button navigates to standalone ChainsPage
    fireEvent.click(screen.getByRole('button', { name: '前往链式代理' }))
    expect(useAppStore.getState().page).toBe('chains')

    render(<ChainsPage />)
    fireEvent.click(screen.getByTestId('chain-toggle-c1'))
    await waitFor(() => expect(saveChainSpy).toHaveBeenCalledWith({ ...sampleChains[0], enabled: false }))

    // Switch to subscription built-in dialer-proxy chains tab (distinct native node)
    const subChainSnap: ProxiesSnapshot = {
      ...synthSnapshot,
      nodes: {
        ...synthSnapshot.nodes,
        'JP-Native-Chain': {
          name: 'JP-Native-Chain',
          proxyType: 'Hysteria2',
          now: null,
          all: [],
          delay: 112,
          dialerProxy: 'HK-Edge',
          udp: true
        }
      }
    }
    await act(async () => {
      useAppStore.setState({ proxies: subChainSnap })
    })
    fireEvent.click(screen.getByRole('tab', { name: /订阅内置链/ }))
    expect((await screen.findAllByText('JP-Native-Chain')).length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('tab', { name: /自建代理链/ }))
    fireEvent.click(screen.getByTitle('编辑链式代理'))
    const nameInput = screen.getByLabelText('代理链名称') as HTMLInputElement
    expect(nameInput.value).toBe('港中转->SG')
    fireEvent.change(nameInput, { target: { value: '港中转->SG-v2' } })
    fireEvent.click(screen.getByText('保存修改'))
    await waitFor(() =>
      expect(saveChainSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'c1', name: '港中转->SG-v2' })
      )
    )
  })

  it('ToolboxPage renders L3 port owner PIDs and concurrent 8-site proxy vs direct matrix side by side', async () => {
    await useAppStore.getState().bootstrap()
    vi.spyOn(api, 'listRepairSnapshots').mockResolvedValue([])

    render(<ToolboxPage />)
    expect(await screen.findByText(/7890 → clash-verge\.exe \(PID 2400\)/)).toBeInTheDocument()

    fireEvent.click(screen.getByText('一键实测出口与站点'))
    const geminiRow = await screen.findByTestId('matrix-row-Gemini')
    expect(geminiRow).toHaveTextContent('代理')
    expect(geminiRow).toHaveTextContent('直连')
    expect(geminiRow.textContent).toMatch(/200 · \d+ms/)
    expect(geminiRow).toHaveTextContent('直连超时')
    expect(screen.getByTestId('matrix-row-Claude')).toBeInTheDocument()
    expect(screen.getByTestId('matrix-row-Cursor')).toBeInTheDocument()
    expect(screen.getByTestId('matrix-row-OpenAI API')).toBeInTheDocument()
  })

  it('Round 1 Layout aligns nav-slider to exact offsetTop (#006FEE Sparkle theme), exposes Settings Advanced Customization, and registers exact static font weights', async () => {
    // 1. FontFace static weight vs variable weight check
    const loadedFaces: Array<{ family: string; weight?: string }> = []
    const origFontFace = globalThis.FontFace
    globalThis.FontFace = class {
      family: string
      weight?: string
      constructor(family: string, _src: string, desc?: FontFaceDescriptors) {
        this.family = family
        this.weight = desc?.weight
      }
      async load() {
        loadedFaces.push({ family: this.family, weight: this.weight })
        return this
      }
    } as unknown as typeof FontFace

    try {
      await applyFontSettingsToDocument(
        { preference: 'customImported', customFontId: 'pf-500', fontSize: 14, fontWeight: 400, clearTypeSharp: true },
        {
          pingfangInstalled: false,
          systemFonts: [],
          customFonts: [
            {
              id: 'pf-500',
              displayName: 'PingFangSC-Medium',
              familyName: 'SparkleX-PingFang-Medium-w500',
              fileName: 'pf-med.ttf',
              format: 'truetype',
              weight: 500,
              sizeBytes: 2048,
              importedAt: '2026-12-17'
            },
            {
              id: 'pf-vf',
              displayName: 'PingFangSC-VF',
              familyName: 'SparkleX-PingFang-VF-w400',
              fileName: 'pf-vf.ttf',
              format: 'truetype',
              weight: 400,
              sizeBytes: 4096,
              importedAt: '2026-12-17'
            }
          ]
        },
        async () => 'data:font/ttf;base64,QUFB'
      )
      expect(loadedFaces.some((f) => f.weight === '500')).toBe(true)
      expect(loadedFaces.some((f) => f.weight === '100 900')).toBe(false)

      // Mounting variable font explicitly
      loadedFaces.length = 0
      await applyFontSettingsToDocument(
        { preference: 'customImported', customFontId: 'pf-vf', fontSize: 14, fontWeight: 400, clearTypeSharp: true },
        {
          pingfangInstalled: false,
          systemFonts: [],
          customFonts: [
            {
              id: 'pf-vf',
              displayName: 'PingFangSC-VF',
              familyName: 'SparkleX-PingFang-VF-w400',
              fileName: 'pf-vf.ttf',
              format: 'truetype',
              weight: 400,
              sizeBytes: 4096,
              importedAt: '2026-12-17'
            }
          ]
        },
        async () => 'data:font/ttf;base64,QUFB'
      )
      expect(loadedFaces.some((f) => f.weight === '100 900')).toBe(true)
    } finally {
      globalThis.FontFace = origFontFace
    }

    // 2. Render App on dashboard, verify single sparkle dataset and exact offsetTop slider sync
    useAppStore.setState({ page: 'dashboard' })
    await useAppStore.getState().bootstrap()
    render(<App />)
    await waitFor(() => expect(screen.queryByText('正在初始化 Prismline...')).not.toBeInTheDocument())
    expect(document.documentElement.dataset.skin).toBe('sparkle')
    expect(getComputedStyle(document.documentElement).getPropertyValue('--brand').trim().toUpperCase() || '#006FEE').toBe('#006FEE')

    // Nav slider uses exact offsetTop (not offsetTop - 8)
    const slider = screen.getByTestId('nav-slider')
    const activeBtn = document.querySelector('[data-nav="dashboard"]') as HTMLElement
    expect(slider.style.transform).toBe(`translateY(${activeBtn.offsetTop}px)`)

    // 3. Settings page advanced customization updates sidebar style & accent
    fireEvent.click(document.querySelector('[data-nav="settings"] button')!)
    expect(await screen.findByText(/界面字体与排版/)).toBeInTheDocument()
    const saveSpy = vi.spyOn(api, 'saveSettings')
    fireEvent.click(screen.getByRole('button', { name: '柔和半透' }))
    await waitFor(() =>
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          advanced: expect.objectContaining({ sidebarStyle: 'soft' })
        })
      )
    )
    expect(document.querySelector('aside.sx-sidebar')?.getAttribute('data-sidebar-style')).toBe('soft')
    // Also verify sidebar edit toggle hides a nav item while keeping Settings protected
    fireEvent.click(screen.getByTestId('sidebar-edit-toggle'))
    expect(screen.queryByLabelText('隐藏 设置')).toBeNull()
    expect(screen.getByLabelText('隐藏 链式代理')).toBeInTheDocument()
  })

  it('TrafficStatsPage switches ranges, sorts/filters tabs, clears stats via Modal, and computes exact windows/scale', async () => {
    expect(buildRangeWindows('today')).toHaveLength(24)
    expect(buildRangeWindows('last_30d')).toHaveLength(30)
    expect(computeNiceScaleMax(0)).toBe(1024)
    expect(computeNiceScaleMax(500)).toBe(500)
    expect(computeNiceScaleMax(11 * 1024)).toBe(15 * 1024)
    expect(computeNiceScaleMax(1.3 * 1024 * 1024)).toBe(1.5 * 1024 * 1024)
    expect(computeNiceScaleMax(50 * 1024 * 1024)).toBe(50 * 1024 * 1024)

    const statsSpy = vi.spyOn(api, 'getTrafficStats')
    const clearSpy = vi.spyOn(api, 'clearTrafficStats').mockResolvedValue()

    try {
      const { container } = render(<TrafficStatsPage />)
      expect(await screen.findByText('电脑网卡流量趋势')).toBeInTheDocument()
      await waitFor(() => expect(statsSpy).toHaveBeenCalledTimes(1))
      expect(statsSpy.mock.calls[0][0]).toHaveLength(24)

      expect(
        container.querySelectorAll('select, input[type="checkbox"], input[type="range"]')
      ).toHaveLength(0)

      const dlBtn = screen.getByRole('button', { name: /下载/ })
      expect(dlBtn.closest('th')).toHaveAttribute('aria-sort', 'none')
      fireEvent.click(dlBtn)
      expect(dlBtn.closest('th')).toHaveAttribute('aria-sort', 'descending')

      fireEvent.click(screen.getByRole('tab', { name: '最近 30 天' }))
      await waitFor(() => expect(statsSpy).toHaveBeenCalledTimes(2))
      expect(statsSpy.mock.calls[1][0]).toHaveLength(30)

      fireEvent.click(screen.getByRole('tab', { name: /代理节点/ }))
      expect(await screen.findByText('SG|SG-HY2 · 自有新加坡')).toBeInTheDocument()

      fireEvent.change(screen.getByPlaceholderText('搜索网卡 / 规则 / 节点 / 进程名...'), {
        target: { value: 'HK-HY2' }
      })
      expect(screen.queryByText('SG|SG-HY2 · 自有新加坡')).not.toBeInTheDocument()
      expect(screen.getByText('HK|HK-HY2 · 香港')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: /清空统计/ }))
      expect(await screen.findByText('清空持久化流量统计')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '确认清空' }))
      await waitFor(() => expect(clearSpy).toHaveBeenCalledTimes(1))
      await waitFor(() =>
        expect(screen.queryByText('清空持久化流量统计')).not.toBeInTheDocument()
      )
      await waitFor(() => expect(statsSpy).toHaveBeenCalledTimes(3))
    } finally {
      resetMockTrafficStatsForTests()
    }
  })

  it('DashboardPage renders Antlane Bento widgets, Catmull-Rom sparkline, IP mask toggle, AI checks, and honors dashboardWidgets', async () => {
    resetEgressProbeCacheForTests()
    await useAppStore.getState().bootstrap()

    expect(
      formatAiRegionLabel({
        service: 'claude',
        label: 'Claude',
        status: 'restricted',
        countryCode: null,
        regionInferred: true
      })
    ).toBe('受限')
    expect(
      formatAiRegionLabel({
        service: 'gemini',
        label: 'Gemini',
        status: 'error',
        countryCode: null,
        regionInferred: false
      })
    ).toBe('异常')

    const paths = buildCatmullRomPaths([0, 200_000, 120_000, 480_000, 0], 400, 100, 500_000)
    expect(paths.linePath).toContain('C ')
    expect(paths.areaPath).toContain('Z')

    vi.spyOn(api, 'getLiveTelemetry').mockResolvedValue({
      running: true,
      uptimeSecs: 13080,
      upBps: 12_400,
      downBps: 256_000,
      uploadTotal: 1024 * 1024,
      downloadTotal: 18 * 1024 * 1024,
      memoryBytes: 25_690_112,
      activeConnections: 6,
      proxiedConnections: 4,
      directConnections: 2,
      blockedConnections: 0,
      trackedAppsCount: 12,
      sampledAtMs: Date.now(),
      history: [
        { tsMs: Date.now() - 2000, upBps: 4096, downBps: 120_000 },
        { tsMs: Date.now() - 1000, upBps: 18_000, downBps: 380_000 },
        { tsMs: Date.now(), upBps: 12_400, downBps: 256_000 }
      ]
    })

    const probeSpy = vi.spyOn(api, 'probeEgressAndAi')

    const { container, rerender } = render(<DashboardPage />)
    expect(await screen.findByTestId('widget-route-entry')).toBeInTheDocument()
    expect(screen.getByTestId('widget-core-guard')).toBeInTheDocument()
    expect(screen.getByTestId('widget-live-status')).toBeInTheDocument()
    expect(screen.getByTestId('widget-egress-ai')).toBeInTheDocument()
    expect(screen.getByTestId('widget-proxy-quick-switch')).toBeInTheDocument()
    expect(screen.getByTestId('widget-quick-metrics')).toBeInTheDocument()

    expect(
      container.querySelectorAll('select, input[type="checkbox"], input[type="range"]')
    ).toHaveLength(0)

    await waitFor(() => expect(probeSpy).toHaveBeenCalledWith(true, 'auto'))
    expect(await screen.findByText('203.0.113.50')).toBeInTheDocument()
    expect(screen.getByTestId('ippure-risk-badge')).toHaveTextContent('51% 中性')
    expect(screen.getByTestId('ippure-purity-meter')).toHaveTextContent('IP 纯净度 49%')
    expect(screen.getByTestId('ippure-map')).toBeInTheDocument()
    expect(screen.getByText('ChatGPT')).toBeInTheDocument()
    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '隐藏出口 IP' }))
    expect(screen.getByTestId('egress-ip-text')).toHaveTextContent('203.0.*.*')
    // Verify settled live telemetry output (memory + uptime)
    expect(await screen.findByText(/24\.5 MB/)).toBeInTheDocument()
    expect(screen.getByText(/3 小时 38 分钟/)).toBeInTheDocument()

    // Verify switching 自动 -> 直连 immediately drops cross-mode data & preserves 3 fallback AI chips when aiChecks is empty
    let resolveDirect!: (v: Awaited<ReturnType<typeof api.probeEgressAndAi>>) => void
    probeSpy.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveDirect = r
        })
    )
    fireEvent.click(
      within(screen.getByTestId('widget-egress-ai')).getByRole('button', { name: '直连' })
    )
    expect(screen.getByTestId('egress-ip-text')).toHaveTextContent('探测中...')
    await act(async () => {
      resolveDirect({
        viaProxy: false,
        provider: 'timeout',
        ip: '',
        checkedAtMs: Date.now(),
        aiChecks: [],
        errors: ['探测超时']
      })
    })
    expect(await screen.findByText('探测超时')).toBeInTheDocument()
    expect(screen.getByText('ChatGPT')).toBeInTheDocument()
    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()

    const cur = useAppStore.getState().settings!
    await act(async () => {
      useAppStore.setState({
        settings: {
          ...cur,
          advanced: {
            ...cur.advanced!,
            dashboardWidgets: cur.advanced!.dashboardWidgets.filter((w) => w !== 'egress_ai')
          }
        }
      })
      rerender(<DashboardPage />)
    })
    expect(screen.queryByTestId('widget-egress-ai')).not.toBeInTheDocument()
  })

  it('qrSvg generates ISO/IEC 18004 matrices with valid BCH format info, finder patterns, and V11+ long URLs', () => {
    expect(calcBchFormat(0b01, 0)).toBe(0x77c4)

    const qr1 = encodeQrSvgMatrix('https://sub.example.com/clash')
    expect(qr1.truncated).toBe(false)
    expect(qr1.size).toBe(qr1.version * 4 + 17)
    // Check 7x7 top-left, top-right, bottom-left finder rings & centers
    expect(qr1.modules[0][0]).toBe(true)
    expect(qr1.modules[3][3]).toBe(true)
    expect(qr1.modules[0][qr1.size - 1]).toBe(true)
    expect(qr1.modules[3][qr1.size - 4]).toBe(true)
    expect(qr1.modules[qr1.size - 1][0]).toBe(true)
    expect(qr1.modules[qr1.size - 4][3]).toBe(true)

    const longUrl = `https://sub.example.com/sub?token=${'a1b2c3d4'.repeat(42)}`
    const qrLong = encodeQrSvgMatrix(longUrl)
    expect(qrLong.truncated).toBe(false)
    expect(qrLong.version).toBeGreaterThanOrEqual(11)
  })

  it('ProxiesPage supports ShardBrowser two-stage Entry & Landing group->node chaining with draft-scoped Test First Hop invalidation and autoCloseConnectionsOnSwitch', async () => {
    await useAppStore.getState().bootstrap()
    const curSettings = useAppStore.getState().settings!
    useAppStore.setState({
      settings: {
        ...curSettings,
        advanced: {
          ...curSettings.advanced!,
          autoCloseConnectionsOnSwitch: true
        }
      },
      coreStatus: {
        ...useAppStore.getState().coreStatus!,
        running: true
      },
      proxies: sampleProxies,
      chains: sampleChains,
      proxyOpenGroups: { PROXY: true, 'SG-VPS': true }
    })

    const selectSpy = vi.spyOn(api, 'selectProxy').mockResolvedValue()
    vi.spyOn(api, 'getConnections').mockResolvedValue([
      {
        id: 'conn-switch-1',
        host: 'api.example.com',
        destinationIp: '1.1.1.1',
        destinationPort: '443',
        network: 'tcp',
        process: 'cursor.exe',
        processPath: 'C:\\cursor.exe',
        rule: 'MATCH',
        rulePayload: '',
        chains: ['HK-Edge', 'PROXY'],
        upload: 100,
        download: 200,
        start: new Date().toISOString()
      }
    ])
    const closeSpy = vi.spyOn(api, 'closeConnection').mockResolvedValue()
    const delaySpy = vi.spyOn(api, 'testProxyDelay').mockResolvedValue(128)
    vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(sampleProxies)

    const { VirtuosoMockContext } = await import('react-virtuoso')
    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 80 }}>
        <ProxiesPage />
      </VirtuosoMockContext.Provider>
    )

    // Selecting a node closes active matching connections when autoCloseConnectionsOnSwitch is true
    const hkNodes = await screen.findAllByText('HK-Edge')
    fireEvent.click(hkNodes[0])
    await waitFor(() => expect(selectSpy).toHaveBeenCalledWith('PROXY', 'HK-Edge'))
    await waitFor(() => expect(closeSpy).toHaveBeenCalledWith('conn-switch-1'))

    // Render standalone ChainsPage for two-stage Entry group->node selection + draft probe invalidation
    render(<ChainsPage />)
    expect(await screen.findByTestId('chain-route-summary')).toBeInTheDocument()

    // Pick Entry group = SG-VPS, then pick SG|AWS01 inside SG-VPS
    fireEvent.click(screen.getByTestId('chain-dialer-group-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /SG-VPS/ }))

    fireEvent.click(screen.getByTestId('chain-dialer-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /SG\|AWS01/ }))

    fireEvent.click(screen.getByRole('button', { name: /测试前置跳/ }))
    await waitFor(() => expect(delaySpy).toHaveBeenCalledWith('SG|AWS01'))
    expect(
      await within(screen.getByTestId('chain-route-summary')).findByText(/128 ms/)
    ).toBeInTheDocument()

    // Changing entry node invalidates previous probe result inside ChainRouteSummary
    fireEvent.click(screen.getByTestId('chain-dialer-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /SG\|SG-HY2/ }))
    expect(screen.getByTestId('chain-route-summary')).not.toHaveTextContent('128 ms')

    // Editing saved chain c1 & modifying dialerProxy tests draft landingNode (SG|SG-HY2)
    const editBtns = screen.getAllByTitle('编辑链式代理')
    fireEvent.click(editBtns[0])
    fireEvent.click(screen.getByTestId('chain-dialer-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /SG\|AWS01/ }))
    fireEvent.click(screen.getByRole('button', { name: /测试前置跳/ }))
    fireEvent.click(screen.getByRole('button', { name: /测试落地节点延迟/ }))
    await waitFor(() => expect(delaySpy).toHaveBeenCalledWith('SG|SG-HY2'))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /测试前置跳/ })).not.toBeDisabled()
    )
    expect(screen.getByRole('button', { name: /测试落地节点延迟/ })).not.toBeDisabled()
  })

  it('ProfilesPage renders solid #006FEE active card, quick URL import with proxy toggle, QR SVG modal, date toggle, and drag reorder', async () => {
    await useAppStore.getState().bootstrap()
    const twoProfiles = [
      {
        ...useAppStore.getState().profiles.profiles[0],
        id: 'p1',
        name: '主力订阅',
        url: 'https://sub1.example.com/sub'
      },
      {
        ...useAppStore.getState().profiles.profiles[0],
        id: 'p2',
        name: '备用订阅',
        url: 'https://sub2.example.com/sub'
      }
    ]
    useAppStore.setState({
      profiles: { activeId: 'p1', profiles: twoProfiles }
    })

    let orderedProfiles = [...twoProfiles]
    const importUrlSpy = vi.spyOn(api, 'importProfileUrl').mockImplementation(async () => ({
      activeId: 'p1',
      profiles: [...orderedProfiles]
    }))
    vi.spyOn(api, 'listProfiles').mockImplementation(async () => ({
      activeId: 'p1',
      profiles: [...orderedProfiles]
    }))
    const reorderSpy = vi.spyOn(api, 'reorderProfiles').mockImplementation(async (ids) => {
      orderedProfiles = ids.map((id) => orderedProfiles.find((x) => x.id === id)!)
      return { activeId: 'p1', profiles: [...orderedProfiles] }
    })

    const { container } = render(<ProfilesPage />)
    expect(
      container.querySelectorAll('select, input[type="checkbox"], input[type="range"]')
    ).toHaveLength(0)

    // Solid #006FEE active card styling & default hidden url/counts per Req #5
    const card1 = screen.getByTestId('profile-card-p1')
    expect(card1.className).toContain('bg-[var(--brand)]')
    expect(card1.className).toContain('text-[var(--brand-ink)]')
    expect(card1).not.toHaveTextContent('https://sub1.example.com/sub')
    expect(card1).not.toHaveTextContent('代理组')

    // Quick URL import with proxy toggle & auto-extracted name (empty quickName)
    fireEvent.change(
      screen.getByPlaceholderText('输入或粘贴订阅链接（支持 prismline://、clash://、mihomo://、sparklex://）...'),
      {
        target: { value: 'https://auto.example.com/sub' }
      }
    )
    fireEvent.click(screen.getByTestId('profile-use-proxy-toggle'))
    fireEvent.click(screen.getByRole('button', { name: '导入' }))
    await waitFor(() =>
      expect(importUrlSpy).toHaveBeenCalledWith('', 'https://auto.example.com/sub', true, true, 24)
    )
    // Icon-only refresh button (no "更新" text inside card header)
    const refreshBtn = screen.getByLabelText('更新订阅 主力订阅')
    expect(refreshBtn.textContent?.trim()).toBe('')

    // Expiry -> Updated relative date toggle
    const dateBtn = screen.getAllByTitle('点击切换 到期时间 / 更新时间')[0]
    const initialDateLabel = dateBtn.textContent
    fireEvent.click(dateBtn)
    expect(dateBtn.textContent).not.toBe(initialDateLabel)

    // Open More dropdown -> verify outside mousedown on card 2 dismisses dropdown cleanly
    fireEvent.click(screen.getByLabelText('更多操作 主力订阅'))
    expect(screen.getByRole('button', { name: '显示二维码' })).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByTestId('profile-card-p2'))
    expect(screen.queryByRole('button', { name: '显示二维码' })).not.toBeInTheDocument()

    // Reopen More dropdown -> Show offline SVG QR code modal
    fireEvent.click(screen.getByLabelText('更多操作 主力订阅'))
    fireEvent.click(screen.getByRole('button', { name: '显示二维码' }))
    expect(await screen.findByLabelText('订阅二维码')).toBeInTheDocument()

    // Pointer drag card p1 grip onto card p2 -> invokes reorderProfiles (Windows WebView2 safe)
    const card2 = screen.getByTestId('profile-card-p2')
    card1.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100, x: 0, y: 0, toJSON() {} }) as DOMRect
    card2.getBoundingClientRect = () =>
      ({ left: 220, top: 0, right: 420, bottom: 100, width: 200, height: 100, x: 220, y: 0, toJSON() {} }) as DOMRect
    const grip1 = screen.getByLabelText('拖拽排序 主力订阅')
    fireEvent(grip1, new MouseEvent('pointerdown', { button: 0, clientX: 20, clientY: 20, bubbles: true }))
    fireEvent(window, new MouseEvent('pointermove', { clientX: 340, clientY: 40, bubbles: true }))
    fireEvent(window, new MouseEvent('pointerup', { clientX: 340, clientY: 40, bubbles: true }))
    await waitFor(() => expect(reorderSpy).toHaveBeenCalledWith(['p2', 'p1']))

    // Menu move action ("上移一位" on 2nd card p1) restores original order ['p1', 'p2']
    fireEvent.click(screen.getByLabelText('更多操作 主力订阅'))
    fireEvent.click(screen.getByRole('button', { name: '上移一位' }))
    await waitFor(() => expect(reorderSpy).toHaveBeenCalledTimes(2))
    expect(reorderSpy).toHaveBeenLastCalledWith(['p1', 'p2'])
  })

  it('AppProxyPage renders >50 apps without truncation or banned copy, supports list/card view toggle, category pills, modes, and Antlane protection toggles', async () => {
    await useAppStore.getState().bootstrap()
    const apps55 = Array.from({ length: 55 }, (_, i) => ({
      id: `app-${i + 1}`,
      name: i === 0 ? 'Google Chrome' : i === 54 ? 'App-55-End' : `DevTool-${i + 1}`,
      exePath:
        i === 0
          ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
          : `C:\\Apps\\Tool${i + 1}\\tool-${i + 1}.exe`,
      source: 'Registry',
      publisher: 'DemoPub',
      iconDataUrl: null
    }))

    vi.spyOn(api, 'scanInstalledApps').mockResolvedValue(apps55)
    vi.spyOn(api, 'scanRunningProcesses').mockResolvedValue([
      {
        pid: 4123,
        name: 'chrome.exe',
        exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        cmdline: 'chrome.exe'
      }
    ])
    const saveSettingsSpy = vi
      .spyOn(api, 'saveSettings')
      .mockImplementation(async (next) => structuredClone(next))
    const saveRuleSpy = vi
      .spyOn(api, 'saveAppRule')
      .mockImplementation(async (rule) => [rule])

    const { container } = render(<AppProxyPage />)
    expect(
      container.querySelectorAll('select, input[type="checkbox"], input[type="radio"], input[type="range"]')
    ).toHaveLength(0)

    // Full uncapped list: item 1 & item 55 both rendered, zero "仅展示前 30 条" / "推荐 Electron / AI IDE"
    expect(await screen.findByText('App-55-End')).toBeInTheDocument()
    expect(screen.getByText('Google Chrome')).toBeInTheDocument()
    expect(container.textContent).not.toContain('仅展示前 30 条')
    expect(container.textContent).not.toContain('推荐 Electron / AI IDE')

    // List <-> Card toggle
    const catalog = screen.getByTestId('app-catalog-container')
    expect(catalog.className).toContain('space-y-2')
    fireEvent.click(screen.getByLabelText('卡片视图'))
    expect(catalog.className).toContain('grid')
    fireEvent.click(screen.getByLabelText('列表视图'))
    expect(catalog.className).toContain('space-y-2')

    // Category filter pill ('浏览器') isolates Chrome and hides Tool55
    fireEvent.click(screen.getByRole('button', { name: '浏览器' }))
    expect(screen.getByText('Google Chrome')).toBeInTheDocument()
    expect(screen.queryByText('App-55-End')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '全部' }))
    expect(screen.getByText('App-55-End')).toBeInTheDocument()

    // Mode card switch -> whitelist
    fireEvent.click(screen.getByTestId('split-mode-whitelist'))
    await waitFor(() =>
      expect(saveSettingsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ appSplitMode: 'whitelist' })
      )
    )

    // Open New App Rule Modal -> kill-switch stays disabled without TUN strict route
    fireEvent.click(screen.getByText('新建应用规则'))
    const modalInput = await screen.findByPlaceholderText('例如：Google Antigravity')
    fireEvent.change(modalInput, { target: { value: 'ChromeProtected' } })
    fireEvent.change(screen.getByPlaceholderText('例如：Antigravity.exe'), {
      target: { value: 'chrome.exe' }
    })

    const disabledKillSwitch = screen.getByTestId('kill-switch-toggle')
    expect(disabledKillSwitch).toBeDisabled()
    fireEvent.click(disabledKillSwitch)
    expect(disabledKillSwitch).toHaveAttribute('aria-checked', 'false')

    // Enable TUN strict route -> kill-switch toggle becomes active and honest
    const currentSettings = useAppStore.getState().settings
    if (currentSettings) {
      useAppStore.setState({ settings: { ...currentSettings, tunEnabled: true } })
    }
    const enabledKillSwitch = await screen.findByTestId('kill-switch-toggle')
    expect(enabledKillSwitch).not.toBeDisabled()
    fireEvent.click(enabledKillSwitch)
    fireEvent.click(screen.getByText(/高级网络选项/))
    fireEvent.click(await screen.findByTestId('allow-quic-toggle'))
    fireEvent.click(screen.getByTestId('bypass-tailscale-toggle'))
    fireEvent.click(screen.getByTestId('bypass-lan-toggle'))
    fireEvent.change(screen.getByPlaceholderText('192.168.10.0/24'), {
      target: { value: '192.168.50.0/24' }
    })

    fireEvent.click(screen.getByText('保存并热重载'))
    await waitFor(() => expect(saveRuleSpy).toHaveBeenCalled())
    expect(saveRuleSpy.mock.calls[0][0]).toMatchObject({
      name: 'ChromeProtected',
      killSwitch: true,
      allowQuic: false,
      bypassTailscale: true,
      bypassLanDirect: true
    })
  })

  it('RulesPage supports zero-YAML visual rule creation, MATCH payload disable, reordering, save hot-reload, and providers tab', async () => {
    await useAppStore.getState().bootstrap()
    useAppStore.setState({ userRules: [], proxies: sampleProxies, chains: sampleChains })

    const saveUserSpy = vi
      .spyOn(api, 'saveUserRules')
      .mockImplementation(async (rules) => structuredClone(rules))
    vi.spyOn(api, 'getRuntimeYaml').mockResolvedValue('rules:\n  - DOMAIN,claude.ai,DIRECT\n  - MATCH,PROXY\n')
    const providersSpy = vi.spyOn(api, 'getRuleProviders').mockResolvedValue([
      {
        name: 'reject',
        behavior: 'domain',
        vehicleType: 'http',
        ruleCount: 32000,
        updatedAt: '2026-12-17T08:00:00Z'
      }
    ])

    const { VirtuosoMockContext } = await import('react-virtuoso')
    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 40 }}>
        <RulesPage />
      </VirtuosoMockContext.Provider>
    )

    // MATCH disables payload input cleanly
    fireEvent.click(screen.getByTestId('user-rule-type-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /兜底规则 \(MATCH\)/ }))
    const payloadInput = screen.getByPlaceholderText('MATCH 无需填写匹配内容') as HTMLInputElement
    expect(payloadInput).toBeDisabled()

    // Switch back to DOMAIN-SUFFIX and add visual rule claude.ai -> DIRECT
    fireEvent.click(screen.getByTestId('user-rule-type-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /域名后缀 \(DOMAIN-SUFFIX\)/ }))
    const domainInput = screen.getByLabelText('匹配内容') as HTMLInputElement
    fireEvent.change(domainInput, { target: { value: 'claude.ai' } })

    fireEvent.click(screen.getByTestId('user-rule-target-select').querySelector('button')!)
    fireEvent.click(await screen.findByRole('option', { name: /直连 \(DIRECT\)/ }))

    fireEvent.click(screen.getByRole('button', { name: '添加规则' }))
    expect(
      within(await screen.findByTestId('user-rules-list')).getByText('claude.ai')
    ).toBeInTheDocument()

    // Save overrides via api.saveUserRules
    fireEvent.click(screen.getByRole('button', { name: /保存并热重载/ }))
    await waitFor(() => expect(saveUserSpy).toHaveBeenCalledTimes(1))
    expect(saveUserSpy.mock.calls[0][0][0]).toMatchObject({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'claude.ai',
      target: 'DIRECT',
      enabled: true
    })

    // Rule providers tab displays fetched providers
    fireEvent.click(screen.getByRole('button', { name: /规则集合/ }))
    await waitFor(() => expect(providersSpy).toHaveBeenCalled())
    expect(await screen.findByText('reject')).toBeInTheDocument()
  })

  it('ConnectionsPage displays Antlane telemetry pills, customizes display fields/layout, and saves 1-click domain rule from detail modal', async () => {
    const saveRuleSpy = vi.spyOn(api, 'saveUserRule')
    const saveSettingsSpy = vi.spyOn(api, 'saveSettings')

    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    render(<ConnectionsPage />)

    const activePort = useAppStore.getState().settings?.mixedPort ?? 17890
    expect(await screen.findByText(new RegExp(`Relay :${activePort}`))).toBeInTheDocument()
    expect(screen.getByText(/Jobs=2/)).toBeInTheDocument()
    expect(screen.getByText(/Proxied=1/)).toBeInTheDocument()
    expect(screen.getByText(/Blocked=0/)).toBeInTheDocument()

    // Open display customizer & switch to table layout
    fireEvent.click(screen.getByRole('button', { name: /自定义显示/ }))
    expect(screen.getByText(/自定义实时连接顶栏与卡片字段/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '表格视图' }))
    await waitFor(() => expect(saveSettingsSpy).toHaveBeenCalled())
    expect(document.querySelector('table')).not.toBeNull()

    // Switch back to card layout and open ConnectionDetailModal
    fireEvent.click(screen.getByRole('button', { name: '卡片视图' }))
    const detailBtns = screen.getAllByRole('button', { name: /详情/ })
    fireEvent.click(detailBtns[0])
    expect(await screen.findByText(/连接全字段详情与规则快速覆写/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /添加并热重载/ }))
    await waitFor(() => expect(saveRuleSpy).toHaveBeenCalledTimes(1))
    expect(saveRuleSpy.mock.calls[0][0]).toMatchObject({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'generativelanguage.googleapis.com'
    })
  })

  it('LogsPage scrubs secrets via sanitizeLogForIssue, filters log levels, switches Core/App tabs, and exports sanitized bundle', async () => {
    const clean = sanitizeLogForIssue(
      'https://alice:s3cr3t@sub.example.com/api?token=tok999 Bearer jwtXYZ password=myPass C:\\Users\\Alice\\Desktop\\cfg.yaml'
    )
    expect(clean).not.toContain('alice:s3cr3t')
    expect(clean).not.toContain('tok999')
    expect(clean).not.toContain('jwtXYZ')
    expect(clean).not.toContain('myPass')
    expect(clean).not.toContain('Users\\Alice')
    expect(clean).toContain('Users\\<user>')

    const appLogsSpy = vi.spyOn(api, 'getAppLogs')
    const exportSpy = vi.spyOn(api, 'exportDiagnosticBundle')

    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    render(<LogsPage />)
    expect(await screen.findByText(/Dial SG-HY2 failed/)).toBeInTheDocument()

    // Level filter: ERROR only hides INFO entry
    fireEvent.click(screen.getByRole('button', { name: /ERROR \(1\)/ }))
    expect(screen.getByText(/Dial SG-HY2 failed/)).toBeInTheDocument()
    expect(screen.queryByText(/Mock preview mode active/)).not.toBeInTheDocument()

    // Switch to Desktop app logs tab
    fireEvent.click(screen.getByRole('tab', { name: /桌面端日志|桌面启动日志/ }))
    await waitFor(() => expect(appLogsSpy).toHaveBeenCalled())
    expect(await screen.findByText(/Desktop startup integrity=Medium/)).toBeInTheDocument()

    // Export sanitized diagnostic bundle
    fireEvent.click(screen.getByRole('button', { name: /导出诊断包/ }))
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1))
    const exportedText = exportSpy.mock.calls[0][0]
    expect(exportedText).toContain('=== Prismline Diagnostic Bundle ===')
    expect(exportedText).not.toContain('abc123')
    expect(exportedText).not.toContain('my-pass-word')
    expect(exportedText).not.toContain('\\Users\\Alice\\')
  })

  it('ToolboxPage executes DNS hijack probe, 3-round latency probe, deep net probes, and renders all 6 symmetric Bento widgets simultaneously', async () => {
    const dnsSpy = vi.spyOn(api, 'probeDnsHijack')
    const latSpy = vi.spyOn(api, 'probeTargetLatency')
    const deepSpy = vi.spyOn(api, 'runDeepNetProbes')
    const uwpSpy = vi.spyOn(api, 'listUwpLoopback')
    const launchTermSpy = vi.spyOn(api, 'launchProxiedTerminal')

    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    const { container } = render(<ToolboxPage />)

    // All 6 symmetric Bento modules render simultaneously without tab switches, zero L6/campus copy
    expect(screen.getByTestId('toolbox-widget-env-audit')).toBeInTheDocument()
    expect(screen.getByTestId('toolbox-widget-exit-matrix')).toBeInTheDocument()
    expect(screen.getByTestId('toolbox-widget-dns-latency')).toBeInTheDocument()
    expect(screen.getByTestId('toolbox-widget-deep-probes')).toBeInTheDocument()
    expect(screen.getByTestId('toolbox-widget-terminal-proxy')).toBeInTheDocument()
    expect(screen.getByTestId('toolbox-widget-kernel-maintenance')).toBeInTheDocument()
    expect(container.textContent).not.toContain('校园网与游戏反作弊')
    expect(
      within(screen.getByTestId('toolbox-widget-terminal-proxy')).getByRole('heading', {
        name: /终端代理配置/
      }).textContent
    ).not.toContain(':17890')

    // Click-to-copy command box highlights blue & launches proxied terminal
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock }
    })
    try {
      const psBox = screen.getByTestId('terminal-snippet-powershell')
      fireEvent.click(psBox)
      expect(await within(psBox).findByText('已复制')).toBeInTheDocument()
      expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining('HTTP_PROXY'))
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, 'clipboard', origClipboard)
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard
      }
    }
    fireEvent.click(screen.getByRole('button', { name: /一键开启代理终端/ }))
    await waitFor(() => expect(launchTermSpy).toHaveBeenCalled())

    // DNS & Latency Lab
    fireEvent.click(screen.getByRole('button', { name: /开始 DNS 对比检测/ }))
    await waitFor(() => expect(dnsSpy).toHaveBeenCalled())
    expect(await screen.findByText(/AliDNS DoH/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /运行三轮实测/ }))
    await waitFor(() => expect(latSpy).toHaveBeenCalled())
    expect(await screen.findByText('155 ms')).toBeInTheDocument()
    expect(screen.getByText(/第 1 轮: 148 ms/)).toBeInTheDocument()

    // NetCompass Deep Probes
    fireEvent.click(screen.getByRole('button', { name: /运行六项深度并发探测/ }))
    await waitFor(() => expect(deepSpy).toHaveBeenCalled())
    expect(await screen.findByText(/STUN 语音 \/ RTC \(UDP 3478\)/)).toBeInTheDocument()
    expect(screen.getByText(/QUIC \/ HTTP3 \(UDP 443\)/)).toBeInTheDocument()
    expect(screen.getByText(/PMTU \/ 分片黑洞/)).toBeInTheDocument()

    // Terminal Snippets & UWP
    const activePort = useAppStore.getState().settings?.mixedPort ?? 17890
    expect(screen.getAllByText(new RegExp(`127\\.0\\.0\\.1:${activePort}`)).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: /查询已豁免 UWP/ }))
    await waitFor(() => expect(uwpSpy).toHaveBeenCalled())
    expect(await screen.findByText('Microsoft.WindowsStore')).toBeInTheDocument()
  })

  it('Round 9 ConnectionsPage falls back to OS NIC live socket monitor when core is stopped and keeps sys-* sockets read-only', async () => {
    vi.spyOn(api, 'getConnections').mockResolvedValue([])
    await act(async () => {
      await useAppStore.getState().bootstrap()
      useAppStore.setState({
        coreStatus: { running: false, pid: null, mihomoPath: null, mixedPort: 17890, controllerPort: 19090, version: null, configPath: '', lastError: null },
        connections: []
      })
    })
    const sysSpy = vi.spyOn(api, 'getSystemConnections')

    render(<ConnectionsPage />)
    await waitFor(() => expect(sysSpy).toHaveBeenCalled())
    expect((await screen.findAllByText(/外部代理 \(:7890 · Sparkle\.exe\)/)).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText(/网卡直连 \(WLAN\)/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/检测到外部代理 :7890/)).toBeInTheDocument()
    expect(screen.getByText('Proxied=1')).toBeInTheDocument()
    expect(screen.getByText('直连 1 · 代理 1')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /锁定当前节点/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '全部断开' })).toBeDisabled()
  })

  it('Round 9 AppProxyPage renders parent-associated icon and parent process badge for running helper processes', async () => {
    await act(async () => {
      await useAppStore.getState().bootstrap()
    })
    render(<AppProxyPage />)
    expect(await screen.findByText('父进程: Cursor.exe')).toBeInTheDocument()
  })

  it('Round 11 usePointerReorder tracks downward drags without lostpointercapture cancellation and enforces midpoint hysteresis', () => {
    const onReorder = vi.fn()
    function Harness() {
      const reorder = usePointerReorder({
        groupId: 'r11-list',
        items: ['a', 'b', 'c'],
        onReorder,
        holdMs: 0,
        slopPx: 2
      })
      const order = reorder.previewOrder ?? ['a', 'b', 'c']
      return (
        <div data-testid="r11-list-root">
          {order.map((id) => (
            <div key={id} data-testid={`item-${id}`} {...reorder.bindDragSource(id)}>
              {id}
            </div>
          ))}
        </div>
      )
    }

    render(<Harness />)
    const listRoot = screen.getByTestId('r11-list-root')
    const elA = screen.getByTestId('item-a')
    const elB = screen.getByTestId('item-b')
    const elC = screen.getByTestId('item-c')
    elA.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40, x: 0, y: 0, toJSON() {} }) as DOMRect
    elB.getBoundingClientRect = () =>
      ({ left: 0, top: 44, right: 200, bottom: 84, width: 200, height: 40, x: 0, y: 44, toJSON() {} }) as DOMRect
    elC.getBoundingClientRect = () =>
      ({ left: 0, top: 88, right: 200, bottom: 128, width: 200, height: 40, x: 0, y: 88, toJSON() {} }) as DOMRect

    const origElementsFromPoint = document.elementsFromPoint
    document.elementsFromPoint = (_x: number, y: number) => {
      if (y >= 44 && y <= 84) return [elB]
      if (y >= 88 && y <= 128) return [elC]
      return [elA]
    }
    try {
      fireEvent(elA, new MouseEvent('pointerdown', { button: 0, clientX: 20, clientY: 10, bubbles: true }))
      // Simulated lostpointercapture must NOT cancel drag
      fireEvent(elA, new MouseEvent('lostpointercapture', { bubbles: true }))
      // Pointer at 52px is < 55% midpoint of B (44 + 40*0.55 = 66px) -> must NOT swap yet
      fireEvent(window, new MouseEvent('pointermove', { clientX: 20, clientY: 52, bubbles: true }))
      expect(within(listRoot).getAllByText(/^[abc]$/).map((n) => n.textContent)).toEqual(['a', 'b', 'c'])
      // Crossing 68px (> 66px) swaps A past B
      fireEvent(window, new MouseEvent('pointermove', { clientX: 20, clientY: 68, bubbles: true }))
      expect(within(listRoot).getAllByText(/^[abc]$/).map((n) => n.textContent)).toEqual(['b', 'a', 'c'])
      // Immediate reverse drag back over B within 45ms cooldown must NOT ping-pong
      fireEvent(window, new MouseEvent('pointermove', { clientX: 20, clientY: 46, bubbles: true }))
      expect(within(listRoot).getAllByText(/^[abc]$/).map((n) => n.textContent)).toEqual(['b', 'a', 'c'])
      fireEvent(window, new MouseEvent('pointerup', { clientX: 20, clientY: 68, bubbles: true }))
      expect(onReorder).toHaveBeenCalledWith(['b', 'a', 'c'])
    } finally {
      document.elementsFromPoint = origElementsFromPoint
    }
  })

  it('Round 11 IpPureInspector renders purity bar, Web Mercator slippy map zoom/recenter, and offline grid fallback', () => {
    const world = latLonToTileWorld(28.68, 115.85, 11)
    const back = tileWorldToLatLon(world.wx, world.wy, 11)
    expect(Math.abs(back.lat - 28.68)).toBeLessThan(0.01)
    expect(Math.abs(back.lon - 115.85)).toBeLessThan(0.01)
    // Extreme negative longitude wrap must stay within [-180, 180]
    const wrappedNeg = tileWorldToLatLon(-900_000, world.wy, 11)
    expect(wrappedNeg.lon).toBeGreaterThanOrEqual(-180)
    expect(wrappedNeg.lon).toBeLessThanOrEqual(180)

    const { container } = render(
      <IpPureInspector
        data={{
          ip: '198.51.100.10',
          country: 'China',
          countryCode: 'CN',
          region: 'Shanghai',
          city: 'Shanghai',
          asn: 'AS56045',
          org: 'China Mobile Communications Corporation',
          riskScore: 3,
          purityScore: 97,
          isNative: true,
          isResidential: true,
          latitude: 28.68,
          longitude: 115.85
        }}
      />
    )
    expect(screen.getByTestId('ippure-risk-badge')).toHaveTextContent('3% 极低风险')
    expect(screen.getByTestId('ippure-purity-meter')).toHaveTextContent('IP 纯净度 97%')
    expect(screen.getByText('原生 IP')).toBeInTheDocument()
    expect(screen.getByText('住宅 IP')).toBeInTheDocument()
    expect(screen.getByTestId('ippure-map-coords')).toHaveTextContent('28.68, 115.85')

    // Trigger error on all tiles -> offline fallback badge appears
    const imgs = container.querySelectorAll('img')
    expect(imgs.length).toBeGreaterThan(0)
    imgs.forEach((img) => fireEvent.error(img))
    expect(screen.getByText(/离线坐标网格/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '放大地图' }))
    const zoomedImgs = container.querySelectorAll('img')
    expect(zoomedImgs[0]?.getAttribute('src')).toContain('/12/')
    zoomedImgs.forEach((img) => fireEvent.error(img))
    expect(screen.getByText(/离线坐标网格 · z12/)).toBeInTheDocument()

    // Non-passive wheel listener cancels default page scroll when zooming map (z12 -> z13)
    const mapEl = screen.getByTestId('ippure-map')
    const wheelEv = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true })
    act(() => {
      mapEl.dispatchEvent(wheelEv)
    })
    expect(wheelEv.defaultPrevented).toBe(true)
    expect(container.querySelectorAll('img')[0]?.getAttribute('src')).toContain('/13/')

    // Horizontal-only wheel event must NOT zoom or preventDefault (stays z13)
    const horizEv = new WheelEvent('wheel', { deltaX: 50, deltaY: 0, bubbles: true, cancelable: true })
    act(() => {
      mapEl.dispatchEvent(horizEv)
    })
    expect(horizEv.defaultPrevented).toBe(false)
    expect(container.querySelectorAll('img')[0]?.getAttribute('src')).toContain('/13/')

    // Purity-only payload (without riskScore) still renders meter & masks coords/tiles when mask=true
    const maskedView = render(
      <IpPureInspector
        data={{ ip: '1.1.1.1', purityScore: 88, latitude: 1.35, longitude: 103.82 }}
        mask
      />
    )
    expect(screen.getByText('IP 纯净度 88%')).toBeInTheDocument()
    expect(screen.getByText('**.**, **.**')).toBeInTheDocument()
    expect(maskedView.container.querySelectorAll('img')).toHaveLength(0)
  })

  it('Round 11 RangeSlider uses Lucide icon buttons and SettingsPage applies UI & font scale CSS vars', async () => {
    const onChange = vi.fn()
    render(<RangeSlider value={85} min={85} max={135} step={5} ariaLabel="测试滑块" onChange={onChange} />)
    const decBtn = screen.getByRole('button', { name: '测试滑块 减小' })
    const incBtn = screen.getByRole('button', { name: '测试滑块 增大' })
    expect(decBtn).toBeDisabled()
    expect(decBtn.querySelector('svg')).not.toBeNull()
    expect(incBtn.querySelector('svg')).not.toBeNull()
    fireEvent.click(incBtn)
    expect(onChange).toHaveBeenCalledWith(90)

    await act(async () => {
      await useAppStore.getState().bootstrap()
    })
    const saveSpy = vi
      .spyOn(api, 'saveSettings')
      .mockImplementation(async (next) => structuredClone(next))
    render(<SettingsPage />)
    const uiSlider = screen.getByTestId('ui-scale-slider')
    fireEvent.click(within(uiSlider.parentElement!).getByRole('button', { name: '110%' }))
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('1.1')
    )
    const fontSlider = screen.getByTestId('font-scale-slider')
    fireEvent.click(within(fontSlider.parentElement!).getByRole('button', { name: '120%' }))
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--font-scale')).toBe('1.2')
    )
    await waitFor(() => expect(saveSpy).toHaveBeenCalled())
    document.documentElement.style.setProperty('--ui-scale', '1')
    document.documentElement.style.setProperty('--font-scale', '1')
  })

  it('Round 12 migrates terminal_kernel v3, supports ProxiesPage global search & whole-card IPPure hover auto-probe', async () => {
    const migrated = normalizeAdvancedCustomization({
      layoutSchemaVersion: 2,
      toolboxWidgets: ['env_audit', 'terminal_kernel'],
      proxyGroupOrder: ['PROXY', 'PROXY'],
      hiddenProxyNodes: { PROXY: ['A', 'A', 'B'] }
    })
    expect(migrated.layoutSchemaVersion).toBe(4)
    expect(migrated.toolboxWidgets).toEqual([
      'env_audit',
      'terminal_proxy',
      'kernel_maintenance'
    ])
    expect(migrated.proxyGroupOrder).toEqual(['PROXY'])
    expect(migrated.hiddenProxyNodes).toEqual({ PROXY: ['A', 'B'] })

    resetNodeProbeCacheForTests()
    resetMockNodeIppureCacheForTests()
    const ippureSpy = vi.spyOn(api, 'probeProxyNodeIppure')
    const getProxiesSpy = vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(sampleProxies)
    await act(async () => {
      await useAppStore.getState().bootstrap()
      useAppStore.setState({
        proxies: sampleProxies,
        proxyOpenGroups: { PROXY: true }
      })
    })
    const view = render(<ProxiesPage />)
    try {
      // Global search filters visible nodes across groups
      fireEvent.change(screen.getByTestId('proxies-global-search'), {
        target: { value: 'HK-Edge' }
      })
      expect(screen.getByText('HK-Edge')).toBeInTheDocument()
      expect(screen.queryByText('SG|AWS01')).not.toBeInTheDocument()

      // Whole-card hover auto-probes IPPure directly into the card (ProxyDetailTooltip retired in R38)
      const card = screen.getByText('HK-Edge').closest('.sx-card')!
      fireEvent.mouseEnter(card)
      await waitFor(() => expect(ippureSpy).toHaveBeenCalledWith('HK-Edge', false), { timeout: 1000 })
      expect(await within(card as HTMLElement).findByText('203.0.113.50')).toBeInTheDocument()
      expect(screen.queryByTestId('proxy-tooltip-HK-Edge')).not.toBeInTheDocument()
      expect(card.getAttribute('title')).toBeNull()
    } finally {
      view.unmount()
      ippureSpy.mockRestore()
      getProxiesSpy.mockRestore()
      resetNodeProbeCacheForTests()
      resetMockNodeIppureCacheForTests()
    }
  })

  it('Round 13 covers v4 proxy_pool nav migration, NIC traffic stats, Settings wallpaper/WebDAV, and ProxyPoolPage batch/probe/export', async () => {
    const migrated = normalizeAdvancedCustomization({
      layoutSchemaVersion: 3,
      navOrder: ['dashboard', 'proxies', 'chains', 'apps', 'settings']
    })
    expect(migrated.layoutSchemaVersion).toBe(4)
    expect(migrated.navOrder.indexOf('proxy_pool')).toBe(migrated.navOrder.indexOf('chains') + 1)

    await act(async () => {
      await useAppStore.getState().bootstrap()
      useAppStore.setState({ proxies: sampleProxies })
    })

    // TrafficStatsPage defaults to physical NIC source and switches to proxy/combined
    const statsSpy = vi.spyOn(api, 'getTrafficStats')
    const statsView = render(<TrafficStatsPage />)
    await waitFor(() => expect(statsSpy).toHaveBeenCalledWith(expect.any(Array), 'nic'))
    expect(await screen.findByText(/网卡明细/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '代理转发流量' }))
    await waitFor(() => expect(statsSpy).toHaveBeenCalledWith(expect.any(Array), 'proxy'))
    expect(await screen.findByText('代理流量趋势')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '全量合并' }))
    await waitFor(() => expect(statsSpy).toHaveBeenCalledWith(expect.any(Array), 'combined'))
    statsView.unmount()

    // SettingsPage renders wallpaper card, lifecycle switches & WebDAV defaults
    const settingsView = render(<SettingsPage />)
    expect(screen.getByTestId('settings-wallpaper-card')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: /代理与内核/ }))
    expect(await screen.findByTestId('settings-lifecycle-card')).toBeInTheDocument()
    expect(screen.getByTestId('settings-backup-webdav-card')).toBeInTheDocument()
    expect(screen.getByLabelText('WebDAV 服务器地址')).toHaveValue('https://dav.jianguoyun.com/dav/')
    expect(screen.getByLabelText('WebDAV 备份目录')).toHaveValue('Prismline')
    // focusedFieldRef guards active WebDAV input against background settings updates
    const wdDirInput = screen.getByLabelText('WebDAV 备份目录')
    fireEvent.focus(wdDirInput)
    fireEvent.change(wdDirInput, { target: { value: 'MyCustomBackup' } })
    await act(async () => {
      const cur = useAppStore.getState().settings!
      useAppStore.setState({ settings: { ...cur, webdav: { ...cur.webdav, backupPath: 'OtherDir' } } })
    })
    expect(wdDirInput).toHaveValue('MyCustomBackup')
    fireEvent.blur(wdDirInput)
    settingsView.unmount()

    // ProxyPoolPage batch assign -> IPPure probe -> export formats & clipboard failure honesty
    render(<ProxyPoolPage />)
    fireEvent.click(screen.getByRole('button', { name: /一键批量分配节点/ }))
    expect(await screen.findByDisplayValue('20101')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /并发测速与 IPPure 验纯/ }))
    expect(await screen.findByText(/203\.0\.113\.50/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /导出端点/ }))
    const exportBox = (await screen.findByLabelText('导出的代理端点')) as HTMLTextAreaElement
    expect(exportBox.value).toContain('socks5://127.0.0.1:20101')
    fireEvent.click(screen.getByRole('button', { name: 'http://' }))
    expect(exportBox.value).toContain('http://127.0.0.1:20101')
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    expect(exportBox.value).toContain('"port": 20101')
    const prevClip = navigator.clipboard
    const prevExec = document.execCommand
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = vi.fn(() => false)
    try {
      fireEvent.click(screen.getByRole('button', { name: /复制全部/ }))
      await waitFor(() =>
        expect(useAppStore.getState().toast?.text).toBe('复制失败，请手动选中导出文本框复制')
      )
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: prevClip, configurable: true })
      document.execCommand = prevExec
    }
  })

  it('Round 18: unwraps clash/mihomo deep links reactively, edits rules inline, and supports single-port add with remark export', async () => {
    expect(
      unwrapSubscriptionDeepLink(
        'clash://install-config?url=https%3A%2F%2Fsub.example.com%2Fapi%3Ftoken%3D1'
      )
    ).toBe('https://sub.example.com/api?token=1')
    expect(
      unwrapSubscriptionDeepLink(
        'mihomo://install-config?url=https%3A%2F%2Fsub.example.com%2Fclash.yaml'
      )
    ).toBe('https://sub.example.com/clash.yaml')
    expect(
      unwrapSubscriptionDeepLink('clash://install-config?url=file%3A%2F%2F%2FC%3A%2Fsecret.yaml')
    ).toBeNull()
    expect(
      unwrapSubscriptionDeepLink(`clash://install-config?url=https://a.test/${'x'.repeat(4100)}`)
    ).toBeNull()

    await useAppStore.getState().bootstrap()
    const { setPendingDeepLinkUrl } = await import('../utils/deepLink')
    const profilesView = render(<ProfilesPage />)
    act(() => {
      setPendingDeepLinkUrl(
        'clash://install-config?url=https%3A%2F%2Flive-deep.example.com%2Fsub.yaml'
      )
    })
    expect(
      await screen.findByDisplayValue('https://live-deep.example.com/sub.yaml')
    ).toBeInTheDocument()
    profilesView.unmount()

    const rulesView = render(<RulesPage />)
    const payloadInput = screen.getByLabelText('匹配内容')
    fireEvent.change(payloadInput, { target: { value: 'inline-test.example.com' } })
    fireEvent.keyDown(payloadInput, { key: 'Enter' })
    const editBtn = await screen.findByLabelText('编辑覆写规则 inline-test.example.com')
    fireEvent.click(editBtn)
    const editInput = await screen.findByLabelText('编辑规则匹配内容')
    fireEvent.change(editInput, { target: { value: 'bad,comma.example.com' } })
    fireEvent.click(screen.getByLabelText('保存行内规则修改'))
    expect(useAppStore.getState().toast?.text).toContain('非法字符')
    fireEvent.change(editInput, { target: { value: 'edited-rule.example.com' } })
    fireEvent.click(screen.getByLabelText('保存行内规则修改'))
    expect(await screen.findByText('edited-rule.example.com')).toBeInTheDocument()
    expect(
      screen.getByLabelText('拖拽排序规则 edited-rule.example.com')
    ).toBeInTheDocument()
    rulesView.unmount()

    render(<ProxyPoolPage />)
    fireEvent.click(screen.getByRole('button', { name: /添加端口/ }))
    const remarkInput = await screen.findByLabelText(/端口 \d+ 备注/)
    fireEvent.change(remarkInput, { target: { value: 'US-Static' } })
    fireEvent.blur(remarkInput)
    fireEvent.click(screen.getByRole('button', { name: /导出端点/ }))
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    const exportBox = (await screen.findByLabelText('导出的代理端点')) as HTMLTextAreaElement
    expect(exportBox.value).toContain('"remark": "US-Static"')
  })

  it('Round 20: surfaces GLOBAL group in global mode, shows direct banner, locks URLTest click, and exposes TUN toggle on Dashboard', async () => {
    await useAppStore.getState().bootstrap()
    const selectSpy = vi.spyOn(api, 'selectProxy').mockResolvedValue()
    const curSettings = useAppStore.getState().settings!
    const curProxies = useAppStore.getState().proxies

    useAppStore.setState({
      settings: { ...curSettings, proxyMode: 'global', systemProxyEnabled: true },
      proxies: {
        ...curProxies,
        groups: [
          ...curProxies.groups,
          {
            name: 'AutoTest',
            groupType: 'URLTest',
            now: 'DIRECT',
            all: ['DIRECT'],
            icon: null,
            hidden: false
          }
        ],
        nodes: {
          ...curProxies.nodes,
          GLOBAL: {
            name: 'GLOBAL',
            proxyType: 'Selector',
            now: 'DIRECT',
            all: ['PROXY', 'DIRECT'],
            delay: null,
            dialerProxy: null,
            udp: true
          }
        }
      },
      proxyOpenGroups: { GLOBAL: true, AutoTest: true }
    })

    const proxiesView = render(<ProxiesPage />)
    expect(await screen.findByTestId('proxy-group-GLOBAL')).toBeInTheDocument()
    expect(screen.getByText('自动选路')).toBeInTheDocument()
    // Clicking node inside URLTest must NOT call selectProxy
    const autoGroup = screen.getByTestId('proxy-group-AutoTest')
    fireEvent.click(within(autoGroup).getByText('DIRECT'))
    expect(selectSpy).not.toHaveBeenCalled()

    act(() => {
      useAppStore.setState({ settings: { ...curSettings, proxyMode: 'rule' } })
    })
    expect(screen.queryByTestId('proxy-group-GLOBAL')).not.toBeInTheDocument()

    act(() => {
      useAppStore.setState({ settings: { ...curSettings, proxyMode: 'direct' } })
    })
    expect(await screen.findByText(/当前处于直连模式/)).toBeInTheDocument()
    expect(screen.queryByTestId('proxy-group-GLOBAL')).not.toBeInTheDocument()

    // Expand PROXY group so inline curation / fastest-node chips are accessible, then verify error toast guard
    const proxyToggle = screen.getByTestId('proxy-group-PROXY').querySelector('[role="button"]')!
    if (proxyToggle.getAttribute('aria-expanded') !== 'true') {
      fireEvent.click(proxyToggle)
    }
    selectSpy.mockRejectedValueOnce(new Error('切换节点被拒绝'))
    const fastestBtn = screen.getByLabelText('自动择优 PROXY')
    fireEvent.click(fastestBtn)
    await waitFor(() =>
      expect(useAppStore.getState().toast?.type).toBe('err')
    )
    expect(useAppStore.getState().toast?.text).not.toContain('已切换至最低延迟节点')
    proxiesView.unmount()

    render(<DashboardPage />)
    expect(await screen.findByLabelText('TUN 虚拟网卡开关')).toBeInTheDocument()
    selectSpy.mockRestore()
  })

  it('Round 21: auto-expands matching proxy groups on global search, searches concrete nodes in OutboundTargetPicker, and hands off cross-page filter intents', async () => {
    await useAppStore.getState().bootstrap()
    const curProxies = useAppStore.getState().proxies
    useAppStore.setState({
      settings: { ...useAppStore.getState().settings!, proxyMode: 'rule' },
      proxies: {
        ...curProxies,
        groups: [
          { name: 'GroupOne', groupType: 'Selector', now: 'Alpha', all: ['Alpha'], icon: null, hidden: false },
          { name: 'GroupTwo', groupType: 'Selector', now: 'TargetHK', all: ['TargetHK'], icon: null, hidden: false }
        ],
        nodes: {
          ...curProxies.nodes,
          Alpha: { name: 'Alpha', proxyType: 'SS', now: null, all: [], delay: 50, dialerProxy: null, udp: true },
          TargetHK: { name: 'TargetHK', proxyType: 'SS', now: null, all: [], delay: 32, dialerProxy: null, udp: true }
        }
      },
      proxyOpenGroups: { GroupOne: true, GroupTwo: false }
    })

    const proxiesView = render(<ProxiesPage />)
    const searchInput = screen.getByTestId('proxies-global-search')
    fireEvent.change(searchInput, { target: { value: 'TargetHK' } })
    expect(screen.queryByTestId('proxy-group-GroupOne')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '定位到 GroupOne' })).not.toBeInTheDocument()
    const groupTwoCard = screen.getByTestId('proxy-group-GroupTwo')
    expect(groupTwoCard).toBeInTheDocument()
    expect(screen.getByText('匹配 1')).toBeInTheDocument()
    // Interacting with header, keyboard, chevron, or locate chip while global search is active must not mutate persisted open state
    const groupTwoHeader = within(groupTwoCard).getAllByRole('button')[0]
    fireEvent.click(groupTwoHeader)
    fireEvent.keyDown(groupTwoHeader, { key: 'Enter' })
    const chevronBtn = within(groupTwoCard).getByRole('button', { name: '收起代理组' })
    expect(chevronBtn).toBeDisabled()
    fireEvent.click(chevronBtn)
    fireEvent.click(screen.getByRole('button', { name: '定位到 GroupTwo' }))
    expect(useAppStore.getState().proxyOpenGroups.GroupTwo).toBe(false)
    // Zero-match search hides dangling 快速定位 label
    fireEvent.change(searchInput, { target: { value: 'nonexistent-node-xyz' } })
    expect(screen.queryByText('快速定位：')).not.toBeInTheDocument()
    proxiesView.unmount()

    // Cross-page navigateWithFilter hands off query to RulesPage and matches raw/unquoted rule text
    const { VirtuosoMockContext } = await import('react-virtuoso')
    vi.spyOn(api, 'getRuntimeYaml').mockResolvedValueOnce(
      "rules:\n  - \"DOMAIN-SUFFIX,'quoted.example.com',PROXY\"\n  - 'DOMAIN-SUFFIX,other.example.com,DIRECT'\n"
    )
    act(() => {
      useAppStore.getState().navigateWithFilter('rules', 'DOMAIN-SUFFIX,quoted.example.com')
    })
    const rulesView = render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 40 }}>
        <RulesPage />
      </VirtuosoMockContext.Provider>
    )
    expect(await screen.findByDisplayValue('DOMAIN-SUFFIX,quoted.example.com')).toBeInTheDocument()
    expect(await screen.findByText("'quoted.example.com'")).toBeInTheDocument()
    expect(screen.queryByText('other.example.com')).not.toBeInTheDocument()
    rulesView.unmount()

    // Real Mihomo CamelCase rule kind drill-down matches hyphenated YAML rules
    vi.spyOn(api, 'getRuntimeYaml').mockResolvedValueOnce(
      "rules:\n  - \"DOMAIN-SUFFIX,'quoted.example.com',PROXY\"\n  - 'DOMAIN-SUFFIX,other.example.com,DIRECT'\n"
    )
    act(() => {
      useAppStore.getState().navigateWithFilter('rules', 'DomainSuffix,quoted.example.com')
    })
    const camelRulesView = render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 40 }}>
        <RulesPage />
      </VirtuosoMockContext.Provider>
    )
    expect(await screen.findByText("'quoted.example.com'")).toBeInTheDocument()
    expect(screen.queryByText('other.example.com')).not.toBeInTheDocument()
    camelRulesView.unmount()

    // OutboundTargetPicker searches concrete nodes across groups even when initialized on owning group (value="Alpha")
    const onPickTarget = vi.fn()
    const pickerView = render(
      <OutboundTargetPicker
        value="Alpha"
        proxies={useAppStore.getState().proxies}
        chains={[]}
        ariaLabel="测试出口选择"
        onChange={onPickTarget}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '测试出口选择' }))
    const pickerSearch = await screen.findByPlaceholderText('筛选代理组或具体节点...')
    fireEvent.change(pickerSearch, { target: { value: 'TargetHK' } })
    const targetOpt = await screen.findByRole('option', { name: /TargetHK/ })
    expect(within(targetOpt).getByText('(GroupTwo)')).toBeInTheDocument()
    fireEvent.click(targetOpt)
    expect(onPickTarget).toHaveBeenCalledWith('TargetHK')
    pickerView.unmount()

    // getSynthesizedChainNodeNames registers both unprefixed and prefixed synthesized nodes for duplicate chain names
    const dupSnapshot = {
      ...useAppStore.getState().proxies,
      groups: [
        ...useAppStore.getState().proxies.groups,
        { name: '⛓ 链式代理', groupType: 'Selector', now: 'Dup', all: ['Dup', '⛓ Dup'], icon: null, hidden: false }
      ],
      nodes: {
        ...useAppStore.getState().proxies.nodes,
        Dup: { name: 'Dup', proxyType: 'SS', now: null, all: [], delay: 40, dialerProxy: 'Alpha', udp: true },
        '⛓ Dup': { name: '⛓ Dup', proxyType: 'SS', now: null, all: [], delay: 42, dialerProxy: 'TargetHK', udp: true }
      }
    }
    const synthSet = getSynthesizedChainNodeNames(dupSnapshot, [
      { id: 'c1', name: 'Dup', dialerProxy: 'Alpha', landingNode: 'TargetHK', enabled: true, note: '' },
      { id: 'c2', name: 'Dup', dialerProxy: 'TargetHK', landingNode: 'Alpha', enabled: true, note: '' }
    ])
    expect(synthSet.has('Dup')).toBe(true)
    expect(synthSet.has('⛓ Dup')).toBe(true)

    // Validate in-place order parity on appRouting.ts: editing c1 keeps index 0 ('Dup') so c2 keeps index 1 ('⛓ Dup')
    const collidingChains = [
      { id: 'c1', name: 'Dup', dialerProxy: 'Alpha', landingNode: 'TargetHK', enabled: true, note: '' },
      { id: 'c2', name: 'Dup', dialerProxy: '⛓ Dup', landingNode: 'Alpha', enabled: true, note: '' }
    ]
    const cycleErr = validateChainRuleCandidate(
      { id: 'c1', name: 'Dup', dialerProxy: 'Alpha', landingNode: 'TargetHK', enabled: true },
      collidingChains,
      useAppStore.getState().proxies
    )
    expect(cycleErr).toMatch(/自循环/)
    // Appending a new chain with the same name after c1 produces no collision with c1's slot
    expect(
      validateChainRuleCandidate(
        { name: 'Dup', dialerProxy: 'Alpha', landingNode: 'TargetHK', enabled: true },
        [collidingChains[0]],
        useAppStore.getState().proxies
      )
    ).toBeNull()

    // ConnectionsPage Direct= filter pill toggles aria-pressed and IP-only detail modal offers IP-CIDR /32 quick rule
    vi.spyOn(api, 'getConnections').mockResolvedValue([
      {
        id: 'ip-direct-1',
        host: '',
        sniffHost: '',
        destinationIp: '198.51.100.42',
        destinationPort: '443',
        sourceIp: '127.0.0.1',
        sourcePort: '51000',
        inboundIp: '127.0.0.1',
        inboundName: 'mixed',
        interfaceName: 'WLAN',
        dnsMode: 'normal',
        connType: 'HTTP',
        network: 'tcp',
        process: 'curl.exe',
        processPath: 'C:\\Windows\\System32\\curl.exe',
        rule: 'MATCH',
        rulePayload: '',
        chains: ['DIRECT'],
        upload: 100,
        download: 200,
        start: new Date().toISOString()
      }
    ])
    const connView = render(<ConnectionsPage />)
    const directBtn = await screen.findByRole('button', { name: 'Direct=1' })
    expect(directBtn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(directBtn)
    expect(directBtn).toHaveAttribute('aria-pressed', 'true')
    const ipRowText = await screen.findByText('198.51.100.42:443')
    fireEvent.doubleClick(ipRowText)
    expect(await screen.findByText('IP-CIDR,198.51.100.42/32,no-resolve')).toBeInTheDocument()
    connView.unmount()
  })

  it('Round 22: clipboard fallback hides secret URLs, profile delta/clone/deep-link, pool group scope/search/clear modal, persistent rule draft/no-resolve/override, and stale app target health', async () => {
    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    // 1. inspectRouteTargetHealth guards followRules & Object.prototype keys
    const snap = useAppStore.getState().proxies
    expect(inspectRouteTargetHealth({ kind: 'followRules' }, snap, []).healthy).toBe(true)
    expect(
      inspectRouteTargetHealth({ kind: 'proxyNode', group: 'Missing', node: 'toString' }, snap, []).healthy
    ).toBe(false)

    // 2. ProfilesPage: clipboard failure hides raw URL, single refresh passes undefined useProxy + shows delta, clone & deep-link work
    const secretUrl = 'https://secret.example.com/sub?token=ultra-secret-r22'
    const baseProfile = {
      id: 'p-r22',
      name: 'R22机场',
      url: secretUrl,
      proxyCount: 10,
      groupCount: 2,
      ruleCount: 100,
      chainedCount: 0,
      providerCount: 0,
      updatedAt: '2026-12-19T00:00:00Z',
      useProxy: true,
      autoUpdate: true,
      updateIntervalHours: 24,
      uploadBytes: 0,
      downloadBytes: 0,
      totalBytes: 0,
      expireTs: null,
      webPageUrl: null
    }
    useAppStore.setState({ profiles: { activeId: 'p-r22', profiles: [baseProfile] } })
    const getProfSpy = vi.spyOn(api, 'listProfiles').mockResolvedValue({ activeId: 'p-r22', profiles: [baseProfile] })
    const prevClip = navigator.clipboard
    const prevExec = document.execCommand
    const writeTextMock = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: writeTextMock } })
    document.execCommand = vi.fn(() => false)
    const profView = render(<ProfilesPage />)
    try {
      fireEvent.click(screen.getByRole('button', { name: '更多操作 R22机场' }))
      fireEvent.click(await screen.findByText('复制订阅链接'))
      await waitFor(() => expect(useAppStore.getState().toast?.type).toBe('err'))
      expect(useAppStore.getState().toast?.text).not.toContain('ultra-secret-r22')
      expect(useAppStore.getState().toast?.text).not.toContain('https://secret.example.com')

      // Success path for prismline:// deep link
      writeTextMock.mockResolvedValueOnce(undefined)
      fireEvent.click(screen.getByRole('button', { name: '更多操作 R22机场' }))
      fireEvent.click(await screen.findByText('复制 prismline:// 深链接'))
      await waitFor(() =>
        expect(writeTextMock).toHaveBeenCalledWith(
          `prismline://install-config?url=${encodeURIComponent(secretUrl)}&name=${encodeURIComponent('R22机场')}`
        )
      )

      // Clone profile
      const yamlSpy = vi.spyOn(api, 'getProfileYaml').mockResolvedValueOnce('proxies: []\n')
      const importSpy = vi.spyOn(api, 'importProfileYaml').mockResolvedValueOnce({
        activeId: 'p-r22',
        profiles: [baseProfile]
      })
      fireEvent.click(screen.getByRole('button', { name: '更多操作 R22机场' }))
      fireEvent.click(await screen.findByText('克隆副本'))
      await waitFor(() => expect(importSpy).toHaveBeenCalledWith('R22机场 (副本)', 'proxies: []\n'))
      yamlSpy.mockRestore()
      importSpy.mockRestore()

      // Single-card refresh preserves per-profile useProxy by passing undefined & prints delta
      const updSpy = vi.spyOn(api, 'updateProfileUrl').mockResolvedValueOnce({
        activeId: 'p-r22',
        profiles: [{ ...baseProfile, proxyCount: 12, groupCount: 2, ruleCount: 95 }]
      })
      const updBtn = await screen.findByRole('button', { name: '更新订阅 R22机场' })
      await waitFor(() => expect(updBtn).not.toBeDisabled())
      fireEvent.click(updBtn)
      await waitFor(() => expect(updSpy).toHaveBeenCalledWith('p-r22', undefined))
      await waitFor(() => expect(useAppStore.getState().toast?.text).toContain('节点 12 (+2)'))
      expect(useAppStore.getState().toast?.text).toContain('规则 95 (-5)')
      updSpy.mockRestore()
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClip })
      document.execCommand = prevExec
      getProfSpy.mockRestore()
      profView.unmount()
    }

    // 3. ProxyPoolPage: unassigned-first add, keyword search, and clear-all Modal confirmation
    const poolProxies = {
      groups: [
        { name: 'GroupAlpha', groupType: 'Selector', now: 'NodeA1', all: ['NodeA1', 'NodeA2'], icon: null, hidden: false },
        { name: 'GroupBeta', groupType: 'Selector', now: 'NodeB1', all: ['NodeB1'], icon: null, hidden: false }
      ],
      nodes: {
        NodeA1: { name: 'NodeA1', proxyType: 'SS', now: null, all: [], delay: 20, dialerProxy: null, udp: true },
        NodeA2: { name: 'NodeA2', proxyType: 'SS', now: null, all: [], delay: 30, dialerProxy: null, udp: true },
        NodeB1: { name: 'NodeB1', proxyType: 'SS', now: null, all: [], delay: 40, dialerProxy: null, udp: true }
      },
      coreRunning: false
    }
    let storedPool: import('../types/sparklex').ProxyPoolConfig = {
      enabled: true,
      startPort: 20201,
      listenHost: '127.0.0.1',
      protocol: 'mixed',
      authUser: '',
      authPass: '',
      maxRiskScore: 65,
      autoDisableHighRisk: false,
      entries: [
        {
          id: 'pe-1',
          port: 20201,
          proxyName: 'NodeA1',
          enabled: true,
          remark: 'alpha-one',
          lastDelayMs: 20,
          lastExitIp: null,
          checkedAt: null
        }
      ]
    }
    const getPoolSpy = vi.spyOn(api, 'getProxyPool').mockImplementation(async () => structuredClone(storedPool))
    const savePoolSpy = vi.spyOn(api, 'saveProxyPool').mockImplementation(async (next) => {
      storedPool = structuredClone(next)
      return structuredClone(next)
    })
    useAppStore.setState({ proxies: poolProxies })
    const poolView = render(<ProxyPoolPage />)
    await screen.findByDisplayValue('alpha-one')
    // Adding a port picks first unassigned node (NodeA2), skipping NodeA1
    fireEvent.click(screen.getByRole('button', { name: '添加端口' }))
    await waitFor(() => expect(savePoolSpy).toHaveBeenCalled())
    expect(storedPool.entries.some((e) => e.proxyName === 'NodeA2')).toBe(true)
    // Search filters entries
    const poolSearch = screen.getByLabelText('筛选代理池端口')
    fireEvent.change(poolSearch, { target: { value: 'alpha-one' } })
    expect(screen.getByText('匹配 1 / 2 个端口映射')).toBeInTheDocument()
    fireEvent.change(poolSearch, { target: { value: '' } })
    // Clear all requires confirmation Modal (cancel keeps entries; confirm clears)
    fireEvent.click(screen.getByRole('button', { name: '清空全部端口' }))
    expect(await screen.findByText('确认清空全部端口')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(storedPool.entries).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '清空全部端口' }))
    fireEvent.click(await screen.findByRole('button', { name: '确认清空' }))
    await waitFor(() => expect(storedPool.entries).toHaveLength(0))
    savePoolSpy.mockRestore()
    getPoolSpy.mockRestore()
    poolView.unmount()

    // 4. RulesPage: override button stages supported rules only, inline no-resolve toggles, draft persists across unmount/remount, and save clears draft cleanly
    const { VirtuosoMockContext } = await import('react-virtuoso')
    const rtYamlSpy = vi.spyOn(api, 'getRuntimeYaml').mockResolvedValue(
      'rules:\n  - IP-CIDR,203.0.113.0/24,PROXY\n  - RULE-SET,ads,REJECT\n  - PROCESS-NAME,foo.exe,DIRECT\n'
    )
    useAppStore.setState({ userRules: [] })
    const rView1 = render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 40 }}>
        <RulesPage />
      </VirtuosoMockContext.Provider>
    )
    const overrideBtn = await screen.findByRole('button', { name: '覆写规则 IP-CIDR 203.0.113.0/24' })
    expect(screen.queryByRole('button', { name: '覆写规则 RULE-SET ads' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '覆写规则 PROCESS-NAME foo.exe' })).not.toBeInTheDocument()
    fireEvent.click(overrideBtn)
    const noResolveBtn = await screen.findByRole('button', { name: '切换 203.0.113.0/24 的 no-resolve' })
    expect(noResolveBtn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(noResolveBtn)
    expect(noResolveBtn).toHaveAttribute('aria-pressed', 'true')
    rView1.unmount()
    const rView2 = render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 40 }}>
        <RulesPage />
      </VirtuosoMockContext.Provider>
    )
    expect(await screen.findByText('草稿未保存')).toBeInTheDocument()
    expect(
      await screen.findByRole('button', { name: '切换 203.0.113.0/24 的 no-resolve' })
    ).toHaveAttribute('aria-pressed', 'true')
    let lastSavedRules: import('../types/sparklex').UserRuleOverride[] = []
    const saveRulesSpy = vi.spyOn(api, 'saveUserRules').mockImplementation(async (next) => {
      lastSavedRules = structuredClone(next)
      return structuredClone(next)
    })
    const refreshRulesSpy = vi.spyOn(api, 'listUserRules').mockImplementation(async () => structuredClone(lastSavedRules))
    fireEvent.click(screen.getByRole('button', { name: '保存并热重载' }))
    await waitFor(() => expect(saveRulesSpy).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText('草稿未保存')).not.toBeInTheDocument())
    saveRulesSpy.mockRestore()
    refreshRulesSpy.mockRestore()
    rtYamlSpy.mockRestore()
    rView2.unmount()

    // 5. AppProxyPage: stale target alert, sort selector, and delete confirmation Modal
    const delAppSpy = vi.spyOn(api, 'deleteAppRule').mockResolvedValueOnce([])
    useAppStore.setState({
      settings: { ...useAppStore.getState().settings!, appSplitMode: 'auto' },
      appRules: [
        {
          id: 'low-hit-rule',
          name: 'AlphaLow',
          matchKind: 'processName',
          matchValue: 'alphalow.exe',
          exePath: null,
          iconDataUrl: null,
          category: 'custom',
          enabled: true,
          includeChildren: true,
          killSwitch: false,
          allowQuic: true,
          bypassTailscale: false,
          bypassLanDirect: false,
          cmdlinePattern: null,
          target: { kind: 'direct' },
          verifiedHits: 5,
          lastExitIp: null
        },
        {
          id: 'stale-rule-1',
          name: 'StaleApp',
          matchKind: 'processName',
          matchValue: 'staleapp.exe',
          exePath: null,
          iconDataUrl: null,
          category: 'custom',
          enabled: true,
          includeChildren: true,
          killSwitch: false,
          allowQuic: true,
          bypassTailscale: false,
          bypassLanDirect: false,
          cmdlinePattern: null,
          target: { kind: 'proxyNode', group: 'GoneGroup', node: 'GoneNode' },
          verifiedHits: 42,
          lastExitIp: null
        }
      ]
    })
    const appView = render(<AppProxyPage />)
    expect(await screen.findByText('目标已失效')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '修复首个失效规则' })).toBeInTheDocument()
    // Sort by hits descending moves StaleApp (42) ahead of AlphaLow (5)
    fireEvent.click(screen.getByRole('button', { name: '应用列表排序' }))
    fireEvent.click(await screen.findByRole('option', { name: '命中次数优先' }))
    const catalog = screen.getByTestId('app-catalog-container')
    const txt = catalog.textContent ?? ''
    expect(txt.indexOf('StaleApp')).toBeLessThan(txt.indexOf('AlphaLow'))
    fireEvent.click(screen.getByRole('button', { name: '删除规则 StaleApp' }))
    expect(delAppSpy).not.toHaveBeenCalled()
    expect(await screen.findByText('确认删除应用分流规则')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(delAppSpy).toHaveBeenCalledWith('stale-rule-1'))
    delAppSpy.mockRestore()
    appView.unmount()
  })

  it('Round 23: Modal focus trap & restore, keyboard card activation, Toolbox Enter submit, desktop shortcuts, Logs inline log-level, and destructive confirm modals', async () => {
    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    // 1. Modal focus trap, Escape guard, and focus restore
    function ModalHarness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            打开测试弹窗
          </button>
          <Modal open={open} title="焦点测试弹窗" onClose={() => setOpen(false)}>
            <button type="button">内部按钮A</button>
            <button type="button">内部按钮B</button>
          </Modal>
        </div>
      )
    }
    const mView = render(<ModalHarness />)
    const trigger = screen.getByRole('button', { name: '打开测试弹窗' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: '焦点测试弹窗' })
    expect(dialog).toBeInTheDocument()
    const closeBtn = within(dialog).getByRole('button', { name: '关闭弹窗' })
    const btnB = within(dialog).getByRole('button', { name: '内部按钮B' })
    await waitFor(() => expect(document.activeElement).toBe(closeBtn))
    // Shift+Tab from first wraps to last; Tab from last wraps to first
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(btnB)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(closeBtn)
    // IME composing Escape must not close modal
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(screen.getByRole('dialog', { name: '焦点测试弹窗' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '焦点测试弹窗' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)
    mView.unmount()

    // 2. Layout global shortcuts: Ctrl+F focuses data-page-search, Ctrl+B toggles sidebar, Ctrl+, opens settings
    const lView = render(
      <Layout>
        <input type="text" data-page-search="true" aria-label="页内搜索" />
      </Layout>
    )
    const pageSearch = screen.getByLabelText('页内搜索')
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true })
    expect(document.activeElement).toBe(pageSearch)
    // Ctrl+B inside input must NOT toggle sidebar
    const prevCollapsed = useAppStore.getState().sidebarCollapsed
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(useAppStore.getState().sidebarCollapsed).toBe(prevCollapsed)
    ;(document.activeElement as HTMLElement)?.blur()
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(useAppStore.getState().sidebarCollapsed).toBe(!prevCollapsed)
    fireEvent.keyDown(window, { key: ',', ctrlKey: true })
    expect(useAppStore.getState().page).toBe('settings')
    useAppStore.setState({ sidebarCollapsed: prevCollapsed, page: 'dashboard' })
    lView.unmount()

    // 3. ProxiesPage selectable ProxyNodeCard button activation (zero nested-interactive)
    const origProxies = useAppStore.getState().proxies
    const origOpenGroups = useAppStore.getState().proxyOpenGroups
    const origChains = useAppStore.getState().chains
    const selectSpy = vi.spyOn(api, 'selectProxy').mockResolvedValue(undefined)
    useAppStore.setState({
      settings: { ...useAppStore.getState().settings!, proxyMode: 'rule' },
      proxies: {
        groups: [{ name: 'KeyGroup', groupType: 'Selector', now: 'N1', all: ['N1', 'N2'], icon: null, hidden: false }],
        nodes: {
          N1: { name: 'N1', proxyType: 'SS', now: null, all: [], delay: 20, dialerProxy: null, udp: true },
          N2: { name: 'N2', proxyType: 'SS', now: null, all: [], delay: 25, dialerProxy: null, udp: true }
        },
        coreRunning: true
      },
      proxyOpenGroups: { KeyGroup: true }
    })
    const pxView = render(<ProxiesPage />)
    const n2Btn = screen.getByRole('button', { name: /^N2\b/ })
    expect(n2Btn).toHaveAttribute('aria-pressed', 'false')
    expect(within(n2Btn).queryByRole('button')).not.toBeInTheDocument()
    fireEvent.click(n2Btn)
    await waitFor(() => expect(selectSpy).toHaveBeenCalledWith('KeyGroup', 'N2'))
    selectSpy.mockRestore()
    pxView.unmount()

    // 4. ToolboxPage Enter submit on DNS input passes domain argument
    const dnsSpy = vi.spyOn(api, 'probeDnsHijack').mockResolvedValue({
      host: 'example.org',
      localIps: ['20.205.243.166'],
      dohIps: ['20.205.243.166'],
      fakeIpDetected: false,
      loopbackDetected: false,
      ipv6Present: false,
      hijackSuspected: false,
      provider: 'AliDNS DoH',
      latencyMs: 25,
      summary: '一致'
    })
    const tbView = render(<ToolboxPage />)
    const dnsInput = screen.getByPlaceholderText('输入域名，例如 github.com / openai.com')
    fireEvent.change(dnsInput, { target: { value: 'example.org' } })
    fireEvent.keyDown(dnsInput, { key: 'Enter' })
    await waitFor(() => expect(dnsSpy).toHaveBeenCalledWith('example.org'))
    dnsSpy.mockRestore()
    tbView.unmount()

    // 5. LogsPage inline log-level selector updates settings
    const saveSettingsSpy = vi.spyOn(api, 'saveSettings').mockImplementation(async (s) => s)
    const logView = render(<LogsPage />)
    fireEvent.click(screen.getByRole('button', { name: '内核日志级别' }))
    fireEvent.click(await screen.findByRole('option', { name: 'log: debug' }))
    await waitFor(() =>
      expect(saveSettingsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ advanced: expect.objectContaining({ logLevel: 'debug' }) })
      )
    )
    saveSettingsSpy.mockRestore()
    logView.unmount()

    // 6. SettingsPage reset confirmation Modal (cancel must not save) & ChainsPage delete confirmation Modal
    const saveResetSpy = vi.spyOn(api, 'saveSettings').mockImplementation(async (s) => s)
    const setView = render(<SettingsPage />)
    fireEvent.click(screen.getByRole('button', { name: '恢复默认定制' }))
    expect(await screen.findByText('确认恢复默认定制')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByText('确认恢复默认定制')).not.toBeInTheDocument()
    expect(saveResetSpy).not.toHaveBeenCalled()
    saveResetSpy.mockRestore()
    setView.unmount()

    const delChainSpy = vi.spyOn(api, 'deleteChain').mockResolvedValue([])
    useAppStore.setState({
      chains: [{ id: 'ch-r23', name: 'ChainR23', landingNode: 'N2', dialerProxy: 'N1', enabled: true, note: '' }]
    })
    const chView = render(<ChainsPage />)
    fireEvent.click(screen.getByRole('button', { name: '删除 ChainR23' }))
    expect(delChainSpy).not.toHaveBeenCalled()
    expect(await screen.findByText('确认删除链式代理')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(delChainSpy).toHaveBeenCalledWith('ch-r23'))
    delChainSpy.mockRestore()
    chView.unmount()

    // 7. ProfilesPage Ctrl+S inside non-modal vs card button aria-pressed (zero nested-interactive)
    const origProfiles = useAppStore.getState().profiles
    useAppStore.setState({
      profiles: {
        activeId: 'p-1',
        profiles: [
          {
            id: 'p-1',
            name: 'KeyProfile',
            url: null,
            proxyCount: 1,
            groupCount: 1,
            ruleCount: 1,
            chainedCount: 0,
            providerCount: 0,
            updatedAt: '2026-12-19T00:00:00Z',
            useProxy: false,
            autoUpdate: false,
            updateIntervalHours: null,
            uploadBytes: 0,
            downloadBytes: 0,
            totalBytes: 0,
            expireTs: null,
            webPageUrl: null
          }
        ]
      }
    })
    const pfView = render(<ProfilesPage />)
    const pfBtn = screen.getByRole('button', { name: 'KeyProfile' })
    expect(pfBtn).toHaveAttribute('aria-pressed', 'true')
    expect(within(pfBtn).queryByRole('button')).not.toBeInTheDocument()
    pfView.unmount()
    useAppStore.setState({
      proxies: origProxies,
      proxyOpenGroups: origOpenGroups,
      chains: origChains,
      profiles: origProfiles
    })
  })

  it('Round 26: renders exact Sparkle proxy group header icons and auto-triggers Toolbox exit matrix with OSM map', async () => {
    const prevProxies = useAppStore.getState().proxies
    const prevOpenGroups = useAppStore.getState().proxyOpenGroups
    const prevSettings = useAppStore.getState().settings
    resetToolboxMatrixCacheForTests()
    try {
      await act(async () => {
        await useAppStore.getState().bootstrap()
        useAppStore.setState({
          proxies: sampleProxies,
          proxyOpenGroups: { PROXY: true }
        })
      })

      // 1. Exact Sparkle group header icons order: count pill -> search -> locate -> speed -> arrowBack
      const pxView = render(<ProxiesPage />)
      const actions = screen.getByTestId('proxy-group-actions-PROXY')
      expect(screen.getByTestId('proxy-group-count-PROXY')).toHaveTextContent(
        String(sampleProxies.groups[0].all.length)
      )
      const svgs = Array.from(actions.querySelectorAll('svg'))
      expect(svgs.map((el) => el.getAttribute('viewBox'))).toEqual([
        '0 0 512 512', // FaSearch
        '0 0 512 512', // FaLocationCrosshairs
        '0 0 24 24',   // MdOutlineSpeed
        '0 0 512 512'  // IoIosArrowBack
      ])
      expect(svgs[3].getAttribute('class')).toContain('-rotate-90')
      // WAI-ARIA: no nested interactive buttons inside the group title role="button"
      const titleToggle = screen.getByTestId('proxy-group-PROXY').querySelector('[role="button"]')!
      expect(within(titleToggle as HTMLElement).queryAllByRole('button')).toHaveLength(0)
      pxView.unmount()

      // 2. ToolboxPage auto-runs exit matrix on mount, renders interactive OSM map, and re-runs on node & mode changes
      const exitSpy = vi.spyOn(api, 'checkExitIp')
      const matrixSpy = vi.spyOn(api, 'runConnectivityMatrix')
      const tbView = render(<ToolboxPage />)

      await waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(2), { timeout: 2000 })
      expect(matrixSpy).toHaveBeenCalledTimes(2)
      expect(await screen.findByTestId('ippure-map')).toBeInTheDocument()
      expect(screen.getByTestId('ippure-map-coords')).toHaveTextContent('1.35, 103.82')

      // Toggle to direct physical exit map (SegmentedTabs ARIA tab role)
      const directTab = screen.getByRole('tab', { name: '直连物理出口' })
      expect(directTab).toHaveAttribute('aria-selected', 'false')
      fireEvent.click(directTab)
      expect(directTab).toHaveAttribute('aria-selected', 'true')
      expect(await screen.findByTestId('ippure-direct-ip-value')).toHaveTextContent('198.51.100.10')
      expect(screen.getByTestId('ippure-map-coords')).toHaveTextContent('28.68, 115.85')

      // Mask toggle masks IP & map coordinates on both views
      fireEvent.click(screen.getByRole('button', { name: '脱敏隐藏 IP 与地图' }))
      expect(screen.getByTestId('ippure-map-coords')).toHaveTextContent('**.**, **.**')
      fireEvent.click(screen.getByRole('tab', { name: '代理出口 IPPure' }))
      expect(screen.getByText(/直连：198\.51\.\*\.\*/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '显示完整 IP 与地图' }))

      // Changing selected node re-triggers exit matrix automatically
      await act(async () => {
        const cur = useAppStore.getState().proxies
        useAppStore.setState({
          proxies: {
            ...cur,
            groups: cur.groups.map((g, i) => (i === 0 ? { ...g, now: 'HK-Edge' } : g))
          }
        })
      })
      await waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(4), { timeout: 2000 })

      // Changing proxy mode re-triggers exit matrix automatically
      await act(async () => {
        const curS = useAppStore.getState().settings!
        useAppStore.setState({ settings: { ...curS, proxyMode: 'global' } })
      })
      await waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(6), { timeout: 2000 })

      // Manual click still works immediately anytime
      fireEvent.click(screen.getByRole('button', { name: '一键实测出口与站点' }))
      await waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(8))

      tbView.unmount()
    } finally {
      resetToolboxMatrixCacheForTests()
      useAppStore.setState({
        proxies: prevProxies,
        proxyOpenGroups: prevOpenGroups,
        settings: prevSettings
      })
    }
  })

  it('Round 27: supports PC NIC selector dropdown, clickable NIC pills/rows, and virtual adapter selection', async () => {
    const statsSpy = vi.spyOn(api, 'getTrafficStats')
    const view = render(<TrafficStatsPage />)
    try {
      await waitFor(() => expect(statsSpy).toHaveBeenCalledWith(expect.any(Array), 'nic'))
      expect(await screen.findByTestId('traffic-nic-select')).toBeInTheDocument()

      // Select single virtual NIC via custom CSelect dropdown
      fireEvent.click(screen.getByRole('button', { name: '选择电脑网卡' }))
      fireEvent.click(await screen.findByRole('option', { name: /et_mesh0/ }))
      await waitFor(() =>
        expect(statsSpy).toHaveBeenCalledWith(expect.any(Array), 'nic', 'et_mesh0')
      )
      expect(await screen.findByText('网卡流量趋势 · et_mesh0')).toBeInTheDocument()

      // Combined mode displays selected NIC in heading
      fireEvent.click(screen.getByRole('button', { name: '全量合并' }))
      expect(await screen.findByText('全量流量趋势 · et_mesh0')).toBeInTheDocument()

      // Proxy mode clears NIC highlight and shows clear note
      fireEvent.click(screen.getByRole('button', { name: '代理转发流量' }))
      expect(await screen.findByText('代理模式下不按网卡过滤（选网卡将切回网卡口径）')).toBeInTheDocument()
      const etPillInProxy = screen.getByRole('button', { name: /et_mesh0（虚拟）/ })
      expect(etPillInProxy).toHaveAttribute('aria-pressed', 'false')

      // Clicking NIC pill from proxy mode switches back to nic mode and activates it
      const callsBeforeProxyClick = statsSpy.mock.calls.length
      fireEvent.click(etPillInProxy)
      await waitFor(() => expect(statsSpy.mock.calls.length).toBeGreaterThan(callsBeforeProxyClick))
      expect(statsSpy.mock.calls.at(-1)?.[1]).toBe('nic')
      expect(statsSpy.mock.calls.at(-1)?.[2]).toBe('et_mesh0')
      expect(await screen.findByText('网卡流量趋势 · et_mesh0')).toBeInTheDocument()

      // Clicking active NIC pill toggles back to all_physical (2-arg call)
      const callsBeforeReset = statsSpy.mock.calls.length
      fireEvent.click(screen.getByRole('button', { name: /et_mesh0（虚拟）/ }))
      await waitFor(() => expect(statsSpy.mock.calls.length).toBeGreaterThan(callsBeforeReset))
      expect(statsSpy.mock.calls.at(-1)).toHaveLength(2)
      expect(await screen.findByText('电脑网卡流量趋势')).toBeInTheDocument()

      // Clicking Ethernet button inside NIC breakdown table cell keeps native <tr> row semantics
      const ethBtn = within(screen.getByRole('table')).getByRole('button', { name: /^以太网/ })
      expect(ethBtn.tagName).toBe('BUTTON')
      fireEvent.click(ethBtn)
      await waitFor(() => expect(statsSpy).toHaveBeenCalledWith(expect.any(Array), 'nic', '以太网'))
      expect(ethBtn).toHaveAttribute('aria-pressed', 'true')
    } finally {
      view.unmount()
    }
  })

  it('Round 29: renders frameless custom window controls and supports 0-100 wallpaper and card glass settings', async () => {
    const normZero = normalizeAdvancedCustomization({
      wallpaperOpacityPct: 0,
      wallpaperBlurPx: 0,
      cardOpacityPct: 0,
      cardBlurPx: 0,
      shellOpacityPct: 0
    })
    expect(normZero.wallpaperOpacityPct).toBe(0)
    expect(normZero.wallpaperBlurPx).toBe(0)
    expect(normZero.cardOpacityPct).toBe(0)
    expect(normZero.cardBlurPx).toBe(0)
    expect(normZero.shellOpacityPct).toBe(0)

    const normMax = normalizeAdvancedCustomization({
      wallpaperOpacityPct: 100,
      wallpaperBlurPx: 100,
      cardOpacityPct: 100,
      cardBlurPx: 100,
      shellOpacityPct: 100
    })
    expect(normMax.wallpaperOpacityPct).toBe(100)
    expect(normMax.wallpaperBlurPx).toBe(100)
    expect(normMax.cardOpacityPct).toBe(100)
    expect(normMax.cardBlurPx).toBe(100)
    expect(normMax.shellOpacityPct).toBe(100)

    const normBad = normalizeAdvancedCustomization({
      wallpaperOpacityPct: false as unknown as number,
      wallpaperBlurPx: '   ' as unknown as number,
      cardOpacityPct: [] as unknown as number
    })
    expect(normBad.wallpaperOpacityPct).toBe(18)
    expect(normBad.wallpaperBlurPx).toBe(12)
    expect(normBad.cardOpacityPct).toBe(100)

    const prevSettings = useAppStore.getState().settings
    const prevSkin = localStorage.getItem('prismline-skin')
    const saveSpy = vi.spyOn(api, 'saveSettings').mockImplementation(async (s) => s)
    const minSpy = vi.spyOn(api, 'windowMinimize').mockResolvedValue()
    const maxSpy = vi.spyOn(api, 'windowToggleMaximize').mockResolvedValue(true)
    const closeSpy = vi.spyOn(api, 'windowClose').mockResolvedValue()
    const view = render(<Layout><div>body</div></Layout>)
    const sView = render(<SettingsPage />)
    try {
      const controls = screen.getByTestId('frameless-window-controls')
      expect(controls.parentElement).toHaveClass('h-full')
      expect(within(controls).getByRole('button', { name: '最小化窗口' })).toBeInTheDocument()
      expect(within(controls).getByRole('button', { name: '最大化窗口' })).toBeInTheDocument()
      expect(within(controls).getByRole('button', { name: '关闭窗口' })).toBeInTheDocument()

      fireEvent.click(within(controls).getByRole('button', { name: '最小化窗口' }))
      fireEvent.click(within(controls).getByRole('button', { name: '最大化窗口' }))
      await waitFor(() => expect(controls).toHaveClass('h-full'))
      expect(within(controls).getByRole('button', { name: '向下还原窗口' })).toHaveClass('h-full')
      fireEvent.click(within(controls).getByRole('button', { name: '关闭窗口' }))
      await waitFor(() => expect(minSpy).toHaveBeenCalledTimes(1))
      expect(maxSpy).toHaveBeenCalledTimes(1)
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // Turn on preset wallpaper and verify full 0-100 range sliders
      fireEvent.click(screen.getByRole('button', { name: '精选预设' }))
      await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1))
      const wpOpacitySlider = await screen.findByLabelText('壁纸不透明度')
      const wpBlurSlider = screen.getByLabelText('壁纸模糊度')
      const cardOpacitySlider = screen.getByLabelText('卡片不透明度')
      const cardBlurSlider = screen.getByLabelText('卡片毛玻璃模糊度')
      const shellOpacitySlider = screen.getByLabelText('侧栏与顶栏不透明度')
      for (const s of [wpOpacitySlider, wpBlurSlider, cardOpacitySlider, cardBlurSlider, shellOpacitySlider]) {
        expect(s).toHaveAttribute('aria-valuemin', '0')
        expect(s).toHaveAttribute('aria-valuemax', '100')
      }
      fireEvent.click(screen.getByRole('button', { name: '清透穿透' }))
      await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2))
      expect(cardOpacitySlider).toHaveAttribute('aria-valuenow', '58')
      expect(cardBlurSlider).toHaveAttribute('aria-valuenow', '14')
    } finally {
      sView.unmount()
      view.unmount()
      await act(async () => {
        await Promise.resolve()
      })
      for (const prop of [
        '--card-opacity',
        '--card-subtle-opacity',
        '--shell-opacity',
        '--card-blur',
        '--shell-blur',
        '--popover-blur'
      ]) {
        document.documentElement.style.removeProperty(prop)
      }
      if (prevSkin === null) localStorage.removeItem('prismline-skin')
      else localStorage.setItem('prismline-skin', prevSkin)
      useAppStore.setState({ settings: prevSettings })
    }
  })

  it('Round 30: startup SWR warm cache avoids refetch twitch on mount and usePointerReorder spawns floating clone with FLIP', async () => {
    resetRuntimeWarmCacheForTests()
    const prevAuditReport = useAppStore.getState().auditReport
    await useAppStore.getState().bootstrap()
    const auditSpy = vi.spyOn(api, 'runSixLayerAudit')
    const snapsSpy = vi.spyOn(api, 'listRepairSnapshots')
    const wdSpy = vi.spyOn(api, 'getWinDivertStatus')
    const telemetrySpy = vi.spyOn(api, 'getLiveTelemetry')

    await warmBaselineAudit(false)
    await warmLiveTelemetry(false)
    expect(auditSpy).toHaveBeenCalledTimes(1)
    expect(snapsSpy).toHaveBeenCalledTimes(1)
    expect(wdSpy).toHaveBeenCalledTimes(1)
    expect(telemetrySpy).toHaveBeenCalledTimes(1)

    const tbView = render(<ToolboxPage />)
    const dashView = render(<DashboardPage />)
    try {
      await act(async () => {
        await Promise.resolve()
      })
      // Entering Toolbox while baseline audit cache is warm must NOT re-scan automatically
      expect(auditSpy).toHaveBeenCalledTimes(1)
      expect(snapsSpy).toHaveBeenCalledTimes(1)
      expect(wdSpy).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('toolbox-widget-env-audit')).toBeInTheDocument()

      // Explicit manual refresh forces a fresh audit scan and surfaces errors visibly
      auditSpy.mockRejectedValueOnce(new Error('audit boom'))
      fireEvent.click(screen.getByRole('button', { name: '重新扫描' }))
      await waitFor(() => expect(auditSpy).toHaveBeenCalledTimes(2))
      expect(await screen.findByText(/基线扫描失败：.*audit boom/)).toBeInTheDocument()
    } finally {
      tbView.unmount()
      dashView.unmount()
      resetRuntimeWarmCacheForTests()
      useAppStore.setState({ auditReport: prevAuditReport })
    }

    // warmEgressProbe must NOT reuse an in-flight promise from a different routeSignature
    let resolveA!: (v: Awaited<ReturnType<typeof api.probeEgressAndAi>>) => void
    let resolveB!: (v: Awaited<ReturnType<typeof api.probeEgressAndAi>>) => void
    const egressSpy = vi
      .spyOn(api, 'probeEgressAndAi')
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r }))
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r }))
    const pA = warmEgressProbe('auto', 'sig-A', false)
    const pB = warmEgressProbe('auto', 'sig-B', false)
    resolveA({
      viaProxy: true,
      provider: 'test',
      ip: '1.1.1.1',
      country: 'US',
      countryCode: 'US',
      checkedAtMs: Date.now(),
      aiChecks: [],
      errors: []
    })
    resolveB({
      viaProxy: true,
      provider: 'test',
      ip: '2.2.2.2',
      country: 'SG',
      countryCode: 'SG',
      checkedAtMs: Date.now(),
      aiChecks: [],
      errors: []
    })
    const [resA, resB] = await Promise.all([pA, pB])
    expect(egressSpy).toHaveBeenCalledTimes(2)
    expect(resA).toBeNull()
    expect(resB?.ip).toBe('2.2.2.2')
    resetRuntimeWarmCacheForTests()

    // CF Monitor-style floating translucent clone + underlying placeholder + FLIP animation
    const onReorder = vi.fn()
    let currentOrder: string[] = ['x', 'y']
    function FlipHarness() {
      const reorder = usePointerReorder({
        groupId: 'r30-flip',
        items: ['x', 'y'],
        onReorder,
        holdMs: 0,
        slopPx: 2
      })
      const order = reorder.previewOrder ?? ['x', 'y']
      currentOrder = order
      return (
        <div data-testid="r30-list-root">
          {order.map((id) => (
            <div key={id} data-testid={`r30-${id}`} {...reorder.bindDragSource(id)}>
              {id}
            </div>
          ))}
        </div>
      )
    }

    const flipView = render(<FlipHarness />)
    const elX = screen.getByTestId('r30-x')
    const elY = screen.getByTestId('r30-y')
    elX.getBoundingClientRect = () => {
      const left = currentOrder.indexOf('x') * 120
      return { left, top: 0, right: left + 100, bottom: 50, width: 100, height: 50, x: left, y: 0, toJSON() {} } as DOMRect
    }
    elY.getBoundingClientRect = () => {
      const left = currentOrder.indexOf('y') * 120
      return { left, top: 0, right: left + 100, bottom: 50, width: 100, height: 50, x: left, y: 0, toJSON() {} } as DOMRect
    }

    const yAnimate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null })) as unknown as typeof elY.animate
    elY.animate = yAnimate

    const hadOwnEfp = Object.prototype.hasOwnProperty.call(document, 'elementsFromPoint')
    const origEfp = document.elementsFromPoint
    document.elementsFromPoint = (x: number) => (x >= 120 ? [elY] : [elX])
    try {
      fireEvent(elX, new MouseEvent('pointerdown', { button: 0, clientX: 20, clientY: 20, bubbles: true }))
      fireEvent(window, new MouseEvent('pointermove', { clientX: 190, clientY: 20, bubbles: true }))

      const clone = document.body.querySelector('.sx-drag-floating-preview') as HTMLElement | null
      expect(clone).not.toBeNull()
      expect(clone?.hasAttribute('data-testid')).toBe(false)
      expect(clone?.hasAttribute('data-reorder-id')).toBe(false)
      expect(clone?.hasAttribute('data-reorder-group')).toBe(false)
      expect(clone?.hasAttribute('inert')).toBe(true)
      expect(clone?.style.transform).toContain('translate3d(170px, 0px, 0)')
      expect(elX).toHaveAttribute('data-reorder-dragging', 'true')
      expect(yAnimate).toHaveBeenCalledTimes(1)
      expect(yAnimate).toHaveBeenCalledWith(
        [{ transform: 'translate3d(120px, 0px, 0)' }, { transform: 'translate3d(0, 0, 0)' }],
        expect.objectContaining({ duration: 220 })
      )

      fireEvent(window, new MouseEvent('pointerup', { clientX: 190, clientY: 20, bubbles: true }))
      await waitFor(() => expect(onReorder).toHaveBeenCalledWith(['y', 'x']))
      await waitFor(() => expect(document.body.querySelector('.sx-drag-floating-preview')).toBeNull())
    } finally {
      if (hadOwnEfp) {
        document.elementsFromPoint = origEfp
      } else {
        Reflect.deleteProperty(document, 'elementsFromPoint')
      }
      flipView.unmount()
    }
  })

  it('Round 31: non-blocking concurrent speed tests, Sparkle numeric delays, and customizable IPPure node card fields', async () => {
    resetNodeProbeCacheForTests()
    const prevSettings = useAppStore.getState().settings
    const prevProxies = useAppStore.getState().proxies
    const prevOpenGroups = useAppStore.getState().proxyOpenGroups
    await useAppStore.getState().bootstrap()

    let resolveGroup1!: (v: Record<string, number>) => void
    const testGroupSpy = vi
      .spyOn(api, 'testGroupDelay')
      .mockImplementationOnce(() => new Promise((r) => { resolveGroup1 = r }))
      .mockResolvedValueOnce({ 'SG-Fast': 77 })
    const selectSpy = vi.spyOn(api, 'selectProxy').mockResolvedValue()
    const ippureSpy = vi.spyOn(api, 'probeProxyNodeIppure').mockResolvedValue({
      ip: '203.0.113.50',
      country: 'Singapore',
      countryCode: 'SG',
      city: 'Singapore',
      asn: 'AS142433',
      isp: 'Example Cloud LLC',
      org: 'Example Cloud LLC',
      riskScore: 12,
      purityScore: 88,
      riskLevel: '极低风险',
      networkType: 'residential',
      isNative: true,
      isResidential: true,
      latitude: 1.35,
      longitude: 103.82,
      viaProxy: true,
      error: null
    })

    const customProxies = {
      coreRunning: false,
      groups: [
        { name: 'Group-A', groupType: 'Selector', now: 'HK-One', all: ['HK-One', 'JP-Dead'], icon: null, hidden: false },
        { name: 'Group-B', groupType: 'Selector', now: 'SG-Fast', all: ['SG-Fast'], icon: null, hidden: false }
      ],
      nodes: {
        'HK-One': { name: 'HK-One', proxyType: 'Hysteria2', now: null, all: [], delay: 102, dialerProxy: null, udp: true },
        'JP-Dead': { name: 'JP-Dead', proxyType: 'Hysteria2', now: null, all: [], delay: 0, dialerProxy: null, udp: true },
        'SG-Fast': { name: 'SG-Fast', proxyType: 'Vless', now: null, all: [], delay: null, dialerProxy: null, udp: true }
      }
    }
    vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(customProxies)
    vi.spyOn(api, 'getCachedNodeIppure').mockResolvedValue({})

    useAppStore.setState({
      proxies: customProxies,
      proxyOpenGroups: { 'Group-A': true, 'Group-B': true }
    })

    const view = render(<ProxiesPage />)
    try {
      // Sparkle-style right-aligned numeric delay (no "ms" suffix) and timeout text
      const delayBtnA = screen.getByLabelText('测速节点 HK-One')
      expect(delayBtnA.textContent).toBe('102')
      expect(delayBtnA).toHaveAttribute('title', '延迟 102 ms · 点击重新测速')
      expect(screen.getByLabelText('测速节点 JP-Dead').textContent).toBe('超时')

      // Verify TS normalizeAdvancedCustomization parity for proxyNodeFields (keeps explicit empty, drops unknown)
      expect(normalizeAdvancedCustomization({ proxyNodeFields: ['purity', 'bogus', 'ip', 'purity'] }).proxyNodeFields).toEqual(['purity', 'ip'])
      expect(normalizeAdvancedCustomization({ proxyNodeFields: [] }).proxyNodeFields).toEqual([])

      // Start Group-A speed test (remains pending) -> Group-B, all-test, pick-fastest, and node selection stay enabled!
      fireEvent.click(screen.getByLabelText('测速策略组 Group-A'))
      expect(screen.getByLabelText('测速策略组 Group-A')).toBeDisabled()
      expect(screen.getByLabelText('测速策略组 Group-B')).not.toBeDisabled()
      expect(screen.getByRole('button', { name: '全部测速' })).not.toBeDisabled()
      expect(screen.getByLabelText('自动择优 Group-A')).not.toBeDisabled()

      fireEvent.click(screen.getByLabelText('测速策略组 Group-B'))
      await waitFor(() => expect(testGroupSpy).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.getByLabelText('测速节点 SG-Fast').textContent).toBe('77'))

      // Switching nodes while Group-A is still testing must succeed immediately
      fireEvent.click(within(screen.getByTestId('proxy-group-Group-B')).getByRole('button', { name: /^SG-Fast/ }))
      await waitFor(() => expect(selectSpy).toHaveBeenCalledWith('Group-B', 'SG-Fast'))

      resolveGroup1({ 'HK-One': 85, 'JP-Dead': 0 })
      await waitFor(() => expect(screen.getByLabelText('测速节点 HK-One').textContent).toBe('85'))
      expect(screen.getByLabelText('测速策略组 Group-A')).not.toBeDisabled()

      // Non-blocking batch IPPure probe populates IP/ASN/risk/tags/purity on node cards
      fireEvent.click(screen.getByTestId('proxies-batch-ippure-btn'))
      await waitFor(() => expect(ippureSpy).toHaveBeenCalled())
      expect((await screen.findAllByText('203.0.113.50')).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/AS142433/).length).toBeGreaterThan(0)
      expect(screen.getAllByText('12% 极低风险').length).toBeGreaterThan(0)
      expect(screen.getAllByText('原生 IP').length).toBeGreaterThan(0)
      expect(screen.getAllByText('住宅 IP').length).toBeGreaterThan(0)
      expect(screen.getAllByText('88%').length).toBeGreaterThan(0)

      // Toggle off IP field via ModuleCustomizerPopover and verify it disappears from cards
      const customizer = screen.getByTestId('proxies-node-fields-customizer')
      fireEvent.click(within(customizer).getByRole('button', { name: '卡片字段' }))
      fireEvent.click(await screen.findByRole('button', { name: '隐藏 出口 IP' }))
      await waitFor(() => expect(screen.queryByText('203.0.113.50')).not.toBeInTheDocument())
      expect(screen.getAllByText(/AS142433/).length).toBeGreaterThan(0)

      // Move tags above risk via popover up button and verify card DOM order updates while purity stays full-width bottom bar
      const moveTagsUp = screen.getByRole('button', { name: '上移 IP 属性标签' })
      fireEvent.click(moveTagsUp)
      await waitFor(() => {
        const hkCard = screen.getByLabelText('测速节点 HK-One').closest('.group\\/card') as HTMLElement
        const fields = Array.from(hkCard.querySelectorAll('[data-node-field]')).map((el) =>
          el.getAttribute('data-node-field')
        )
        expect(fields.indexOf('tags')).toBeGreaterThan(-1)
        expect(fields.indexOf('tags')).toBeLessThan(fields.indexOf('risk'))
        expect(fields[fields.length - 1]).toBe('purity')
      })
    } finally {
      view.unmount()
      ippureSpy.mockRestore()
      resetNodeProbeCacheForTests()
      resetMockNodeIppureCacheForTests()
      await act(async () => {
        await useAppStore.getState().patchAdvanced({
          proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
          proxyNodeLayout: structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)
        })
      })
      useAppStore.setState({
        settings: prevSettings,
        proxies: prevProxies,
        proxyOpenGroups: prevOpenGroups
      })
    }
  })

  it('Round 33: zero-suspense instant page nav with SWR warm cache, always-rectangular caption buttons, and zero-bounce async reorder latch', async () => {
    resetRuntimeWarmCacheForTests()
    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    const appView = render(<App />)
    try {
      const controls = await screen.findByTestId('frameless-window-controls')
      const header = appView.container.querySelector('header')!
      expect(header).toHaveClass('pr-0')
      expect(controls).toHaveClass('sx-win-controls', 'h-full', 'gap-0', 'pl-0')
      const minBtn = within(controls).getByRole('button', { name: '最小化窗口' })
      const maxBtn = within(controls).getByRole('button', { name: '最大化窗口' })
      const closeBtn = within(controls).getByRole('button', { name: '关闭窗口' })
      for (const b of [minBtn, maxBtn, closeBtn]) {
        expect(b).toHaveClass('sx-win-btn', 'h-full', 'rounded-none')
      }
      expect(closeBtn).toHaveClass('sx-win-btn-close')

      // Pre-warm page caches after mount bootstrap and verify zero Suspense fallback flash when switching pages
      await act(async () => {
        await Promise.all([
          warmAppPicker(true),
          warmDefaultTrafficStats(true),
          warmRulesRuntime(useAppStore.getState().profiles.activeId, true),
          warmSystemConnections(true),
          warmProxyPool(true),
          warmLogsSnapshot(true)
        ])
      })

      // Switch across heavy pages and assert zero Suspense module loading fallback text
      fireEvent.click(screen.getByRole('button', { name: '应用分流' }))
      expect(screen.queryByText('正在加载页面模块...')).not.toBeInTheDocument()
      expect(screen.getAllByText(/扫描|已配置/).length).toBeGreaterThan(0)

      fireEvent.click(screen.getByRole('button', { name: '流量统计' }))
      expect(screen.queryByText('正在加载页面模块...')).not.toBeInTheDocument()
      expect(screen.getByText('电脑网卡流量趋势')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '实时连接' }))
      expect(screen.queryByText('正在加载页面模块...')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '分流规则' }))
      expect(screen.queryByText('正在加载页面模块...')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '运行日志' }))
      expect(screen.queryByText('正在加载页面模块...')).not.toBeInTheDocument()
      expect(screen.getByText(/Mock preview mode active/)).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '多端口代理池' }))
      expect(screen.queryByText('正在加载页面模块...')).not.toBeInTheDocument()
      await act(async () => {
        await Promise.resolve()
      })
    } finally {
      appView.unmount()
      resetRuntimeWarmCacheForTests()
    }

    // 1a. Authoritative setCachedProxyPool bumps seq so an older in-flight warmProxyPool cannot overwrite it
    let resolveStalePool!: (v: Awaited<ReturnType<typeof api.getProxyPool>>) => void
    const poolSpy = vi
      .spyOn(api, 'getProxyPool')
      .mockImplementationOnce(() => new Promise((r) => { resolveStalePool = r }))
    try {
      const staleWarm = warmProxyPool(true)
      const authoritativePool = {
        enabled: true,
        startPort: 22345,
        listenHost: '127.0.0.1' as const,
        protocol: 'mixed' as const,
        authUser: '',
        authPass: '',
        maxRiskScore: 55,
        autoDisableHighRisk: false,
        entries: []
      }
      setCachedProxyPool(authoritativePool)
      resolveStalePool({ ...authoritativePool, startPort: 19999 })
      await staleWarm
      expect(getCachedProxyPool()?.startPort).toBe(22345)
    } finally {
      poolSpy.mockRestore()
      resetRuntimeWarmCacheForTests()
    }

    // 1b. TrafficStats manual refresh surfaces error even when warm cache already exists
    await warmDefaultTrafficStats(true)
    const tfView = render(<TrafficStatsPage />)
    await act(async () => {
      await Promise.resolve()
    })
    const errSpy = vi.spyOn(api, 'getTrafficStats').mockRejectedValueOnce(new Error('nic boom'))
    try {
      const refreshBtn = screen.getByRole('button', { name: '刷新' })
      fireEvent.click(refreshBtn)
      await waitFor(() =>
        expect(useAppStore.getState().toast?.text).toContain('nic boom')
      )
    } finally {
      errSpy.mockRestore()
      tfView.unmount()
      resetRuntimeWarmCacheForTests()
    }

    // 1c. Failed queued settings write must NOT contaminate the subsequent queued patch
    const origSettings = useAppStore.getState().settings!
    const origPort = origSettings.mixedPort
    const origNote = origSettings.brandSubtitle
    const saveSpy = vi
      .spyOn(api, 'saveSettings')
      .mockRejectedValueOnce(new Error('port invalid'))
      .mockImplementationOnce(async (s) => s)
    try {
      const p1 = useAppStore.getState().patchSettings({ mixedPort: 19988 }).catch(() => undefined)
      const p2 = useAppStore.getState().patchSettings({ brandSubtitle: 'R33-OK' })
      await Promise.all([p1, p2])
      expect(saveSpy).toHaveBeenCalledTimes(2)
      expect(saveSpy.mock.calls[1]?.[0].mixedPort).toBe(origPort)
      expect(saveSpy.mock.calls[1]?.[0].brandSubtitle).toBe('R33-OK')
      expect(useAppStore.getState().settings?.mixedPort).toBe(origPort)
      expect(useAppStore.getState().settings?.brandSubtitle).toBe('R33-OK')
    } finally {
      saveSpy.mockRestore()
      await act(async () => {
        await useAppStore.getState().patchSettings({ mixedPort: origPort, brandSubtitle: origNote })
      })
    }

    // 2. Async reorder latch: pointerup keeps ['b', 'a', 'c'] on EVERY render until parent updates items
    const renderedOrders: string[] = []
    let resolveAsyncCommit!: () => void
    function AsyncReorderHarness() {
      const [items, setItems] = useState(['a', 'b', 'c'])
      const reorder = usePointerReorder({
        groupId: 'r33-latch',
        items,
        holdMs: 0,
        slopPx: 2,
        onReorder: (next) => {
          resolveAsyncCommit = () => setItems(next)
        }
      })
      const visible = reorder.previewOrder ?? items
      renderedOrders.push(visible.join(','))
      return (
        <div>
          {visible.map((id) => (
            <div key={id} data-testid={`r33-item-${id}`} {...reorder.bindDragSource(id)}>
              {id}
            </div>
          ))}
        </div>
      )
    }

    const rView = render(<AsyncReorderHarness />)
    const getItemsRect = (id: string) => {
      const orderStr = renderedOrders[renderedOrders.length - 1] ?? 'a,b,c'
      const idx = orderStr.split(',').indexOf(id)
      const left = idx * 120
      return {
        left,
        top: 0,
        right: left + 100,
        bottom: 40,
        width: 100,
        height: 40,
        x: left,
        y: 0,
        toJSON() {}
      } as DOMRect
    }
    const elA = screen.getByTestId('r33-item-a')
    const elB = screen.getByTestId('r33-item-b')
    const elC = screen.getByTestId('r33-item-c')
    elA.getBoundingClientRect = () => getItemsRect('a')
    elB.getBoundingClientRect = () => getItemsRect('b')
    elC.getBoundingClientRect = () => getItemsRect('c')

    const hadOwnEfp = Object.prototype.hasOwnProperty.call(document, 'elementsFromPoint')
    const origEfp = document.elementsFromPoint
    document.elementsFromPoint = (x: number) => (x >= 120 && x < 240 ? [elB] : [elA])
    try {
      fireEvent(elA, new MouseEvent('pointerdown', { button: 0, clientX: 20, clientY: 20, bubbles: true }))
      fireEvent(window, new MouseEvent('pointermove', { clientX: 190, clientY: 20, bubbles: true }))
      expect(renderedOrders[renderedOrders.length - 1]).toBe('b,a,c')

      // Capture renders right from pointerup through async parent update
      const upIdx = renderedOrders.length
      fireEvent(window, new MouseEvent('pointerup', { clientX: 190, clientY: 20, bubbles: true }))
      expect(renderedOrders.slice(upIdx).every((ord) => ord === 'b,a,c')).toBe(true)
      expect(renderedOrders[renderedOrders.length - 1]).toBe('b,a,c')
      expect(document.body.querySelector('.sx-drag-floating-preview')).toBeNull()

      // Simulate async IPC completing later
      expect(typeof resolveAsyncCommit).toBe('function')
      await act(async () => {
        resolveAsyncCommit()
      })
      expect(renderedOrders[renderedOrders.length - 1]).toBe('b,a,c')
      expect(renderedOrders.slice(upIdx)).not.toContain('a,b,c')
    } finally {
      if (hadOwnEfp) {
        document.elementsFromPoint = origEfp
      } else {
        Reflect.deleteProperty(document, 'elementsFromPoint')
      }
      rView.unmount()
    }
  })

  it('Round 34: renders offline SVG flags, symmetric purity bar, right-aligned risk/tags, left server IP fallback, and fixed preset card slots', async () => {
    resetNodeProbeCacheForTests()
    const prevProxies = useAppStore.getState().proxies
    const prevOpenGroups = useAppStore.getState().proxyOpenGroups
    const prevSettings = useAppStore.getState().settings
    const prevProfiles = useAppStore.getState().profiles
    await useAppStore.getState().bootstrap()

    // 1. FlagText handles multi-flag Regional Indicator emoji pairs AND plain country prefixes/names without altering accessible text
    const multiFlagText = '\u{1F1ED}\u{1F1F0}\u{1F1F8}\u{1F1EC}\u{1F1EF}\u{1F1F5}\u{1F1FA}\u{1F1F8}|自有VPS'
    const ftView = render(<FlagText text={multiFlagText} inferMissingFlag />)
    expect(
      Array.from(ftView.container.querySelectorAll('[data-flag-code]')).map((el) =>
        el.getAttribute('data-flag-code')
      )
    ).toEqual(['HK', 'SG', 'JP', 'US'])
    expect(ftView.container.textContent).toBe('|自有VPS')
    ftView.unmount()

    const falsePosView = render(
      <>
        <FlagText text="My Custom Profile" inferMissingFlag />
        <FlagText text="Google Chrome" inferMissingFlag />
        <FlagText text="Indiana Relay" inferMissingFlag />
        <FlagText text="MY PROFILE" inferMissingFlag />
        <FlagText text="GIA CN2 Line" inferMissingFlag />
      </>
    )
    expect(falsePosView.container.querySelectorAll('[data-flag-code]')).toHaveLength(0)
    falsePosView.unmount()

    const singleEmojiView = render(<FlagText text={'\u{1F1F8}\u{1F1EC} 01'} inferMissingFlag />)
    expect(
      Array.from(singleEmojiView.container.querySelectorAll('[data-flag-code]')).map((el) =>
        el.getAttribute('data-flag-code')
      )
    ).toEqual(['SG'])
    singleEmojiView.unmount()

    const roView = render(<FlagText text="罗马尼亚 布加勒斯特 01" inferMissingFlag />)
    expect(roView.container.querySelector('[data-flag-code]')?.getAttribute('data-flag-code')).toBe('RO')
    roView.unmount()

    // 2. ProxiesPage & ProfilesPage show SVG flags while keeping ARIA button names clean
    const sgProxies = {
      coreRunning: false,
      groups: [
        {
          name: multiFlagText,
          groupType: 'Selector',
          now: 'SG|SG-HY2 · 新加坡',
          all: ['SG|SG-HY2 · 新加坡', '美国圣何塞03 | 链式'],
          icon: null,
          hidden: false
        }
      ],
      nodes: {
        'SG|SG-HY2 · 新加坡': {
          name: 'SG|SG-HY2 · 新加坡',
          proxyType: 'Hysteria2',
          now: null,
          all: [],
          delay: 78,
          dialerProxy: null,
          udp: true,
          server: '203.0.113.50'
        },
        '美国圣何塞03 | 链式': {
          name: '美国圣何塞03 | 链式',
          proxyType: 'Vless',
          now: null,
          all: [],
          delay: null,
          dialerProxy: multiFlagText,
          udp: true,
          server: '198.51.100.42'
        }
      }
    }
    vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(sgProxies)
    vi.spyOn(api, 'getCachedNodeIppure').mockResolvedValue({})
    useAppStore.setState({
      settings: prevSettings
        ? {
            ...prevSettings,
            advanced: {
              ...normalizeAdvancedCustomization(prevSettings.advanced),
              proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
              proxyNodeLayout: structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)
            }
          }
        : prevSettings,
      proxies: sgProxies,
      proxyOpenGroups: { [multiFlagText]: true },
      profiles: {
        activeId: 'pf-hk',
        profiles: [
          {
            id: 'pf-hk',
            name: '\u{1F1ED}\u{1F1F0}|HK-VPS 专线',
            url: 'https://example.com/sub.yaml',
            updatedAt: new Date().toISOString(),
            useProxy: false,
            autoUpdate: false,
            updateIntervalHours: 24,
            uploadBytes: 0,
            downloadBytes: 0,
            totalBytes: 0,
            expireTs: null,
            webPageUrl: null,
            proxyCount: 2,
            groupCount: 1,
            chainedCount: 1,
            ruleCount: 0,
            providerCount: 0
          }
        ]
      }
    })

    const pxView = render(<ProxiesPage />)
    const pfView = render(<ProfilesPage />)
    try {
      // Unprobed card STILL reserves all enabled field slots + displays node.server on left
      const sgCard = screen.getByLabelText('测速节点 SG|SG-HY2 · 新加坡').closest('.group\\/card') as HTMLElement
      expect(sgCard).toBeTruthy()
      const fieldNames = Array.from(sgCard.querySelectorAll('[data-node-field]')).map((el) =>
        el.getAttribute('data-node-field')
      )
      expect(fieldNames).toEqual([
        'title',
        'protocol',
        'location',
        'ip',
        'asn',
        'delay',
        'risk',
        'tags',
        'purity'
      ])
      expect(within(sgCard).getByText('位置待探测')).toBeInTheDocument()
      expect(within(sgCard).getByText('203.0.113.50')).toBeInTheDocument()
      expect(within(sgCard).getByText('风险待测')).toBeInTheDocument()
      expect(within(sgCard).getByText('属性待测')).toBeInTheDocument()
      expect(within(sgCard).getByText('--%')).toBeInTheDocument()
      const sgSelectBtn = within(sgCard).getByRole('button', { name: /^SG\|SG-HY2 · 新加坡$/ })
      expect(sgSelectBtn).toBeInTheDocument()
      expect(sgCard.getAttribute('title')).toBeNull()
      expect(sgSelectBtn.getAttribute('title')).toBeNull()
      // Zero nested buttons inside select button
      expect(within(sgSelectBtn).queryByRole('button')).not.toBeInTheDocument()

      // Left column contains title/protocol/location/ip/asn; right column contains delay/risk/tags; purity is full-width outside both columns
      const riskSlot = sgCard.querySelector('[data-node-field="risk"]') as HTMLElement
      const ipSlot = sgCard.querySelector('[data-node-field="ip"]') as HTMLElement
      const puritySlot = sgCard.querySelector('[data-node-field="purity"]') as HTMLElement
      expect(riskSlot.parentElement?.className).toContain('items-end')
      expect(ipSlot.parentElement?.className).toContain('flex-1')
      expect(puritySlot.className).toContain('w-full')
      expect(puritySlot.contains(ipSlot.parentElement)).toBe(false)
      expect(ipSlot.parentElement?.parentElement).not.toBe(puritySlot.parentElement)

      // Flag SVG rendered for HK/SG/JP/US group header, US chained node, and HK profile card
      expect(pxView.container.querySelectorAll('[data-flag-code="SG"]').length).toBeGreaterThan(0)
      expect(pxView.container.querySelectorAll('[data-flag-code="US"]').length).toBeGreaterThan(0)
      expect(pfView.container.querySelectorAll('[data-flag-code="HK"]').length).toBeGreaterThan(0)
    } finally {
      pxView.unmount()
      pfView.unmount()
      resetNodeProbeCacheForTests()
      useAppStore.setState({
        proxies: prevProxies,
        proxyOpenGroups: prevOpenGroups,
        settings: prevSettings,
        profiles: prevProfiles
      })
    }
  })

  it('Round 35: displays resolved first-hop proxy attribution and invalidates chained probe cache on first-hop switch', async () => {
    const prevProxies = useAppStore.getState().proxies
    const prevOpenGroups = useAppStore.getState().proxyOpenGroups
    const prevSettings = useAppStore.getState().settings
    const prevChains = useAppStore.getState().chains

    const mockIppureSpy = vi.spyOn(api, 'probeProxyNodeIppure').mockImplementation(async (name) => ({
      ip: name === 'SG-Entry' ? '203.0.113.50' : name === 'US-Home' ? '23.1.2.3' : '23.9.9.9',
      country: 'United States',
      countryCode: name === 'SG-Entry' ? 'SG' : 'US',
      region: null,
      city: null,
      asn: 'AS12345',
      org: 'Example ISP',
      isp: null,
      riskScore: 10,
      purityScore: 90,
      riskLevel: '极低风险',
      networkType: '住宅',
      isNative: true,
      isResidential: true,
      latitude: null,
      longitude: null,
      viaProxy: true,
      error: null
    }))
    const selectSpy = vi.spyOn(api, 'selectProxy').mockResolvedValue(undefined)

    resetNodeProbeCacheForTests()
    useAppStore.setState({
      settings: prevSettings
        ? {
            ...prevSettings,
            advanced: normalizeAdvancedCustomization({
              ...prevSettings.advanced,
              proxyNodeFields: [...PROXY_NODE_FIELD_IDS]
            })
          }
        : prevSettings,
      proxyOpenGroups: { FirstHop: true, ExitGroup: true },
      proxies: {
        coreRunning: true,
        groups: [
          {
            name: 'FirstHop',
            groupType: 'Selector',
            now: 'SG-Entry',
            all: ['SG-Entry', 'HK-Entry'],
            hidden: false,
            icon: null
          },
          {
            name: 'ExitGroup',
            groupType: 'Selector',
            now: 'US-Home',
            all: ['US-Home', 'US-Hop2'],
            hidden: false,
            icon: null
          }
        ],
        nodes: {
          FirstHop: {
            name: 'FirstHop',
            proxyType: 'Selector',
            now: 'SG-Entry',
            all: ['SG-Entry', 'HK-Entry'],
            delay: null,
            dialerProxy: null,
            udp: true
          },
          ExitGroup: {
            name: 'ExitGroup',
            proxyType: 'Selector',
            now: 'US-Home',
            all: ['US-Home', 'US-Hop2'],
            delay: null,
            dialerProxy: null,
            udp: true
          },
          'SG-Entry': {
            name: 'SG-Entry',
            proxyType: 'Hysteria2',
            now: null,
            all: [],
            delay: 75,
            dialerProxy: null,
            udp: true,
            server: '203.0.113.50'
          },
          'HK-Entry': {
            name: 'HK-Entry',
            proxyType: 'Hysteria2',
            now: null,
            all: [],
            delay: 55,
            dialerProxy: null,
            udp: true,
            server: '45.1.2.3'
          },
          'US-Home': {
            name: 'US-Home',
            proxyType: 'Vless',
            now: null,
            all: [],
            delay: 185,
            dialerProxy: 'FirstHop',
            udp: true,
            server: '23.1.2.3'
          },
          'US-Hop2': {
            name: 'US-Hop2',
            proxyType: 'Vless',
            now: null,
            all: [],
            delay: 240,
            dialerProxy: 'US-Home',
            udp: true,
            server: '23.9.9.9'
          }
        }
      },
      chains: [
        {
          id: 'ch-firsthop',
          name: 'FirstHop-US',
          dialerProxy: 'FirstHop',
          landingNode: 'US-Home',
          dialerGroup: null,
          landingGroup: null,
          enabled: true,
          note: 'test chain'
        }
      ]
    })

    const pxView = render(<ProxiesPage />)
    const chView = render(<ChainsPage />)
    try {
      // ProxiesPage shows resolved "经由 FirstHop → SG-Entry" attribution
      const usCard = within(pxView.container)
        .getByLabelText('测速节点 US-Home')
        .closest('.group\\/card') as HTMLElement
      expect(usCard).toBeTruthy()
      expect(usCard.textContent).toContain('经由')
      expect(usCard.textContent).toContain('FirstHop')
      expect(usCard.textContent).toContain('→')
      expect(usCard.textContent).toContain('SG-Entry')
      expect(within(usCard).getByTitle('前置跳板: FirstHop → SG-Entry')).toBeInTheDocument()

      // ChainsPage custom tab shows exact "FirstHop → SG-Entry" pill
      expect(within(chView.container).getByTitle('FirstHop → SG-Entry')).toBeInTheDocument()
      // Hover tooltip popup removed in R38; card itself carries attribution without popup
      expect(screen.queryByTestId('proxy-tooltip-US-Home')).not.toBeInTheDocument()

      // Seed nodeProbeCache AFTER ProxiesPage mount so mount-time setActiveNodeProbeProfile doesn't wipe it
      await act(async () => {
        await probeSingleNodeIppure('SG-Entry', true)
        await probeSingleNodeIppure('US-Home', true)
        await probeSingleNodeIppure('US-Hop2', true)
      })
      expect(Object.keys(getNodeProbeSnapshot().entries).sort()).toEqual([
        'SG-Entry',
        'US-Home',
        'US-Hop2'
      ])

      // Switching FirstHop to HK-Entry invalidates transitive chained nodes while preserving direct SG-Entry
      fireEvent.click(within(pxView.container).getByRole('button', { name: /^HK-Entry$/ }))
      await waitFor(() => expect(selectSpy).toHaveBeenCalledWith('FirstHop', 'HK-Entry'))
      await waitFor(() => {
        const snap = getNodeProbeSnapshot()
        expect(snap.entries['SG-Entry']?.ip).toBe('203.0.113.50')
        expect(snap.entries['US-Home']).toBeUndefined()
        expect(snap.entries['US-Hop2']).toBeUndefined()
      })

      // In-flight single probe & hydrateCachedNodeIppure invalidated mid-flight must NOT repopulate US-Home
      let resolveLateProbe!: (info: ExitIpInfo) => void
      mockIppureSpy.mockImplementationOnce(
        () =>
          new Promise<ExitIpInfo>((resolve) => {
            resolveLateProbe = resolve
          })
      )
      const lateTask = probeSingleNodeIppure('US-Home', true)
      let resolveLateHydrate!: (m: Record<string, ExitIpInfo>) => void
      const hydrateSpy = vi.spyOn(api, 'getCachedNodeIppure').mockImplementationOnce(
        () =>
          new Promise<Record<string, ExitIpInfo>>((resolve) => {
            resolveLateHydrate = resolve
          })
      )
      try {
        const lateHydrate = hydrateCachedNodeIppure(true)
        invalidateNodeProbeEntries(['US-Home'])
        await act(async () => {
          resolveLateProbe({
            ip: '99.99.99.99',
            country: 'United States',
            countryCode: 'US',
            region: null,
            city: null,
            asn: null,
            org: null,
            isp: null,
            riskScore: null,
            purityScore: null,
            riskLevel: null,
            networkType: null,
            isNative: null,
            isResidential: null,
            latitude: null,
            longitude: null,
            viaProxy: true,
            error: null
          })
          resolveLateHydrate({
            'US-Home': {
              ip: '88.88.88.88',
              country: 'United States',
              countryCode: 'US',
              region: null,
              city: null,
              asn: null,
              org: null,
              isp: null,
              riskScore: null,
              purityScore: null,
              riskLevel: null,
              networkType: null,
              isNative: null,
              isResidential: null,
              latitude: null,
              longitude: null,
              viaProxy: true,
              error: null
            }
          })
          await Promise.all([lateTask, lateHydrate])
        })
      } finally {
        hydrateSpy.mockRestore()
      }
      expect(getNodeProbeSnapshot().entries['US-Home']).toBeUndefined()
      expect(getNodeProbeSnapshot().entries['SG-Entry']?.ip).toBe('203.0.113.50')
    } finally {
      pxView.unmount()
      chView.unmount()
      mockIppureSpy.mockRestore()
      selectSpy.mockRestore()
      resetNodeProbeCacheForTests()
      useAppStore.setState({
        proxies: prevProxies,
        proxyOpenGroups: prevOpenGroups,
        settings: prevSettings,
        chains: prevChains
      })
    }
  })

  it('Round 37: sidebar collapse keeps left-anchored constant X-track and top-left brand border aligns with topbar', async () => {
    const cssPath = path.resolve(process.cwd(), 'src/styles/app.css')
    const tokensPath = path.resolve(process.cwd(), 'src/styles/tokens.css')
    const css = fs.readFileSync(cssPath, 'utf-8')
    const tokens = fs.readFileSync(tokensPath, 'utf-8')

    const readRuleBody = (source: string, selectorRegex: RegExp): string => {
      const m = source.match(selectorRegex)
      expect(m, `Expected CSS rule matching ${selectorRegex}`).not.toBeNull()
      return m![1]
    }
    const readPxScale = (decl: string, prop: string): number => {
      const m = decl.match(new RegExp(`${prop}:\\s*calc\\((\\d+(?:\\.\\d+)?)px\\s*\\*\\s*var\\(--ui-scale,\\s*1\\)\\)`))
      expect(m, `Expected scaled px ${prop} in: ${decl}`).not.toBeNull()
      return Number(m![1])
    }

    const railW = readPxScale(tokens, '--sidebar-rail-w')
    expect(railW).toBe(64)

    // No .rail-collapsed rule (prefixed or unprefixed) flips justify-content or zeros horizontal padding
    const collapsedBlocks = [...css.matchAll(/\.rail-collapsed[^{]*\{([^}]*)\}/g)].map((m) => m[1])
    for (const body of collapsedBlocks) {
      expect(body).not.toMatch(/justify-content\s*:\s*center/)
      expect(body).not.toMatch(/padding(?:-(?:left|inline|inline-start))?\s*:\s*0(?:px)?(?:\s|;|$)/)
    }

    const navListBody = readRuleBody(css, /\.sx-nav-list\s*\{([^}]*)\}/)
    const navListPad = navListBody.match(/padding\s*:\s*calc\(\d+px\s*\*\s*var\(--ui-scale,\s*1\)\)\s+calc\((\d+(?:\.\d+)?)px\s*\*\s*var\(--ui-scale,\s*1\)\)/)
    expect(navListPad).not.toBeNull()
    const navListPl = Number(navListPad![1])

    const navSliderBody = readRuleBody(css, /\.nav-slider\s*\{([^}]*)\}/)
    expect(readPxScale(navSliderBody, 'left')).toBe(navListPl)
    expect(readPxScale(navSliderBody, 'right')).toBe(navListPl)

    const navItemBody = readRuleBody(css, /\.sx-nav-item\s*\{([^}]*)\}/)
    const navItemPad = navItemBody.match(/padding\s*:\s*0\s+calc\((\d+(?:\.\d+)?)px\s*\*\s*var\(--ui-scale,\s*1\)\)\s+0\s+calc\((\d+(?:\.\d+)?)px\s*\*\s*var\(--ui-scale,\s*1\)\)/)
    expect(navItemPad).not.toBeNull()
    const navItemPl = Number(navItemPad![2])

    const prevCollapsed = useAppStore.getState().sidebarCollapsed
    useAppStore.setState({ sidebarCollapsed: false })
    const view = render(
      <Layout>
        <div>content</div>
      </Layout>
    )
    try {
      const aside = view.container.querySelector('.sx-sidebar')!
      // Top h-2 spacer removed so .sb-brand bottom border aligns flush with .sx-topbar
      expect(aside.firstElementChild?.classList.contains('sb-brand')).toBe(true)
      const brandBtn = aside.querySelector('.sb-brand')!
      const topbar = view.container.querySelector('.sx-topbar')!
      expect(brandBtn.className).toContain('h-[var(--topbar-h)]')
      expect(brandBtn.className).toContain('py-0')
      expect(brandBtn.className).toContain('justify-start')
      expect(brandBtn.className).toContain('border-b')
      expect(topbar.className).toContain('h-[var(--topbar-h)]')
      expect(topbar.className).toContain('border-b')

      // Brand logo center === Nav icon slot center on exact constant X-track
      const brandPlMatch = brandBtn.className.match(/pl-\[calc\((\d+(?:\.\d+)?)px\*var\(--ui-scale,1\)\)\]/)
      const brandLogoDiv = brandBtn.firstElementChild as HTMLElement
      const brandLogoWMatch = brandLogoDiv.className.match(/w-\[calc\((\d+(?:\.\d+)?)px\*var\(--ui-scale,1\)\)\]/)
      const iconSlot = aside.querySelector('[data-testid="nav-icon-slot-dashboard"]') as HTMLElement
      const iconSlotWMatch = iconSlot.className.match(/w-\[calc\((\d+(?:\.\d+)?)px\*var\(--ui-scale,1\)\)\]/)
      expect(brandPlMatch && brandLogoWMatch && iconSlotWMatch).toBeTruthy()
      expect(iconSlot.className).toContain('shrink-0')
      const brandCenterX = Number(brandPlMatch![1]) + Number(brandLogoWMatch![1]) / 2
      const iconCenterX = navListPl + navItemPl + Number(iconSlotWMatch![1]) / 2
      expect(brandCenterX).toBe(iconCenterX)
      expect(brandCenterX).toBe(railW / 2)

      // Expanded and collapsed nav item button classes stay identically justify-start (zero bounce)
      const dashBtn = aside.querySelector('[data-nav="dashboard"] > button')!
      expect(dashBtn.className).toContain('justify-start')
      expect(dashBtn.className).not.toContain('justify-center')

      fireEvent.click(brandBtn)
      await waitFor(() => expect(useAppStore.getState().sidebarCollapsed).toBe(true))
      expect(view.container.querySelector('.sx-shell')?.classList.contains('rail-collapsed')).toBe(true)
      expect(brandBtn.className).toContain('justify-start')
      expect(dashBtn.className).toContain('justify-start')
      expect(dashBtn.className).not.toContain('justify-center')

      // Edit mode renders GripVertical AFTER both the icon slot and label span
      fireEvent.click(brandBtn)
      await waitFor(() => expect(useAppStore.getState().sidebarCollapsed).toBe(false))
      const editToggle = within(aside as HTMLElement).getByTestId('sidebar-edit-toggle')
      fireEvent.click(editToggle)
      await waitFor(() => expect(editToggle.textContent).toContain('完成编辑导航'))
      const children = Array.from(dashBtn.children)
      expect(children.length).toBeGreaterThanOrEqual(3)
      expect(children[0].getAttribute('data-testid')).toBe('nav-icon-slot-dashboard')
      expect(children[1].tagName).toBe('SPAN')
      expect(children[2].classList.contains('lucide-grip-vertical')).toBe(true)
    } finally {
      view.unmount()
      useAppStore.setState({ sidebarCollapsed: prevCollapsed })
    }
  })

  it('Round 38: formats full location, translates datacenter tags to Chinese, removes tooltips, toggles hover probe, and always probes on select', async () => {
    // 1. ipPureFormat helpers never emit raw English network types
    expect(
      formatIpLocationFull({
        country: 'United States',
        region: 'Arizona',
        city: 'Phoenix'
      })
    ).toBe('United States, Arizona, Phoenix')
    expect(translateIpNetworkType('datacenter')).toBe('机房 IP')
    expect(translateIpNetworkType('mobile broadband')).toBe('移动网络')
    expect(translateIpNetworkType('vpn server')).toBe('代理 IP')
    expect(translateIpNetworkType('机房 datacenter')).toBe('机房 IP')
    expect(translateIpNetworkType('自定义类型 weirdtoken')).toBe('自定义类型')
    expect(translateIpNetworkType('unknown')).toBeNull()
    expect(translateIpNetworkType('weird_english_tag')).toBeNull()
    expect(
      translateIpNetworkTags({
        isNative: false,
        isResidential: null,
        networkType: 'datacenter'
      })
    ).toEqual(['广播 IP', '机房 IP'])

    // 2. Legacy proxyNodeFields migrates missing fields into proxyNodeLayout.hidden
    const migrated = normalizeAdvancedCustomization({
      proxyNodeFields: ['protocol', 'delay', 'ip', 'purity']
    })
    expect(migrated.proxyNodeLayout.hidden).toEqual(expect.arrayContaining(['asn', 'risk', 'tags']))
    expect(migrated.proxyNodeLayout.showPurity).toBe(true)

    // 3. ProxiesPage live card behavior
    const prevSettings = useAppStore.getState().settings
    const prevProxies = useAppStore.getState().proxies
    const prevOpenGroups = useAppStore.getState().proxyOpenGroups
    resetNodeProbeCacheForTests()
    resetMockNodeIppureCacheForTests()

    const delaySpy = vi.spyOn(api, 'testProxyDelay').mockResolvedValue(168)
    const ippureSpy = vi.spyOn(api, 'probeProxyNodeIppure').mockResolvedValue({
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
      isResidential: null,
      latitude: 33.4484,
      longitude: -112.074,
      viaProxy: true,
      error: null
    })
    const r38Proxies: ProxiesSnapshot = {
      coreRunning: true,
      groups: [
        {
          name: 'US-Group',
          groupType: 'Selector',
          now: 'US-A',
          all: ['US-A', 'US-B'],
          icon: null,
          hidden: false
        }
      ],
      nodes: {
        'US-Group': {
          name: 'US-Group',
          proxyType: 'Selector',
          now: 'US-A',
          all: ['US-A', 'US-B'],
          delay: null,
          dialerProxy: null,
          udp: true
        },
        'US-A': {
          name: 'US-A',
          proxyType: 'hysteria2',
          now: null,
          all: [],
          delay: null,
          dialerProxy: null,
          udp: true
        },
        'US-B': {
          name: 'US-B',
          proxyType: 'vless',
          now: null,
          all: [],
          delay: null,
          dialerProxy: null,
          udp: true
        }
      }
    }
    const selectSpy = vi.spyOn(api, 'selectProxy').mockResolvedValue(undefined)
    const getProxiesSpy = vi.spyOn(api, 'getProxiesSnapshot').mockResolvedValue(r38Proxies)

    await act(async () => {
      await useAppStore.getState().bootstrap()
      await useAppStore.getState().patchAdvanced({
        autoProbeOnHover: true,
        proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
        proxyNodeLayout: structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)
      })
      useAppStore.setState({ proxies: r38Proxies, proxyOpenGroups: { 'US-Group': true } })
    })

    const view = render(<ProxiesPage />)
    try {
      const hoverToggle = screen.getByTestId('proxies-hover-autoprobe-toggle')
      expect(hoverToggle).toHaveAttribute('aria-pressed', 'true')

      // Hover with toggle ON triggers both IPPure probe AND silent delay test, renders full location + Chinese tag
      const delayBtnA = screen.getByLabelText('测速节点 US-A')
      expect(delayBtnA.className).toContain('pointer-events-auto')
      const cardA = delayBtnA.closest('.group\\/card') as HTMLElement
      expect(cardA.querySelector('[data-node-field="title"]')?.className).toContain('min-h-[1.25rem]')
      expect(cardA.querySelector('[data-node-field="delay"]')?.className).toContain('min-h-[1.25rem]')
      expect(cardA.querySelector('[data-node-field="risk"]')?.parentElement?.className).toContain('max-w-[52%]')
      expect(cardA.getAttribute('title')).toBeNull()
      fireEvent.mouseEnter(cardA)
      await waitFor(() => expect(ippureSpy).toHaveBeenCalledWith('US-A', false), { timeout: 1000 })
      await waitFor(() => expect(delaySpy).toHaveBeenCalledWith('US-A'), { timeout: 1000 })
      expect(await within(cardA).findByText('United States, Arizona, Phoenix')).toBeInTheDocument()
      expect(within(cardA).getByText('机房 IP')).toBeInTheDocument()
      expect(within(cardA).queryByText('datacenter')).not.toBeInTheDocument()
      expect(screen.queryByTestId('proxy-tooltip-US-A')).not.toBeInTheDocument()

      // Toggle hover auto-probe OFF -> hovering US-B must NOT trigger delay or IPPure
      delaySpy.mockClear()
      ippureSpy.mockClear()
      fireEvent.click(hoverToggle)
      await waitFor(() => expect(hoverToggle).toHaveAttribute('aria-pressed', 'false'))

      const cardB = screen.getByLabelText('测速节点 US-B').closest('.group\\/card') as HTMLElement
      fireEvent.mouseEnter(cardB)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 340))
      })
      expect(delaySpy).not.toHaveBeenCalled()
      expect(ippureSpy).not.toHaveBeenCalled()

      // Selecting US-B MUST ALWAYS trigger BOTH speed test AND IPPure probe even with hover probe OFF
      fireEvent.click(within(cardB).getByRole('button', { name: 'US-B' }))
      await waitFor(() => expect(selectSpy).toHaveBeenCalledWith('US-Group', 'US-B'))
      await waitFor(() => expect(delaySpy).toHaveBeenCalledWith('US-B'))
      await waitFor(() => expect(ippureSpy).toHaveBeenCalledWith('US-B', false))
    } finally {
      view.unmount()
      delaySpy.mockRestore()
      ippureSpy.mockRestore()
      selectSpy.mockRestore()
      getProxiesSpy.mockRestore()
      resetNodeProbeCacheForTests()
      resetMockNodeIppureCacheForTests()
      await act(async () => {
        await useAppStore.getState().patchAdvanced({
          autoProbeOnHover: true,
          proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
          proxyNodeLayout: structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)
        })
      })
      useAppStore.setState({
        settings: prevSettings,
        proxies: prevProxies,
        proxyOpenGroups: prevOpenGroups
      })
    }
  })

  it('Round 39: top-right customize layout opens live drag-drop NodeCardLayoutStudio syncing preview and real cards', async () => {
    const prevSettings = useAppStore.getState().settings
    const prevProxies = useAppStore.getState().proxies
    const prevOpenGroups = useAppStore.getState().proxyOpenGroups
    const prevEditMode = useAppStore.getState().layoutEditMode
    resetNodeProbeCacheForTests()
    resetMockNodeIppureCacheForTests()

    await act(async () => {
      await useAppStore.getState().bootstrap()
      await useAppStore.getState().patchAdvanced({
        autoProbeOnHover: true,
        proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
        proxyNodeLayout: structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)
      })
      useAppStore.setState({
        page: 'proxies',
        layoutEditMode: false,
        proxies: sampleProxies,
        proxyOpenGroups: { PROXY: true }
      })
    })

    const view = render(
      <Layout>
        <ProxiesPage />
      </Layout>
    )
    try {
      expect(screen.queryByTestId('node-card-layout-studio')).not.toBeInTheDocument()

      // Clicking top-right "自定义布局" opens the WYSIWYG layout studio automatically
      fireEvent.click(screen.getByTestId('layout-edit-toggle'))
      const studio = await screen.findByTestId('node-card-layout-studio')
      const preview = within(studio).getByTestId('node-layout-live-preview')
      expect(within(preview).getByText('United States, Arizona, Phoenix')).toBeInTheDocument()
      expect(within(preview).getByText('机房 IP')).toBeInTheDocument()

      // Drag "location" chip from left column to right column -> preview AND real card update live
      const locChip = within(studio).getByTestId('layout-chip-location')
      const rightCol = within(studio).getByTestId('layout-col-right')
      const dataStore = new Map<string, string>()
      const dt = {
        setData: (k: string, v: string) => dataStore.set(k, v),
        getData: (k: string) => dataStore.get(k) ?? '',
        effectAllowed: 'move'
      }
      fireEvent.dragStart(locChip, { dataTransfer: dt })
      fireEvent.dragOver(rightCol, { dataTransfer: dt })
      fireEvent.drop(rightCol, { dataTransfer: dt })

      await waitFor(() => {
        const previewLoc = preview.querySelector('[data-node-field="location"]')
        expect(previewLoc?.parentElement?.className).toContain('items-end')
        expect(useAppStore.getState().settings?.advanced?.proxyNodeLayout?.right).toContain(
          'location'
        )
      })

      // Arbitrary external text drop must be ignored cleanly
      const bogusDt = {
        getData: () => 'evil-external-text',
        setData: () => undefined,
        effectAllowed: 'move'
      }
      const prevLayout = structuredClone(
        useAppStore.getState().settings?.advanced?.proxyNodeLayout
      )
      fireEvent.drop(rightCol, { dataTransfer: bogusDt })
      expect(useAppStore.getState().settings?.advanced?.proxyNodeLayout).toEqual(prevLayout)

      // Accessible buttons: hide ASN -> restore ASN -> move ASN to right column
      fireEvent.click(within(studio).getByRole('button', { name: '隐藏 ASN' }))
      await waitFor(() => {
        expect(preview.querySelector('[data-node-field="asn"]')).toBeNull()
        expect(useAppStore.getState().settings?.advanced?.proxyNodeLayout?.hidden).toContain('asn')
      })
      fireEvent.click(within(studio).getByRole('button', { name: '显示 ASN' }))
      await waitFor(() => {
        expect(preview.querySelector('[data-node-field="asn"]')).not.toBeNull()
      })
      fireEvent.click(within(studio).getByRole('button', { name: '移至右列 ASN' }))
      await waitFor(() => {
        expect(
          preview.querySelector('[data-node-field="asn"]')?.parentElement?.className
        ).toContain('items-end')
      })

      // Hide purity bar -> disappears live from preview AND real cards
      fireEvent.click(within(studio).getByRole('switch', { name: '显示 IP 纯净度条' }))
      await waitFor(() => {
        expect(preview.querySelector('[data-node-field="purity"]')).toBeNull()
        const realCard = screen.getByLabelText('测速节点 HK-Edge').closest('.group\\/card') as HTMLElement
        expect(realCard.querySelector('[data-node-field="purity"]')).toBeNull()
      })

      // Reset restores all 8 parts + purity bar
      fireEvent.click(within(studio).getByTestId('node-layout-reset-btn'))
      await waitFor(() => {
        expect(preview.querySelector('[data-node-field="purity"]')).not.toBeNull()
        expect(preview.querySelector('[data-node-field="location"]')?.parentElement?.className).toContain('flex-1')
        expect(useAppStore.getState().settings?.advanced?.proxyNodeLayout?.hidden).toEqual([])
      })
    } finally {
      view.unmount()
      await act(async () => {
        await useAppStore.getState().patchAdvanced({
          autoProbeOnHover: true,
          proxyNodeFields: [...PROXY_NODE_FIELD_IDS],
          proxyNodeLayout: structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)
        })
      })
      useAppStore.setState({
        settings: prevSettings,
        proxies: prevProxies,
        proxyOpenGroups: prevOpenGroups,
        layoutEditMode: prevEditMode
      })
    }
  })

  it('Round 40: exposes 14 built-in service probes including Claude/Cursor, resolves Gemini deterministically, and guards custom probe URLs against SSRF', async () => {
    const prevSettings = useAppStore.getState().settings
    await act(async () => {
      await useAppStore.getState().bootstrap()
    })

    // Built-in catalog & defaults (matches Rust BUILTIN_SERVICE_CATALOG 1:1)
    expect(BUILTIN_SERVICE_PROBES.length).toBe(14)
    const normalized = normalizeAdvancedCustomization({
      customServiceProbes: [
        { id: 'c-bad', name: 'Bad', url: 'http://[::ffff:127.0.0.1]/' },
        { id: 'c-ok', name: 'Example', url: 'https://example.com/', iconUrl: 'http://localhost./favicon.ico' }
      ]
    })
    expect(normalized.toolboxProbeIds).toContain('claude')
    expect(normalized.toolboxProbeIds).toContain('cursor')
    expect(normalized.dashboardProbeIds).toEqual(['chatgpt', 'claude', 'gemini'])
    expect(normalized.customServiceProbes.map((p) => p.id)).toEqual(['c-ok'])
    expect(normalized.customServiceProbes[0].iconUrl).toBeNull()

    // Shared TS SSRF guard parity with Rust (including trailing-dot, Fake-IP, ULA, IPv4-mapped/compat IPv6, multicast, doc ranges)
    expect(isSafePublicHttpUrl('https://cursor.com')).not.toBeNull()
    expect(isSafePublicHttpUrl('https://[2606:4700:4700::1111]/')).not.toBeNull()
    expect(isSafePublicHttpUrl('http://localhost./')).toBeNull()
    expect(isSafePublicHttpUrl('http://198.18.0.1/')).toBeNull()
    expect(isSafePublicHttpUrl('http://192.0.2.1/')).toBeNull()
    expect(isSafePublicHttpUrl('http://198.51.100.1/')).toBeNull()
    expect(isSafePublicHttpUrl('http://203.0.113.1/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[fd00::1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[ff02::1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[fec1::1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[feff::1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[2001:db8::1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[::127.0.0.1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://[::ffff:127.0.0.1]/')).toBeNull()
    expect(isSafePublicHttpUrl('http://0.0.0.0/')).toBeNull()
    expect(isSafePublicHttpUrl(`https://example.com/${'a'.repeat(520)}`)).toBeNull()

    // API mock validation + matrix includes Claude & Cursor + Gemini SG deterministic mock contract
    await expect(api.validateCustomProbeUrl('https://cursor.com')).resolves.toContain('cursor.com')
    await expect(api.validateCustomProbeUrl('http://127.0.0.1:7890')).rejects.toThrow()
    await expect(api.validateCustomProbeUrl('http://localhost:8080')).rejects.toThrow()
    await expect(api.validateCustomProbeUrl('http://192.168.1.1')).rejects.toThrow()
    await expect(api.validateCustomProbeUrl('http://100.64.0.1')).rejects.toThrow()
    await expect(api.validateCustomProbeUrl('http://[::ffff:127.0.0.1]/')).rejects.toThrow()
    await expect(api.validateCustomProbeUrl('ftp://example.com')).rejects.toThrow()
    await expect(api.validateCustomProbeUrl('https://user:pass@example.com')).rejects.toThrow()

    // Mock connectivity matrix includes Claude & Cursor by default
    const matrix = await api.runConnectivityMatrix(true)
    expect(matrix.some((m) => m.serviceId === 'claude')).toBe(true)
    expect(matrix.some((m) => m.serviceId === 'cursor')).toBe(true)

    // Mock egress probe resolves Gemini SG deterministically as available
    const report = await api.probeEgressAndAi(true, 'proxy')
    const gemini = report.aiChecks.find((c) => c.service === 'gemini')
    expect(gemini?.status).toBe('available')
    expect(gemini?.countryCode).toBe('SG')

    useAppStore.setState({ settings: prevSettings })
  })

  it('Round 41: renders 14 brand icons with safe fallback, side-by-side IpPureInspector map, customizer modal, dynamic pill grid, and probe-aware cache signatures', async () => {
    const prevSettings = useAppStore.getState().settings
    resetEgressProbeCacheForTests()
    resetToolboxMatrixCacheForTests()

    // 1. Brand icons render inline SVG for all 14 built-ins and block unsafe iconUrl
    for (const def of BUILTIN_SERVICE_PROBES) {
      const iconView = render(<ServiceBrandIcon serviceId={def.id} label={def.label} />)
      expect(iconView.container.querySelector('svg')).not.toBeNull()
      iconView.unmount()
    }
    const unsafeIcon = render(
      <ServiceBrandIcon serviceId="custom-x" label="X" iconUrl="http://127.0.0.1:8080/icon.png" />
    )
    expect(unsafeIcon.container.querySelector('img')).toBeNull()
    expect(unsafeIcon.container.textContent).toBe('X')
    unsafeIcon.unmount()

    const fallbackIcon = render(
      <ServiceBrandIcon serviceId="custom-y" label="Perplexity" iconUrl="https://example.com/favicon.ico" />
    )
    const img = fallbackIcon.container.querySelector('img')
    expect(img).not.toBeNull()
    fireEvent.error(img!)
    expect(fallbackIcon.container.querySelector('img')).toBeNull()
    expect(fallbackIcon.container.textContent).toBe('P')
    fallbackIcon.unmount()

    // 2. IpPureInspector renders side-by-side split layout when !compact, stacked when compact
    const sampleGeo = {
      ip: '203.0.113.50',
      country: 'Singapore',
      countryCode: 'SG',
      city: 'Singapore',
      asn: 'AS142433',
      org: 'ExampleCloud',
      riskScore: 45,
      latitude: 1.3,
      longitude: 103.79
    }
    const splitView = render(<IpPureInspector data={sampleGeo} showMap />)
    expect(splitView.getByTestId('ippure-split-layout').className).toContain('@[420px]:grid-cols-[minmax(216px,1.12fr)_minmax(180px,0.88fr)]')
    expect(splitView.getByTestId('ippure-split-layout').parentElement?.className).toContain('@container')
    expect(splitView.getByTestId('ippure-map').className).toContain('@[420px]:min-h-[228px]')
    expect(splitView.getByTestId('ippure-ip-value').className).toContain('text-[16px]')
    splitView.unmount()

    const compactView = render(<IpPureInspector data={sampleGeo} compact showMap />)
    expect(compactView.queryByTestId('ippure-split-layout')).toBeNull()
    compactView.unmount()

    // 3. Cache signatures react to dashboard/toolbox probe changes
    const storeState = useAppStore.getState()
    const baseEgressSig = buildEgressProbeSignature({
      coreStatus: storeState.coreStatus,
      settings: prevSettings,
      profiles: storeState.profiles,
      proxies: storeState.proxies
    })
    const baseMatrixSig = buildExitMatrixSignature({
      coreStatus: storeState.coreStatus,
      settings: prevSettings,
      profiles: storeState.profiles,
      proxies: storeState.proxies
    })

    const dashView = render(<DashboardPage />)
    try {
      await waitFor(() => {
        expect(dashView.getByTestId('ippure-split-layout')).toBeInTheDocument()
      })
      const pillGrid = dashView.getByTestId('dashboard-ai-pills-grid')
      expect(pillGrid.className).toContain('@[390px]:grid-cols-3')
      expect(pillGrid.getAttribute('data-probe-count')).toBe('3')
      expect(dashView.getByTestId('dashboard-custom-probes-btn').closest('.flex-wrap')).not.toBeNull()

      fireEvent.click(dashView.getByTestId('dashboard-custom-probes-btn'))
      const modal = await screen.findByTestId('service-probe-customizer-modal')

      // SSRF custom URL rejected inline
      fireEvent.change(within(modal).getByTestId('custom-probe-name-input'), {
        target: { value: 'Local' }
      })
      fireEvent.change(within(modal).getByTestId('custom-probe-url-input'), {
        target: { value: 'http://127.0.0.1:7890/' }
      })
      fireEvent.click(within(modal).getByTestId('custom-probe-add-btn'))
      expect(await within(modal).findByRole('alert')).toBeInTheDocument()

      // Valid custom probe added and signature updates
      fireEvent.change(within(modal).getByTestId('custom-probe-name-input'), {
        target: { value: 'Perplexity' }
      })
      fireEvent.change(within(modal).getByTestId('custom-probe-url-input'), {
        target: { value: 'https://www.perplexity.ai/' }
      })
      fireEvent.click(within(modal).getByTestId('custom-probe-add-btn'))

      await waitFor(() => {
        const nextAdv = useAppStore.getState().settings?.advanced
        expect(nextAdv?.customServiceProbes?.some((p) => p.name === 'Perplexity')).toBe(true)
        expect(nextAdv?.dashboardProbeIds?.length).toBe(4)
      })
      await waitFor(() => {
        const updatedGrid = dashView.getByTestId('dashboard-ai-pills-grid')
        expect(updatedGrid.getAttribute('data-probe-count')).toBe('4')
        expect(updatedGrid.className).toContain('@[540px]:grid-cols-4')
      })
      const updatedState = useAppStore.getState()
      expect(
        buildEgressProbeSignature({
          coreStatus: updatedState.coreStatus,
          settings: updatedState.settings,
          profiles: updatedState.profiles,
          proxies: updatedState.proxies
        })
      ).not.toBe(baseEgressSig)
      expect(
        buildExitMatrixSignature({
          coreStatus: updatedState.coreStatus,
          settings: updatedState.settings,
          profiles: updatedState.profiles,
          proxies: updatedState.proxies
        })
      ).not.toBe(baseMatrixSig)
      fireEvent.click(within(modal.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: '完成' }))
    } finally {
      dashView.unmount()
    }

    // 4. Toolbox renders side-by-side split map (no longer compact) & custom button
    const tbView = render(<ToolboxPage />)
    try {
      await waitFor(() => {
        expect(tbView.getByTestId('ippure-split-layout')).toBeInTheDocument()
      })
      expect(tbView.getByTestId('toolbox-custom-probes-btn')).toBeInTheDocument()
      expect(tbView.getByTestId('matrix-row-Claude')).toBeInTheDocument()
      expect(tbView.getByTestId('matrix-row-Cursor')).toBeInTheDocument()
    } finally {
      tbView.unmount()
      await act(async () => {
        await useAppStore.getState().patchAdvanced({
          dashboardProbeIds: [...DEFAULT_DASHBOARD_PROBE_IDS],
          toolboxProbeIds: [...DEFAULT_TOOLBOX_PROBE_IDS],
          customServiceProbes: []
        })
      })
      useAppStore.setState({ settings: prevSettings })
      resetEgressProbeCacheForTests()
      resetToolboxMatrixCacheForTests()
    }
  })

  it('Round 42: Dashboard live status auto-switches proxy/all_physical, supports NIC selector, 4 time windows, unplugged NIC fallback, and taller chart', async () => {
    const prevProxies = useAppStore.getState().proxies
    const prevCore = useAppStore.getState().coreStatus
    const prevSettings = useAppStore.getState().settings
    resetRuntimeWarmCacheForTests()

    const makeTelemetry = (running: boolean, includeWlan = true) => ({
      running,
      uptimeSecs: running ? 42 : 0,
      upBps: running ? 12_000 : 0,
      downBps: running ? 48_000 : 0,
      uploadTotal: running ? 100_000 : 0,
      downloadTotal: running ? 400_000 : 0,
      memoryBytes: running ? 20_000_000 : 0,
      activeConnections: running ? 5 : 0,
      proxiedConnections: running ? 4 : 0,
      directConnections: running ? 1 : 0,
      blockedConnections: 0,
      trackedAppsCount: 7,
      sampledAtMs: Date.now(),
      history: Array.from({ length: 10 }, (_, i) => ({ tsMs: 1_000 + i * 1000, upBps: 5_000, downBps: 20_000 })),
      minuteHistory: Array.from({ length: 4 }, (_, i) => ({ tsMs: 60_000 * (i + 1), upBps: 4_000, downBps: 18_000 })),
      sysUpBps: 8_000,
      sysDownBps: 64_000,
      sysActiveConnections: 29,
      sysHistory: Array.from({ length: 10 }, (_, i) => ({ tsMs: 1_000 + i * 1000, upBps: 8_000, downBps: 64_000 })),
      sysMinuteHistory: Array.from({ length: 4 }, (_, i) => ({ tsMs: 60_000 * (i + 1), upBps: 7_000, downBps: 55_000 })),
      nics: [
        ...(includeWlan
          ? [
              {
                ifIndex: 11,
                alias: 'WLAN',
                isPhysical: true,
                connected: true,
                upBps: 6_000,
                downBps: 50_000,
                rxBytes: 1_000_000,
                txBytes: 200_000,
                history: Array.from({ length: 10 }, (_, i) => ({ tsMs: 1_000 + i * 1000, upBps: 6_000, downBps: 50_000 })),
                minuteHistory: Array.from({ length: 4 }, (_, i) => ({ tsMs: 60_000 * (i + 1), upBps: 5_500, downBps: 44_000 }))
              }
            ]
          : []),
        {
          ifIndex: 14,
          alias: '以太网',
          isPhysical: true,
          connected: true,
          upBps: 2_000,
          downBps: 14_000,
          rxBytes: 500_000,
          txBytes: 100_000,
          history: Array.from({ length: 10 }, (_, i) => ({ tsMs: 1_000 + i * 1000, upBps: 2_000, downBps: 14_000 })),
          minuteHistory: Array.from({ length: 4 }, (_, i) => ({ tsMs: 60_000 * (i + 1), upBps: 1_500, downBps: 11_000 }))
        }
      ]
    })

    const telemSpy = vi.spyOn(api, 'getLiveTelemetry').mockResolvedValue(makeTelemetry(false))
    const trafficSpy = vi.spyOn(api, 'getTrafficStats')
    useAppStore.setState({
      proxies: { ...prevProxies, coreRunning: false },
      coreStatus: prevCore ? { ...prevCore, running: false } : null
    })

    const view = render(<DashboardPage />)
    try {
      // Stopped core auto-selects all_physical (sysActiveConnections = 29, taller chart min-h-[188px])
      await waitFor(() => {
        expect(view.getByTestId('live-status-mode-badge').textContent).toContain('系统网卡直采')
        expect(view.getByTestId('live-status-conn-count').textContent).toBe('29')
        expect(view.getByTestId('live-status-source-select').textContent).toContain('全部物理网卡')
      })
      const liveWidget = view.getByTestId('widget-live-status')
      expect(liveWidget.querySelector('.min-h-\\[188px\\]')).not.toBeNull()

      // Switch to WLAN manually via CSelect trigger button
      fireEvent.click(within(view.getByTestId('live-status-source-select')).getByRole('button'))
      fireEvent.click(await screen.findByRole('option', { name: /WLAN/ }))
      await waitFor(() => {
        expect(view.getByTestId('live-status-source-select').textContent).toContain('WLAN')
      })

      // Switch time window tabs: 1小时 uses live minuteHistory (no getTrafficStats call), 今天 queries getTrafficStats
      fireEvent.click(within(liveWidget).getByRole('tab', { name: '5分钟' }))
      fireEvent.click(within(liveWidget).getByRole('tab', { name: '1小时' }))
      expect(trafficSpy).not.toHaveBeenCalled()
      fireEvent.click(within(liveWidget).getByRole('tab', { name: '今天' }))
      await waitFor(() => {
        expect(trafficSpy).toHaveBeenCalledWith(expect.any(Array), 'nic', 'WLAN')
      })

      // Unplugged NIC falls back automatically to all_physical (since core is stopped)
      telemSpy.mockResolvedValueOnce(makeTelemetry(false, false))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 1150))
      })
      await waitFor(() => {
        expect(view.getByTestId('live-status-source-select').textContent).toContain('全部物理网卡')
      })

      // Core transitioning stopped -> running auto-switches source back to proxy
      telemSpy.mockResolvedValue(makeTelemetry(true))
      await act(async () => {
        await new Promise((r) => setTimeout(r, 1150))
      })
      await waitFor(() => {
        expect(view.getByTestId('live-status-source-select').textContent).toContain('代理内核流量')
        expect(view.getByTestId('live-status-conn-count').textContent).toBe('4')
      })
    } finally {
      view.unmount()
      telemSpy.mockRestore()
      trafficSpy.mockRestore()
      resetRuntimeWarmCacheForTests()
      useAppStore.setState({ proxies: prevProxies, coreStatus: prevCore, settings: prevSettings })
    }
  })

  it('Round 44: NodeMonitorPage splices node_monitor after proxies (v4), adds node+VPS with SSRF guard, runs probes & isolated bandwidth test', async () => {
    const prevProxies = useAppStore.getState().proxies
    resetRuntimeWarmCacheForTests()

    const migrated = normalizeAdvancedCustomization({
      layoutSchemaVersion: 4,
      navOrder: ['dashboard', 'proxies', 'chains', 'proxy_pool', 'settings']
    })
    expect(migrated.layoutSchemaVersion).toBe(4)
    expect(migrated.navOrder.indexOf('node_monitor')).toBe(migrated.navOrder.indexOf('proxies') + 1)
    expect(migrated.navOrder.indexOf('proxy_pool')).toBe(migrated.navOrder.indexOf('chains') + 1)

    useAppStore.setState({ proxies: sampleProxies })
    const view = render(<NodeMonitorPage />)
    try {
      await waitFor(() => {
        expect(view.getByTestId('page-node-monitor')).toBeInTheDocument()
      })

      // Add custom VPS: loopback blocked inline
      fireEvent.click(view.getByTestId('node-monitor-add-vps-btn'))
      fireEvent.change(screen.getByTestId('monitor-vps-name-input'), { target: { value: 'BadLAN' } })
      fireEvent.change(screen.getByTestId('monitor-vps-host-input'), { target: { value: '127.0.0.1' } })
      fireEvent.click(screen.getByTestId('confirm-add-monitor-vps-btn'))
      expect(await screen.findByRole('alert')).toBeInTheDocument()

      // Valid public VPS added and displays 未检测 before probing
      fireEvent.change(screen.getByTestId('monitor-vps-name-input'), { target: { value: 'US-Edge' } })
      fireEvent.change(screen.getByTestId('monitor-vps-host-input'), { target: { value: '1.1.1.1' } })
      fireEvent.change(screen.getByTestId('monitor-vps-port-input'), { target: { value: '443' } })
      fireEvent.click(screen.getByTestId('confirm-add-monitor-vps-btn'))

      await waitFor(() => {
        expect(view.getByText('US-Edge')).toBeInTheDocument()
        expect(view.getByText('未检测')).toBeInTheDocument()
      })

      // Probe all targets -> transitions to 在线
      fireEvent.click(view.getByTestId('node-monitor-probe-all-btn'))
      await waitFor(() => {
        expect(view.getByText(/在线 · \d+分/)).toBeInTheDocument()
      })

      // Verify zero forbidden native controls
      expect(view.container.querySelectorAll('select, input[type="checkbox"], input[type="color"]').length).toBe(0)
    } finally {
      view.unmount()
      resetRuntimeWarmCacheForTests()
      await api.saveNodeMonitorConfig({
        targets: [],
        policy: {
          enabled: false,
          intervalSecs: 60,
          sampleCount: 3,
          bandwidthTestUrl: 'https://speed.cloudflare.com/__down?bytes=4194304',
          bandwidthMaxBytes: 4 * 1024 * 1024,
          autoSwitchEnabled: false,
          targetGroup: null,
          failStreakThreshold: 2,
          scoreMargin: 12,
          cooldownSecs: 60
        }
      })
      useAppStore.setState({ proxies: prevProxies })
    }
  })

  it('Round 45: competitor benchmark doc marks R46-R50 planned accurately, dead routePreload removed, and studio dragLeave clears sticky highlight', () => {
    const docPath = path.resolve(process.cwd(), 'docs/COMPETITOR_BENCHMARK_AND_WAVE4_AUDIT.md')
    expect(fs.existsSync(docPath)).toBe(true)
    const docText = fs.readFileSync(docPath, 'utf-8')
    expect(docText).toContain('HypoMux')
    expect(docText).toMatch(/R46[–-]R47/)
    expect(docText).toContain('--socks5 <port>')
    expect(docText).toContain('EasyTier')
    expect(docText).toContain('Tailscale')
    expect(docText).toContain('Sparkle')
    expect(docText).toContain('FlClash')
    expect(docText).toContain('Mihomo Party')

    // Dead routePreload.ts retired
    expect(fs.existsSync(path.resolve(process.cwd(), 'src/utils/routePreload.ts'))).toBe(false)

    // NodeCardLayoutStudio keeps imports at top and clears sticky column highlight on chip->outside dragLeave
    const studioSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/NodeCardLayoutStudio.tsx'),
      'utf-8'
    )
    const lastImportIdx = studioSrc.lastIndexOf('\nimport ')
    const firstConstIdx = studioSrc.indexOf('\nconst VALID_PART_ID_SET')
    expect(lastImportIdx).toBeGreaterThanOrEqual(0)
    expect(lastImportIdx).toBeLessThan(firstConstIdx)
    const studioView = render(
      <NodeCardLayoutStudio
        layout={structuredClone(DEFAULT_PROXY_NODE_CARD_LAYOUT)}
        partLabels={{
          title: '标题',
          delay: '延迟',
          protocol: '协议',
          risk: '风险',
          location: '位置',
          ip: 'IP',
          asn: 'ASN',
          tags: '标签',
          purity: '纯净度'
        }}
        autoProbeOnHover
        density="standard"
        renderPreviewCard={() => <div>preview</div>}
        onChangeLayout={() => undefined}
        onChangeAutoProbe={() => undefined}
        onChangeDensity={() => undefined}
      />
    )
    try {
      const leftZone = studioView.getByTestId('layout-col-left')
      const titleChip = within(leftZone).getByTestId('layout-chip-title')
      fireEvent.dragOver(titleChip)
      expect(titleChip.className).toContain('ring-[var(--brand)]/40')
      fireEvent.dragLeave(titleChip, { relatedTarget: document.body })
      expect(titleChip.className).not.toContain('ring-[var(--brand)]/40')
      expect(leftZone.className).not.toContain('bg-[var(--brand-soft)]/50')
      fireEvent.dragOver(leftZone)
      expect(leftZone.className).toContain('bg-[var(--brand-soft)]/50')
      fireEvent.dragLeave(leftZone, { relatedTarget: document.body })
      expect(leftZone.className).not.toContain('bg-[var(--brand-soft)]/50')
    } finally {
      studioView.unmount()
    }

    // NodeMonitor sparkline skips null RTTs instead of plotting 0ms
    const monitorSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/pages/NodeMonitor.tsx'),
      'utf-8'
    )
    expect(monitorSrc).toContain('filter((v): v is number => typeof v === \'number\'')
    expect(monitorSrc).toContain('nextMonitorTargetId')
  })

  it('Round 47: LinkAggregationPage splices after proxy_pool in v4 nav, imports NICs, runs 8-stream selftest, and exposes _sx_multipath_mux', async () => {
    const { normalizeAdvancedCustomization } = await import('../types/sparklex')
    const migrated = normalizeAdvancedCustomization({
      layoutSchemaVersion: 4,
      navOrder: ['dashboard', 'proxies', 'chains', 'proxy_pool', 'apps', 'settings']
    })
    expect(migrated.layoutSchemaVersion).toBe(4)
    expect(migrated.navOrder.indexOf('link_aggregation')).toBe(
      migrated.navOrder.indexOf('proxy_pool') + 1
    )

    const { LinkAggregationPage } = await import('../pages/LinkAggregation')
    const { OutboundTargetPicker } = await import('../components/OutboundTargetPicker')
    const view = render(<LinkAggregationPage />)
    try {
      await waitFor(() => {
        expect(view.getByTestId('link-aggregation-page')).toBeTruthy()
        expect(view.getByTestId('mux-leg-card-wlan_main')).toBeTruthy()
      })
      fireEvent.click(view.getByTestId('mux-import-nics-btn'))
      fireEvent.click(view.getByTestId('mux-add-leg-btn'))
      await waitFor(() => {
        expect(view.getAllByTestId(/^mux-leg-card-/).length).toBe(3)
      })
      // Toggle disabled leg updates badge to 已停用 (never 健康)
      fireEvent.click(view.getByTestId('mux-leg-toggle-wlan_main'))
      await waitFor(() => {
        expect(view.getByTestId('mux-leg-card-wlan_main').textContent).toContain('已停用')
      })
      // Invalid port surfaces accessible role="alert" even when toggling master switch
      const portInput = view.getByLabelText('链路聚合本地监听端口')
      fireEvent.change(portInput, { target: { value: '99999' } })
      fireEvent.click(view.getByTestId('mux-master-toggle'))
      await waitFor(() => {
        expect(view.getByRole('alert').textContent).toContain('1024–65534')
      })
      fireEvent.change(portInput, { target: { value: '17901' } })
      fireEvent.click(view.getByTestId('mux-save-btn'))
      await waitFor(() => {
        expect(view.queryByRole('alert')).toBeNull()
      })
      fireEvent.click(view.getByTestId('mux-selftest-btn'))
      await waitFor(() => {
        expect(view.getByTestId('mux-selftest-result').textContent).toContain('8/8')
      })
      expect(view.container.querySelectorAll('select, input[type="checkbox"], input[type="color"]').length).toBe(0)
    } finally {
      view.unmount()
    }

    const onChange = vi.fn()
    const picker = render(
      <OutboundTargetPicker
        value="DIRECT"
        proxies={{ groups: [], nodes: {}, coreRunning: false }}
        chains={[]}
        onChange={onChange}
        testId="r47-picker"
      />
    )
    try {
      fireEvent.click(within(picker.getByTestId('r47-picker')).getByRole('button'))
      await waitFor(() => {
        expect(picker.getByText(/链路聚合（多网卡并发加速）/)).toBeTruthy()
      })
      fireEvent.click(picker.getByText(/链路聚合（多网卡并发加速）/))
      expect(onChange).toHaveBeenCalledWith('_sx_multipath_mux')
    } finally {
      picker.unmount()
    }
  })

  it('Round 49: OverlayMeshPage splices after link_aggregation in v4 nav, shows Mode A warning/redaction, validates CIDR/port, pings peers, and exposes _sx_overlay_easytier', async () => {
    const { normalizeAdvancedCustomization, OVERLAY_OUTBOUND_NAME } = await import('../types/sparklex')
    const migrated = normalizeAdvancedCustomization({
      layoutSchemaVersion: 4,
      navOrder: ['dashboard', 'proxies', 'chains', 'proxy_pool', 'link_aggregation', 'apps', 'settings']
    })
    expect(migrated.layoutSchemaVersion).toBe(4)
    expect(migrated.navOrder.indexOf('overlay_mesh')).toBe(
      migrated.navOrder.indexOf('link_aggregation') + 1
    )

    const { OverlayMeshPage } = await import('../pages/OverlayMesh')
    const view = render(<OverlayMeshPage />)
    try {
      await waitFor(() => {
        expect(view.getByTestId('overlay-mesh-page')).toBeTruthy()
        expect(view.getByTestId('overlay-coexist-banner').textContent).toContain('et_mesh0')
        expect(view.getByTestId('overlay-coexist-banner').textContent).toContain('Tailscale')
      })

      // Switch to Mode A and verify port-only SOCKS5 warning, secret redaction, and YAML preview update
      fireEvent.click(view.getByTestId('overlay-mode-a'))
      await waitFor(() => {
        expect(view.getByTestId('overlay-mode-a-panel')).toBeTruthy()
        expect(view.getByTestId('overlay-socks5-warning').textContent).toContain('--socks5 <port>')
        expect(view.getByTestId('overlay-socks5-warning').textContent).toContain('0.0.0.0:<port>')
        expect(view.getByTestId('overlay-cli-preview').textContent).toContain('--network-secret ***')
        expect(view.getByTestId('overlay-cli-preview').textContent).not.toContain('mock-secret-value')
        expect(view.getByTestId('overlay-yaml-preview').textContent).toContain(
          `IP-CIDR,10.144.144.0/24,${OVERLAY_OUTBOUND_NAME},no-resolve`
        )
        expect(view.getByTestId('overlay-yaml-preview').textContent).toContain(
          'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve'
        )
      })

      // Invalid CIDR surfaces accessible role="alert"
      const cidrInput = view.getByLabelText('新增虚拟网段 CIDR')
      fireEvent.change(cidrInput, { target: { value: '127.0.0.1' } })
      fireEvent.click(view.getByTestId('overlay-add-cidr-btn'))
      await waitFor(() => {
        expect(view.getByRole('alert').textContent).toContain('/prefix')
      })

      // Invalid port blocks saving via accessible role="alert"
      const portInput = view.getByLabelText('SOCKS5 纯端口号（1024–65534）')
      fireEvent.change(portInput, { target: { value: '80' } })
      fireEvent.click(view.getByTestId('overlay-save-btn'))
      await waitFor(() => {
        expect(view.getByRole('alert').textContent).toContain('1024–65534')
      })

      fireEvent.change(portInput, { target: { value: '17902' } })
      fireEvent.click(view.getByTestId('overlay-save-btn'))
      await waitFor(() => {
        expect(view.queryByRole('alert')).toBeNull()
      })
      expect(view.getByTestId('overlay-firewall-card').textContent).toContain('remoteip=0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255')
      expect(view.getByTestId('overlay-firewall-card').textContent).toContain('protocol=UDP')
      expect(view.getByTestId('overlay-copy-firewall-btn')).toBeTruthy()

      // Peer TCP ping succeeds on Tailscale virtual IP
      fireEvent.click(view.getByTestId('overlay-ping-btn-ts-node-1'))
      await waitFor(() => {
        expect(view.getByTestId('overlay-ping-result-ts-node-1').textContent).toContain('ms')
      })

      expect(
        view.container.querySelectorAll('select, input[type="checkbox"], input[type="color"]').length
      ).toBe(0)
    } finally {
      view.unmount()
    }

    // Public network profile requires explicit modal confirmation before enabling Mode A
    const origSnapFn = api.getOverlayMeshSnapshot.bind(api)
    const pubSpy = vi.spyOn(api, 'getOverlayMeshSnapshot').mockImplementation(async () => {
      const s = await origSnapFn()
      return {
        ...s,
        windowsNetworkProfile: 'public',
        config: { ...s.config, enabled: true, mode: 'single_tun_userspace' }
      }
    })
    try {
      const pubView = render(<OverlayMeshPage />)
      await waitFor(() => {
        expect(pubView.getByTestId('overlay-net-profile-badge').textContent).toContain('公共网络')
      })
      fireEvent.click(pubView.getByTestId('overlay-save-btn'))
      expect(await pubView.findByTestId('overlay-public-net-modal')).toBeInTheDocument()
      fireEvent.click(pubView.getByTestId('overlay-confirm-public-btn'))
      await waitFor(() => {
        expect(pubView.queryByTestId('overlay-public-net-modal')).toBeNull()
      })
      pubView.unmount()
    } finally {
      pubSpy.mockRestore()
    }

    const onChange = vi.fn()
    const picker = render(
      <OutboundTargetPicker
        value="DIRECT"
        proxies={{ groups: [], nodes: {}, coreRunning: false }}
        chains={[]}
        onChange={onChange}
        testId="r49-picker"
      />
    )
    try {
      fireEvent.click(within(picker.getByTestId('r49-picker')).getByRole('button'))
      await waitFor(() => {
        expect(picker.getByText(/异地组网（EasyTier 免网卡直通）/)).toBeTruthy()
      })
      fireEvent.click(picker.getByText(/异地组网（EasyTier 免网卡直通）/))
      expect(onChange).toHaveBeenCalledWith(OVERLAY_OUTBOUND_NAME)
    } finally {
      picker.unmount()
    }
  })

  it('Round 50: 15-page rapid nav stress, SWR cache coherence, navOrder persistence, and repo-wide zero forbidden controls / invalid CSS tokens scan', async () => {
    const { DEFAULT_ADVANCED_CUSTOMIZATION, normalizeAdvancedCustomization } = await import(
      '../types/sparklex'
    )
    const {
      getCachedLinkAggregation,
      getCachedNodeMonitor,
      getCachedOverlayMesh,
      resetPageWarmCaches,
      warmLinkAggregation,
      warmNodeMonitor,
      warmOverlayMesh
    } = await import('../services/runtimeWarmCache')
    const { NAV_ITEMS } = await import('../components/Layout')

    const expectedPages = [
      'dashboard',
      'proxies',
      'node_monitor',
      'chains',
      'proxy_pool',
      'link_aggregation',
      'overlay_mesh',
      'apps',
      'profiles',
      'connections',
      'traffic',
      'rules',
      'resources',
      'toolbox',
      'logs',
      'settings'
    ] as const
    expect(DEFAULT_ADVANCED_CUSTOMIZATION.navOrder).toHaveLength(16)
    for (const p of expectedPages) {
      expect(DEFAULT_ADVANCED_CUSTOMIZATION.navOrder).toContain(p)
    }

    // Custom navOrder round-trip persistence via store & normalize
    const customOrder = [
      'overlay_mesh',
      'link_aggregation',
      'node_monitor',
      'dashboard',
      'settings'
    ]
    const norm = normalizeAdvancedCustomization({
      layoutSchemaVersion: 4,
      navOrder: customOrder as never
    })
    expect(norm.navOrder.slice(0, 5)).toEqual(customOrder)
    expect(norm.navOrder).toHaveLength(16)

    // SWR warm cache coherence & reset across all Wave 4 caches
    await warmNodeMonitor(true)
    await warmLinkAggregation(true)
    await warmOverlayMesh(true)
    expect(getCachedNodeMonitor()).not.toBeNull()
    expect(getCachedLinkAggregation()).not.toBeNull()
    expect(getCachedOverlayMesh()).not.toBeNull()
    resetPageWarmCaches()
    expect(getCachedNodeMonitor()).toBeNull()
    expect(getCachedLinkAggregation()).toBeNull()
    expect(getCachedOverlayMesh()).toBeNull()

    // Rapid 15-page navigation stress on real <App /> with per-page heading & control checks
    const prevPage = useAppStore.getState().page
    await useAppStore.getState().bootstrap()
    const origNavOrder = useAppStore.getState().settings?.advanced?.navOrder
    await act(async () => {
      await useAppStore.getState().patchAdvanced({ navOrder: norm.navOrder })
    })
    expect(useAppStore.getState().settings?.advanced?.navOrder.slice(0, 5)).toEqual(customOrder)

    const labelByPage = new Map(NAV_ITEMS.map((item) => [item.id, item.label]))
    const appView = render(<App />)
    try {
      for (const p of expectedPages) {
        act(() => {
          useAppStore.getState().setPage(p)
        })
        await act(async () => {
          await Promise.resolve()
        })
        expect(useAppStore.getState().page).toBe(p)
        const h1 = appView.container.querySelector('h1')
        expect(h1?.textContent).toContain(labelByPage.get(p) ?? '')
        expect(
          appView.container.querySelectorAll('select, input[type="checkbox"], input[type="color"]').length
        ).toBe(0)
      }
    } finally {
      appView.unmount()
      if (origNavOrder) {
        await act(async () => {
          await useAppStore.getState().patchAdvanced({ navOrder: origNavOrder })
        })
      }
      useAppStore.setState({ page: prevPage })
      resetPageWarmCaches()
    }

    // Filesystem audit over src/**/*.{ts,tsx} excluding __tests__ and vendor
    const srcRoot = path.resolve(process.cwd(), 'src')
    const walk = (dir: string): string[] => {
      const files: string[] = []
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '__tests__' || ent.name === 'vendor') continue
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          files.push(...walk(full))
        } else if (/\.(ts|tsx)$/.test(ent.name)) {
          files.push(full)
        }
      }
      return files
    }
    const forbiddenHits: string[] = []
    const invalidTokenHits: string[] = []
    const forbiddenPatterns: ReadonlyArray<[string, RegExp]> = [
      ['<select', /<select\b/],
      ['type="checkbox"', /type\s*=\s*["']checkbox["']/],
      ['type="color"', /type\s*=\s*["']color["']/],
      ['window.confirm', /\bwindow\.confirm\s*\(/],
      ['window.alert', /\bwindow\.alert\s*\(/],
      ['window.prompt', /\bwindow\.prompt\s*\(/]
    ]
    const badTokens = ['--green-soft', '--red-soft', '--amber-soft', '--purple']
    for (const file of walk(srcRoot)) {
      const txt = fs.readFileSync(file, 'utf-8')
      const rel = path.relative(process.cwd(), file)
      for (const [label, re] of forbiddenPatterns) {
        if (re.test(txt)) forbiddenHits.push(`${rel}: ${label}`)
      }
      for (const tok of badTokens) {
        if (txt.includes(tok)) invalidTokenHits.push(`${rel}: ${tok}`)
      }
    }
    expect(forbiddenHits).toEqual([])
    expect(invalidTokenHits).toEqual([])
  })

  it('skips info-only groups, persists dashboardQuickGroup, and displays full active node name', async () => {
    const origState = useAppStore.getState()
    const origSettings = origState.settings
    const origProxies = origState.proxies
    const origProfiles = origState.profiles
    const saveSettingsSpy = vi.spyOn(api, 'saveSettings')
    const selectProxySpy = vi.spyOn(api, 'selectProxy').mockResolvedValue(undefined)
    const getProxiesSpy = vi.spyOn(api, 'getProxiesSnapshot')

    const longNodeName = '🇭🇰|HK-VPS · 剩余 853.3G / 1000G 超长节点完整展示'
    const groups = [
      {
        name: '账号信息',
        groupType: 'Selector',
        now: '🇭🇰|HK-VPS · 剩余 853.3G / 1000G',
        all: ['🇭🇰|HK-VPS · 剩余 853.3G / 1000G', 'DIRECT'],
        icon: null,
        hidden: false
      },
      {
        name: 'PROXY',
        groupType: 'Selector',
        now: longNodeName,
        all: [longNodeName, '🇸🇬|SG-VLESS · 新加坡'],
        icon: null,
        hidden: false
      },
      {
        name: '自有VPS',
        groupType: 'Selector',
        now: '🇸🇬|SG-VLESS · 新加坡',
        all: ['🇸🇬|SG-VLESS · 新加坡', '🇭🇰|HK-HY2 · 香港'],
        icon: null,
        hidden: false
      }
    ]
    const nodes = {
      '🇭🇰|HK-VPS · 剩余 853.3G / 1000G': {
        name: '🇭🇰|HK-VPS · 剩余 853.3G / 1000G',
        proxyType: 'Direct',
        now: null,
        all: [],
        delay: null,
        dialerProxy: null,
        udp: false
      },
      [longNodeName]: {
        name: longNodeName,
        proxyType: 'Vless',
        now: null,
        all: [],
        delay: 42,
        dialerProxy: null,
        udp: true
      },
      '🇸🇬|SG-VLESS · 新加坡': {
        name: '🇸🇬|SG-VLESS · 新加坡',
        proxyType: 'Vless',
        now: null,
        all: [],
        delay: 88,
        dialerProxy: null,
        udp: true
      },
      '🇭🇰|HK-HY2 · 香港': {
        name: '🇭🇰|HK-HY2 · 香港',
        proxyType: 'Hysteria2',
        now: null,
        all: [],
        delay: 64,
        dialerProxy: null,
        udp: true
      }
    }

    expect(isInfoOnlyProxyGroup(groups[0], nodes)).toBe(true)
    expect(isInfoOnlyProxyGroup(groups[1], nodes)).toBe(false)
    expect(pickPrimaryProxyGroup(groups, nodes, '')?.name).toBe('PROXY')
    expect(pickPrimaryProxyGroup(groups, nodes, '自有VPS')?.name).toBe('自有VPS')
    expect(orderQuickSwitchGroups(groups, nodes).map((g) => g.name)).toEqual([
      'PROXY',
      '自有VPS',
      '账号信息'
    ])

    getProxiesSpy.mockResolvedValue({
      coreRunning: true,
      groups: groups.map((g) =>
        g.name === '自有VPS' ? { ...g, now: '🇭🇰|HK-HY2 · 香港' } : g
      ),
      nodes
    })

    const baseSettings = origSettings ?? (await api.getSettings())
    useAppStore.setState({
      settings: {
        ...baseSettings,
        proxyMode: 'rule',
        advanced: {
          ...normalizeAdvancedCustomization(baseSettings.advanced),
          dashboardQuickGroup: ''
        }
      },
      proxies: { coreRunning: true, groups, nodes },
      profiles: {
        activeId: 'p1',
        profiles: [
          {
            id: 'p1',
            name: '示例机场',
            url: null,
            updatedAt: new Date().toISOString(),
            proxyCount: 4,
            groupCount: 3,
            chainedCount: 0,
            ruleCount: 100,
            providerCount: 0,
            uploadBytes: 100,
            downloadBytes: 200,
            totalBytes: 1024 * 1024 * 1024 * 10,
            expireTs: null
          }
        ]
      }
    })

    try {
      const view = render(<DashboardPage />)
      const activeNodeEl = screen.getByTestId('overview-active-node-name')
      expect(activeNodeEl.textContent).toContain('|HK-VPS · 剩余 853.3G / 1000G 超长节点完整展示')
      expect(activeNodeEl.className).not.toContain('max-w-[120px]')
      expect(activeNodeEl.className).not.toContain('truncate')

      // Group dropdown defaults to PROXY, not 账号信息
      const groupWrap = screen.getByTestId('overview-group-select')
      expect(groupWrap.textContent).toContain('PROXY')

      // Switching quick group persists dashboardQuickGroup
      fireEvent.click(within(groupWrap).getByRole('button'))
      fireEvent.click(await screen.findByRole('option', { name: /自有VPS/ }))
      await waitFor(() => {
        expect(saveSettingsSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            advanced: expect.objectContaining({ dashboardQuickGroup: '自有VPS' })
          })
        )
      })
      expect(screen.getByTestId('overview-active-node-name').textContent).toContain(
        '|SG-VLESS · 新加坡'
      )

      // Switching node calls selectProxy and reflects optimistically
      fireEvent.click(within(screen.getByTestId('overview-node-select')).getByRole('button'))
      fireEvent.click(await screen.findByRole('option', { name: /HK-HY2/ }))
      await waitFor(() => {
        expect(selectProxySpy).toHaveBeenCalledWith('自有VPS', '🇭🇰|HK-HY2 · 香港')
      })
      await waitFor(() => {
        expect(screen.getByTestId('overview-active-node-name').textContent).toContain(
          '|HK-HY2 · 香港'
        )
      })

      view.unmount()
    } finally {
      saveSettingsSpy.mockRestore()
      selectProxySpy.mockRestore()
      getProxiesSpy.mockRestore()
      useAppStore.setState({
        settings: origSettings,
        proxies: origProxies,
        profiles: origProfiles
      })
    }
  })

  it('syncs Dashboard core start button and Layout sidebar system proxy badge', async () => {
    resetRuntimeWarmCacheForTests()
    const origState = useAppStore.getState()
    const baseSettings = origState.settings ?? (await api.getSettings())
    const stoppedStatus = {
      running: false,
      pid: null,
      mihomoPath: null,
      version: null,
      mixedPort: 17890,
      controllerPort: 17897,
      configPath: '',
      lastError: null
    }
    const runningStatus = {
      ...stoppedStatus,
      running: true,
      pid: 4242,
      version: 'v1.19.33'
    }
    const startCoreSpy = vi.spyOn(api, 'startCore').mockResolvedValue(runningStatus)
    const getCoreStatusSpy = vi.spyOn(api, 'getCoreStatus').mockResolvedValue(runningStatus)
    const getLiveTelSpy = vi.spyOn(api, 'getLiveTelemetry').mockResolvedValue({
      running: false,
      uptimeSecs: 0,
      upBps: 0,
      downBps: 0,
      uploadTotal: 0,
      downloadTotal: 0,
      memoryBytes: 0,
      activeConnections: 0,
      proxiedConnections: 0,
      directConnections: 0,
      blockedConnections: 0,
      trackedAppsCount: 0,
      sampledAtMs: Date.now(),
      history: [],
      sysUpBps: 0,
      sysDownBps: 0,
      sysActiveConnections: 0,
      sysHistory: [],
      minuteHistory: [],
      sysMinuteHistory: [],
      nics: []
    })

    useAppStore.setState({
      settings: { ...baseSettings, systemProxyEnabled: true, tunEnabled: false },
      coreStatus: stoppedStatus
    })

    try {
      const view = render(
        <Layout>
          <DashboardPage />
        </Layout>
      )
      expect(screen.getByText('待内核启动')).toBeTruthy()
      const guard = screen.getByTestId('widget-core-guard')
      expect(within(guard).getByText('已停止')).toBeTruthy()

      getLiveTelSpy.mockResolvedValue({
        running: true,
        uptimeSecs: 1,
        upBps: 0,
        downBps: 0,
        uploadTotal: 0,
        downloadTotal: 0,
        memoryBytes: 1024,
        activeConnections: 0,
        proxiedConnections: 0,
        directConnections: 0,
        blockedConnections: 0,
        trackedAppsCount: 0,
        sampledAtMs: Date.now(),
        history: [],
        sysUpBps: 0,
        sysDownBps: 0,
        sysActiveConnections: 0,
        sysHistory: [],
        minuteHistory: [],
        sysMinuteHistory: [],
        nics: []
      })

      fireEvent.click(within(guard).getByRole('button', { name: /启动/ }))
      await waitFor(() => {
        expect(startCoreSpy).toHaveBeenCalledTimes(1)
        expect(within(guard).getByText('运行中')).toBeTruthy()
        expect(screen.getByText('已接管')).toBeTruthy()
      })
      view.unmount()

      // Also verify telemetry false -> true transition triggers refreshCore()
      resetRuntimeWarmCacheForTests()
      getCoreStatusSpy.mockClear()
      useAppStore.setState({
        settings: { ...baseSettings, systemProxyEnabled: true, tunEnabled: false },
        coreStatus: stoppedStatus
      })
      const view2 = render(<DashboardPage />)
      await waitFor(() => {
        expect(getCoreStatusSpy).toHaveBeenCalled()
      })
      view2.unmount()
    } finally {
      startCoreSpy.mockRestore()
      getCoreStatusSpy.mockRestore()
      getLiveTelSpy.mockRestore()
      useAppStore.setState({
        settings: origState.settings,
        coreStatus: origState.coreStatus
      })
      resetRuntimeWarmCacheForTests()
    }
  })

  it('defaults AppProxy to PROXY, preserves locked proxyNode on quick click, and auto-saves Step 1->2 edits', async () => {
    const origState = useAppStore.getState()
    const baseSettings = origState.settings ?? (await api.getSettings())
    const lockedRule = {
      id: 'app-chatgpt-lock',
      name: 'ChatGPT',
      enabled: true,
      matchKind: 'exePath' as const,
      matchValue: 'ChatGPT.exe',
      exePath: 'C:\\Apps\\ChatGPT.exe',
      iconDataUrl: null,
      includeChildren: true,
      cmdlinePattern: null,
      target: {
        kind: 'proxyNode' as const,
        group: '自有VPS',
        node: 'SG-VLESS'
      },
      verifiedHits: 3,
      lastExitIp: null
    }
    const groups = [
      {
        name: '账号信息',
        groupType: 'Selector',
        now: '剩余 100G',
        all: ['剩余 100G', 'DIRECT'],
        icon: null,
        hidden: false
      },
      {
        name: 'PROXY',
        groupType: 'Selector',
        now: 'SG-VLESS',
        all: ['SG-VLESS', 'HK-HY2'],
        icon: null,
        hidden: false
      },
      {
        name: '自有VPS',
        groupType: 'Selector',
        now: 'HK-HY2',
        all: ['SG-VLESS', 'HK-HY2'],
        icon: null,
        hidden: false
      }
    ]
    const nodes = {
      '剩余 100G': {
        name: '剩余 100G',
        proxyType: 'Direct',
        now: null,
        all: [],
        delay: null,
        dialerProxy: null,
        udp: false
      },
      'SG-VLESS': {
        name: 'SG-VLESS',
        proxyType: 'Vless',
        now: null,
        all: [],
        delay: 75,
        dialerProxy: null,
        udp: true
      },
      'HK-HY2': {
        name: 'HK-HY2',
        proxyType: 'Hysteria2',
        now: null,
        all: [],
        delay: 48,
        dialerProxy: null,
        udp: true
      }
    }
    const saveRuleSpy = vi.spyOn(api, 'saveAppRule').mockResolvedValue([lockedRule])
    const listRulesSpy = vi.spyOn(api, 'listAppRules').mockResolvedValue([lockedRule])

    useAppStore.setState({
      settings: {
        ...baseSettings,
        appSplitEnabled: true,
        appSplitMode: 'auto',
        appDefaultProxyGroup: ''
      },
      proxies: { coreRunning: true, groups, nodes },
      appRules: [lockedRule],
      chains: []
    })

    try {
      const view = render(<AppProxyPage />)
      // Clicking already-active 强制代理 must not clobber locked proxyNode
      fireEvent.click(screen.getByRole('button', { name: '强制代理' }))
      expect(saveRuleSpy).not.toHaveBeenCalled()

      // Summary reflects locked node semantics
      expect(screen.getByText(/锁定节点 · SG-VLESS（自有VPS）/)).toBeTruthy()

      // Open edit modal and switch Step 2 node -> immediate auto-save fires
      fireEvent.click(screen.getByRole('button', { name: '编辑规则 ChatGPT' }))
      expect(await screen.findByTestId('cascade-lock-indicator')).toBeTruthy()
      expect(screen.getByTestId('cascade-lock-indicator').textContent).toContain('已锁定指定节点')

      fireEvent.click(within(screen.getByTestId('cascade-stage2')).getByRole('button'))
      fireEvent.click(await screen.findByRole('option', { name: /^HK-HY2/ }))

      await waitFor(() => {
        expect(saveRuleSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'app-chatgpt-lock',
            target: { kind: 'proxyNode', group: '自有VPS', node: 'HK-HY2' }
          })
        )
      })
      expect(await screen.findByTestId('app-rule-autosave-badge')).toBeTruthy()
      view.unmount()
    } finally {
      saveRuleSpy.mockRestore()
      listRulesSpy.mockRestore()
      useAppStore.setState({
        settings: origState.settings,
        proxies: origState.proxies,
        appRules: origState.appRules,
        chains: origState.chains
      })
    }
  })

  it('embeds IP purity meter inside info card and stretches map in split mode', () => {
    const view = render(
      <IpPureInspector
        data={{
          ip: '198.51.100.16',
          country: 'China',
          countryCode: 'CN',
          region: 'Shanghai',
          city: 'Shanghai',
          asn: 'AS56045',
          org: 'China Mobile',
          isp: 'China Mobile',
          riskScore: 6,
          purityScore: 94,
          networkType: 'residential',
          isNative: true,
          latitude: 28.68,
          longitude: 115.85
        }}
        showTable
        showIpGeo
        showRiskTags
        showPurityBar
        showMap
      />
    )
    const infoCard = screen.getByTestId('ippure-info-card')
    const purityMeter = screen.getByTestId('ippure-purity-meter')
    const splitLayout = screen.getByTestId('ippure-split-layout')
    const mapEl = screen.getByTestId('ippure-map')

    expect(infoCard.contains(purityMeter)).toBe(true)
    expect(splitLayout.className).toContain('flex-1')
    expect(splitLayout.className).toContain('h-full')
    expect(mapEl.className).toContain('min-h-[180px]')
    expect(mapEl.className).toContain('@[420px]:flex-1')
    expect(mapEl.className).toContain('@[420px]:h-full')
    view.unmount()
  })

  it('Round 58: splices resources after rules, darkens #0284C7 in light mode, renders Onboarding banner/dismissal, and drives ResourcesPage providers + GeoX-URL', async () => {
    const { normalizeAdvancedCustomization } = await import('../types/sparklex')
    const { applyVisualCustomizationToDocument } = await import('../store/useAppStore')
    const { ResourcesPage } = await import('../pages/Resources')

    // 1. Legacy navOrder migration splices 'resources' right after 'rules'
    const migrated = normalizeAdvancedCustomization({
      layoutSchemaVersion: 4,
      navOrder: ['dashboard', 'rules', 'toolbox', 'settings'] as never
    })
    expect(migrated.navOrder.indexOf('resources')).toBe(migrated.navOrder.indexOf('rules') + 1)

    // 2. Built-in #0284C7 (lum ~0.206) must be darkened via color-mix in light mode
    const prevSettings = useAppStore.getState().settings
    const prevProfiles = useAppStore.getState().profiles
    const prevCore = useAppStore.getState().coreStatus
    const prevTheme = document.documentElement.dataset.theme
    try {
      document.documentElement.dataset.theme = 'light'
      if (prevSettings) {
        applyVisualCustomizationToDocument({
          ...prevSettings,
          advanced: {
            ...normalizeAdvancedCustomization(prevSettings.advanced),
            accentColor: '#0284C7'
          }
        })
        expect(document.documentElement.style.getPropertyValue('--brand-text')).toContain('color-mix')
      }

      // 3. Onboarding banner appears when profiles are empty and dismisses permanently
      await useAppStore.getState().bootstrap()
      const freshSettings = useAppStore.getState().settings!
      useAppStore.setState({
        profiles: { activeId: null, profiles: [] },
        coreStatus: {
          ...(useAppStore.getState().coreStatus ?? {
            running: false,
            pid: null,
            version: null,
            mixedPort: 17890,
            controllerPort: 17897,
            configPath: '',
            lastError: null
          }),
          running: false,
          mihomoPath: null
        },
        settings: {
          ...freshSettings,
          advanced: {
            ...normalizeAdvancedCustomization(freshSettings.advanced),
            onboardingDismissed: false
          }
        }
      })
      const dash = render(<DashboardPage />)
      expect(await dash.findByTestId('onboarding-banner')).toBeInTheDocument()
      // 3a. Clicking "前往配置内核" navigates to Settings with proxy_core tab intent
      fireEvent.click(dash.getByTestId('onboarding-go-core-btn'))
      expect(useAppStore.getState().page).toBe('settings')
      expect(useAppStore.getState().settingsTabIntent).toBe('proxy_core')
      const { SettingsPage } = await import('../pages/Settings')
      const settingsView = render(<SettingsPage />)
      expect(await settingsView.findByTestId('settings-core-update-box')).toBeInTheDocument()
      settingsView.unmount()

      fireEvent.click(dash.getByTestId('onboarding-open-btn'))
      expect(await screen.findByTestId('onboarding-modal-content')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('onboarding-dismiss-permanently'))
      await waitFor(() => {
        expect(dash.queryByTestId('onboarding-banner')).not.toBeInTheDocument()
      })
      expect(useAppStore.getState().settings?.advanced?.onboardingDismissed).toBe(true)

      // 3b. Hiding all dashboard widgets in-place must NOT trigger a Rules-of-Hooks crash
      act(() => {
        const cur = useAppStore.getState().settings!
        useAppStore.setState({
          settings: {
            ...cur,
            advanced: {
              ...normalizeAdvancedCustomization(cur.advanced),
              dashboardWidgets: []
            }
          }
        })
      })
      expect(dash.getByText('当前概览组件已全部隐藏')).toBeInTheDocument()
      dash.unmount()

      // 4a. ResourcesPage skips provider calls while core is stopped
      const ppSpy = vi.spyOn(api, 'getProxyProviders')
      const rpSpy = vi.spyOn(api, 'getRuleProviders')
      try {
        const stoppedView = render(<ResourcesPage />)
        await waitFor(() => {
          expect(stoppedView.getByText(/Mihomo 内核尚未启动/)).toBeInTheDocument()
        })
        expect(ppSpy).not.toHaveBeenCalled()
        expect(rpSpy).not.toHaveBeenCalled()
        stoppedView.unmount()
      } finally {
        ppSpy.mockRestore()
        rpSpy.mockRestore()
      }

      // 4b. ResourcesPage renders providers when running, validates integer interval, and saves GeoX-URL
      useAppStore.setState({
        coreStatus: {
          ...(useAppStore.getState().coreStatus!),
          running: true
        }
      })
      const resView = render(<ResourcesPage />)
      expect(await resView.findByText('sg-airport-pool')).toBeInTheDocument()
      fireEvent.click(resView.getByRole('button', { name: /规则集合/ }))
      expect(await resView.findByText('direct-cn')).toBeInTheDocument()
      fireEvent.click(resView.getByRole('button', { name: /Geo 数据库/ }))
      expect(await resView.findByText('geoip.dat')).toBeInTheDocument()
      fireEvent.change(resView.getByLabelText(/自动更新间隔/), { target: { value: '12.5' } })
      fireEvent.click(resView.getByTestId('resources-save-geo-btn'))
      await waitFor(() => {
        expect(useAppStore.getState().toast?.type).toBe('err')
      })
      fireEvent.change(resView.getByLabelText(/自动更新间隔/), { target: { value: '12' } })
      fireEvent.click(resView.getByRole('button', { name: '填入官方预设' }))
      fireEvent.click(resView.getByTestId('resources-save-geo-btn'))
      await waitFor(() => {
        expect(useAppStore.getState().settings?.advanced?.geoxGeoipUrl).toContain('MetaCubeX/meta-rules-dat')
        expect(useAppStore.getState().settings?.advanced?.geoUpdateIntervalHours).toBe(12)
      })
      resView.unmount()

      // 4c. ResourcesPage surfaces real IPC errors instead of swallowing them
      const errSpy = vi.spyOn(api, 'getProxyProviders').mockRejectedValueOnce(new Error('boom-ipc'))
      try {
        const errView = render(<ResourcesPage />)
        expect(await errView.findByTestId('resources-load-error')).toHaveTextContent('boom-ipc')
        errView.unmount()
      } finally {
        errSpy.mockRestore()
      }
    } finally {
      if (prevTheme === undefined) {
        delete document.documentElement.dataset.theme
      } else {
        document.documentElement.dataset.theme = prevTheme
      }
      if (prevSettings) {
        applyVisualCustomizationToDocument(prevSettings)
      }
      useAppStore.setState({
        settings: prevSettings,
        profiles: prevProfiles,
        coreStatus: prevCore
      })
    }
  })

  it('Round 50: Dashboard 3-way PAC switcher, Settings PAC card validation/bypass/preview, and legacy systemProxyEnabled sync', async () => {
    const { DEFAULT_ADVANCED_CUSTOMIZATION, normalizeAdvancedCustomization } = await import('../types/sparklex')
    const prevSettings = useAppStore.getState().settings
    const prevCore = useAppStore.getState().coreStatus
    const prevToast = useAppStore.getState().toast
    try {
      await useAppStore.getState().bootstrap()
      const base = useAppStore.getState().settings!
      useAppStore.setState({
        coreStatus: {
          ...(useAppStore.getState().coreStatus ?? {
            running: true,
            pid: 1234,
            mihomoPath: null,
            version: 'v1.19.0',
            mixedPort: 17890,
            controllerPort: 17897,
            configPath: '',
            lastError: null
          }),
          running: true
        },
        settings: {
          ...base,
          systemProxyEnabled: false,
          systemProxyMode: undefined,
          pacPort: 17899,
          pacCustomBypass: ['localhost', '127.0.0.1'],
          advanced: {
            ...normalizeAdvancedCustomization(base.advanced),
            dashboardWidgets: [...DEFAULT_ADVANCED_CUSTOMIZATION.dashboardWidgets]
          }
        }
      })

      // 1. Legacy systemProxyEnabled=false renders '关闭', switching via patchSettings syncs both fields
      const dash = render(<DashboardPage />)
      const dashSwitch = await dash.findByTestId('dashboard-sysproxy-mode')
      fireEvent.click(within(dashSwitch).getByRole('button', { name: 'PAC' }))
      await waitFor(() => {
        const s = useAppStore.getState().settings!
        expect(s.systemProxyMode).toBe('pac')
        expect(s.systemProxyEnabled).toBe(true)
      })
      fireEvent.click(within(dashSwitch).getByRole('button', { name: '关闭' }))
      await waitFor(() => {
        const s = useAppStore.getState().settings!
        expect(s.systemProxyMode).toBe('off')
        expect(s.systemProxyEnabled).toBe(false)
      })
      dash.unmount()

      // 2. Settings PAC card: mode toggle, port validation, bypass add/remove, copy URL, script preview
      const { SettingsPage } = await import('../pages/Settings')
      const sv = render(<SettingsPage />)
      fireEvent.click(sv.getByRole('tab', { name: '代理与内核' }))
      expect(await sv.findByTestId('settings-pac-card')).toBeInTheDocument()

      fireEvent.click(within(sv.getByTestId('settings-sysproxy-mode')).getByRole('button', { name: 'PAC 自动脚本' }))
      await waitFor(() => {
        expect(useAppStore.getState().settings?.systemProxyMode).toBe('pac')
        expect(useAppStore.getState().settings?.systemProxyEnabled).toBe(true)
      })

      // Collision validation against reserved port 7890
      const portInput = sv.getByTestId('settings-pac-port')
      fireEvent.change(portInput, { target: { value: '7890' } })
      expect(sv.getByText(/7890\/7891\/7897/)).toBeInTheDocument()
      fireEvent.change(portInput, { target: { value: '17999' } })
      fireEvent.blur(portInput)
      await waitFor(() => {
        expect(useAppStore.getState().settings?.pacPort).toBe(17999)
      })

      // Add & remove bypass pattern
      const bypassInput = sv.getByTestId('settings-pac-bypass-input')
      fireEvent.change(bypassInput, { target: { value: '*.corp.example' } })
      fireEvent.click(sv.getByTestId('settings-pac-bypass-add'))
      await waitFor(() => {
        expect(useAppStore.getState().settings?.pacCustomBypass).toContain('*.corp.example')
      })
      fireEvent.click(sv.getByRole('button', { name: '移除直连规则 *.corp.example' }))
      await waitFor(() => {
        expect(useAppStore.getState().settings?.pacCustomBypass).not.toContain('*.corp.example')
      })

      // Preview PAC script
      fireEvent.click(sv.getByTestId('settings-pac-preview-toggle'))
      expect(await sv.findByTestId('settings-pac-preview-code')).toHaveTextContent('FindProxyForURL')
      expect(sv.getByTestId('settings-pac-preview-panel')).toHaveTextContent('http://127.0.0.1:17999/proxy.pac')

      // Duplicate bypass rule shows info toast instead of silently clearing
      fireEvent.change(bypassInput, { target: { value: 'localhost' } })
      fireEvent.click(sv.getByTestId('settings-pac-bypass-add'))
      expect(useAppStore.getState().toast?.type).toBe('info')
      expect(useAppStore.getState().toast?.text).toContain('已存在')

      // Copy PAC URL calls fallback clipboard safely
      const origClipboard = navigator.clipboard
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
      try {
        fireEvent.click(sv.getByTestId('settings-copy-pac-url'))
        await waitFor(() => {
          expect(useAppStore.getState().toast?.text).toContain('PAC 地址')
        })
      } finally {
        Object.defineProperty(navigator, 'clipboard', { value: origClipboard, configurable: true })
      }

      sv.unmount()

      // 3. OverlayMesh !dirty managed launch still triggers Public network confirm modal
      const { OverlayMeshPage } = await import('../pages/OverlayMesh')
      const ovSpy = vi.spyOn(api, 'getOverlayMeshSnapshot').mockResolvedValueOnce({
        ...(await api.getOverlayMeshSnapshot()),
        windowsNetworkProfile: 'public',
        managedEasytierRunning: false
      })
      try {
        const ov = render(<OverlayMeshPage />)
        expect(await ov.findByTestId('overlay-net-profile-badge')).toHaveTextContent('公共网络')
        const startBtn = ov.getByRole('button', { name: /启动托管/ })
        fireEvent.click(startBtn)
        expect(await screen.findByTestId('overlay-public-net-modal')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '复制防火墙命令' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '取消' }))
        ov.unmount()
      } finally {
        ovSpy.mockRestore()
      }
    } finally {
      useAppStore.setState({
        settings: prevSettings,
        coreStatus: prevCore,
        toast: prevToast
      })
    }
  })

  it('Round 51: Settings hotkey recorder validates/saves/clears combos and FloatingWidget renders telemetry & controls', async () => {
    const prevSettings = useAppStore.getState().settings
    const prevToast = useAppStore.getState().toast
    try {
      await useAppStore.getState().bootstrap()
      const { SettingsPage } = await import('../pages/Settings')
      const { FloatingWidget } = await import('../components/FloatingWidget')

      const sv = render(<SettingsPage />)
      fireEvent.click(sv.getByRole('tab', { name: '代理与内核' }))
      expect(await sv.findByTestId('settings-hotkeys-card')).toBeInTheDocument()

      // Record toggleWindow -> bare key & Shift-only rejected -> Ctrl+Shift+1 (code: Digit1) accepted -> duplicate rejected
      fireEvent.click(sv.getByTestId('settings-hotkey-record-toggleWindow'))
      fireEvent.keyDown(window, { key: 'k' })
      expect(sv.getByRole('alert')).toHaveTextContent('修饰键')
      fireEvent.keyDown(window, { key: 'K', shiftKey: true, code: 'KeyK' })
      expect(sv.getByRole('alert')).toHaveTextContent('Shift')
      fireEvent.keyDown(window, { key: '!', ctrlKey: true, shiftKey: true, code: 'Digit1' })
      await waitFor(() => {
        expect(useAppStore.getState().settings?.hotkeys?.toggleWindow).toBe('Ctrl+Shift+1')
      })

      // Duplicate check & tab-switch cancellation
      fireEvent.click(sv.getByTestId('settings-hotkey-record-toggleTun'))
      fireEvent.keyDown(window, { key: '!', ctrlKey: true, shiftKey: true, code: 'Digit1' })
      expect(sv.getByRole('alert')).toHaveTextContent('已被')
      fireEvent.click(sv.getByRole('tab', { name: '外观与字体' }))
      fireEvent.click(sv.getByRole('tab', { name: '代理与内核' }))
      expect(sv.getByTestId('settings-hotkey-record-toggleTun')).toHaveAttribute('aria-pressed', 'false')

      // Floating widget toggle persists through Zustand queue and survives subsequent patchSettings
      const fwToggle = sv.getByLabelText('悬浮流量状态窗')
      fireEvent.click(fwToggle)
      await waitFor(() => {
        expect(useAppStore.getState().settings?.floatingWidgetEnabled).toBe(true)
      })
      fireEvent.click(sv.getByTestId('settings-hotkey-clear-toggleWindow'))
      await waitFor(() => {
        expect(useAppStore.getState().settings?.hotkeys?.toggleWindow).toBe('')
        expect(useAppStore.getState().settings?.floatingWidgetEnabled).toBe(true)
      })

      // Mock saveSettings normalizes & rejects alias/order duplicate
      const cur = useAppStore.getState().settings!
      await expect(
        api.saveSettings({
          ...cur,
          hotkeys: {
            toggleWindow: 'Alt+Control+S',
            cycleSysproxy: 'Ctrl+Alt+S',
            toggleTun: '',
            cycleProxyMode: ''
          }
        })
      ).rejects.toThrow(/冲突/)
      sv.unmount()

      // FloatingWidget renders speed, mode cycle, open main, and close button
      const fw = render(<FloatingWidget />)
      expect(await fw.findByTestId('floating-widget')).toBeInTheDocument()
      expect(fw.getByTestId('floating-widget-up')).toHaveTextContent('/s')
      expect(fw.getByTestId('floating-widget-down')).toHaveTextContent('/s')
      const modeBtn = fw.getByTestId('floating-widget-mode')
      expect(modeBtn).toHaveTextContent('规则')
      fireEvent.click(modeBtn)
      await waitFor(() => {
        expect(fw.getByTestId('floating-widget-mode')).toHaveTextContent('全局')
      })
      fireEvent.click(fw.getByTestId('floating-widget-close'))
      await waitFor(async () => {
        expect((await api.getSettings()).floatingWidgetEnabled).toBe(false)
      })
      fw.unmount()
    } finally {
      if (prevSettings) await api.saveSettings(prevSettings)
      useAppStore.setState({ settings: prevSettings, toast: prevToast })
    }
  })

  it('Round 52: WinDivert UI converged and Settings service diagnostics card + Toolbox read-only status line handle races, errors, and gating', async () => {
    const prevSettings = useAppStore.getState().settings
    const prevToast = useAppStore.getState().toast
    try {
      await useAppStore.getState().bootstrap()
      const { SettingsPage } = await import('../pages/Settings')
      const { ToolboxPage } = await import('../pages/Toolbox')
      const { AppProxyPage } = await import('../pages/AppProxy')
      const { Layout } = await import('../components/Layout')

      // 1. Legacy engineMode: 'winDivert' must NOT show WinDivert badge in Layout
      useAppStore.setState({
        settings: { ...useAppStore.getState().settings!, engineMode: 'winDivert' }
      })
      const lay = render(
        <Layout>
          <div>child</div>
        </Layout>
      )
      expect(lay.queryByText(/WinDivert/i)).not.toBeInTheDocument()
      lay.unmount()

      // 2. Settings service error state keeps install disabled
      const errSpy = vi.spyOn(api, 'getServiceStatus').mockRejectedValueOnce(new Error('IPC down'))
      const svErr = render(<SettingsPage />)
      fireEvent.click(svErr.getByRole('tab', { name: '代理与内核' }))
      expect(await svErr.findByTestId('settings-service-error')).toHaveTextContent('IPC down')
      expect(svErr.getByTestId('settings-service-install-btn')).toBeDisabled()
      svErr.unmount()
      errSpy.mockRestore()

      // 3. canManage: false disables button & renders amber hint
      const isoSpy = vi.spyOn(api, 'getServiceStatus').mockResolvedValueOnce({
        installed: false,
        running: false,
        pipeReachable: false,
        protocolVersion: 1,
        servicePid: null,
        message: '隔离模式',
        canManage: false
      })
      const svIso = render(<SettingsPage />)
      fireEvent.click(svIso.getByRole('tab', { name: '代理与内核' }))
      await waitFor(() => {
        expect(svIso.getByTestId('settings-service-installed-pill')).toHaveTextContent('未安装')
      })
      expect(svIso.getByTestId('settings-service-install-btn')).toBeDisabled()
      expect(svIso.getByText('隔离数据目录已禁用服务变更')).toBeInTheDocument()
      svIso.unmount()
      isoSpy.mockRestore()

      // 4. Stale refresh race + loading disable + double-click lock + install -> uninstall flip
      let resolveStale!: (v: import('../types/sparklex').ServiceStatusSnapshot) => void
      const getSvcSpy = vi
        .spyOn(api, 'getServiceStatus')
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveStale = res
            })
        )
        .mockResolvedValue({
          installed: false,
          running: false,
          pipeReachable: false,
          protocolVersion: 1,
          servicePid: null,
          message: '尚未安装 PrismlineService（可选）',
          canManage: true
        })
      const installSpy = vi.spyOn(api, 'installPrismlineService').mockResolvedValue({
        installed: true,
        running: true,
        pipeReachable: true,
        protocolVersion: 1,
        servicePid: 99123,
        message: 'PrismlineService 运行中且 Named Pipe 鉴权连通',
        canManage: true
      })
      const uninstallSpy = vi.spyOn(api, 'uninstallPrismlineService').mockResolvedValue({
        installed: false,
        running: false,
        pipeReachable: false,
        protocolVersion: 1,
        servicePid: null,
        message: '尚未安装 PrismlineService（可选）',
        canManage: true
      })
      try {
        const sv = render(<SettingsPage />)
        fireEvent.click(sv.getByRole('tab', { name: '代理与内核' }))
        expect(sv.queryByText(/WinDivert/i)).not.toBeInTheDocument()
        expect(await sv.findByTestId('settings-service-card')).toBeInTheDocument()
        // While initial request is pending, install button MUST stay disabled
        expect(sv.getByTestId('settings-service-install-btn')).toBeDisabled()

        // Switch away and back (triggers call #2 which resolves immediately, superseding stale call #1)
        fireEvent.click(sv.getByRole('tab', { name: '外观与字体' }))
        fireEvent.click(sv.getByRole('tab', { name: '代理与内核' }))
        await waitFor(() => {
          expect(sv.getByTestId('settings-service-install-btn')).not.toBeDisabled()
        })

        // Cancel modal must not install
        fireEvent.click(sv.getByTestId('settings-service-install-btn'))
        expect(await screen.findByTestId('settings-service-confirm-modal')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '取消' }))
        expect(installSpy).not.toHaveBeenCalled()

        // Switching tab closes service confirm modal cleanly
        fireEvent.click(sv.getByTestId('settings-service-install-btn'))
        expect(await screen.findByTestId('settings-service-confirm-modal')).toBeInTheDocument()
        fireEvent.click(sv.getByRole('tab', { name: '外观与字体' }))
        expect(screen.queryByTestId('settings-service-confirm-modal')).not.toBeInTheDocument()
        fireEvent.click(sv.getByRole('tab', { name: '代理与内核' }))

        await waitFor(() => {
          expect(sv.getByTestId('settings-service-install-btn')).not.toBeDisabled()
        })
        fireEvent.click(sv.getByTestId('settings-service-install-btn'))
        const submitBtn = await screen.findByTestId('settings-service-confirm-submit')
        fireEvent.click(submitBtn)
        fireEvent.click(submitBtn)
        await waitFor(() => expect(installSpy).toHaveBeenCalledTimes(1))
        await waitFor(() => {
          expect(sv.getByTestId('settings-service-installed-pill')).toHaveTextContent('已安装')
        })
        // Resolve older stale response — must NOT flip back to 未安装
        resolveStale?.({
          installed: false,
          running: false,
          pipeReachable: false,
          protocolVersion: 1,
          servicePid: null,
          message: 'stale',
          canManage: true
        })
        await Promise.resolve()
        expect(sv.getByTestId('settings-service-installed-pill')).toHaveTextContent('已安装')

        // Uninstall flow
        fireEvent.click(sv.getByTestId('settings-service-uninstall-btn'))
        expect(await screen.findByTestId('settings-service-confirm-modal')).toHaveTextContent('停止并移除')
        fireEvent.click(await screen.findByTestId('settings-service-confirm-submit'))
        await waitFor(() => expect(uninstallSpy).toHaveBeenCalledTimes(1))
        await waitFor(() => {
          expect(sv.getByTestId('settings-service-installed-pill')).toHaveTextContent('未安装')
        })
        sv.unmount()

        // 5. Toolbox read-only status line (connected + error fallback)
        const tbSvcSpy = vi
          .spyOn(api, 'getServiceStatus')
          .mockResolvedValueOnce({
            installed: true,
            running: true,
            pipeReachable: false,
            protocolVersion: 1,
            servicePid: 42,
            message: 'running',
            canManage: true
          })
          .mockRejectedValueOnce(new Error('offline'))
        const tb = render(<ToolboxPage />)
        expect(await tb.findByTestId('toolbox-service-status-line')).toHaveTextContent('已安装 · 运行中 · IPC 未连通')
        expect(tb.getByText('安全修复与引擎状态')).toBeInTheDocument()
        tb.unmount()

        const tbErr = render(<ToolboxPage />)
        expect(await tbErr.findByTestId('toolbox-service-status-line')).toHaveTextContent('状态暂不可用')
        tbErr.unmount()

        // Toolbox skips getServiceStatus when env_audit widget is hidden
        tbSvcSpy.mockClear()
        const curSet = useAppStore.getState().settings!
        useAppStore.setState({
          settings: {
            ...curSet,
            advanced: {
              ...normalizeAdvancedCustomization(curSet.advanced),
              toolboxWidgets: ['exit_matrix']
            }
          }
        })
        const tbHidden = render(<ToolboxPage />)
        await Promise.resolve()
        expect(tbSvcSpy).not.toHaveBeenCalled()
        tbHidden.unmount()
        useAppStore.setState({ settings: curSet })
        tbSvcSpy.mockRestore()

        // 5b. Settings uninstall button disabled when canManage is false & tab-switch during in-flight install preserves result
        const busySvcSpy = vi.spyOn(api, 'getServiceStatus').mockResolvedValue({
          installed: true,
          running: true,
          pipeReachable: true,
          protocolVersion: 1,
          servicePid: 77,
          message: 'isolated',
          canManage: false
        })
        const svUnIso = render(<SettingsPage />)
        fireEvent.click(svUnIso.getByRole('tab', { name: '代理与内核' }))
        expect(await svUnIso.findByTestId('settings-service-uninstall-btn')).toBeDisabled()
        svUnIso.unmount()
        busySvcSpy.mockRestore()

        let resolveInstall!: (v: import('../types/sparklex').ServiceStatusSnapshot) => void
        const getSvcInFlightSpy = vi.spyOn(api, 'getServiceStatus').mockResolvedValue({
          installed: false,
          running: false,
          pipeReachable: false,
          protocolVersion: 1,
          servicePid: null,
          message: 'off',
          canManage: true
        })
        const slowInstallSpy = vi.spyOn(api, 'installPrismlineService').mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveInstall = res
            })
        )
        const svSlow = render(<SettingsPage />)
        fireEvent.click(svSlow.getByRole('tab', { name: '代理与内核' }))
        await waitFor(() => expect(svSlow.getByTestId('settings-service-install-btn')).not.toBeDisabled())
        fireEvent.click(svSlow.getByTestId('settings-service-install-btn'))
        fireEvent.click(await screen.findByTestId('settings-service-confirm-submit'))
        // Switch away and back while install is in-flight — must NOT overwrite with getServiceStatus
        getSvcInFlightSpy.mockClear()
        fireEvent.click(svSlow.getByRole('tab', { name: '外观与字体' }))
        fireEvent.click(svSlow.getByRole('tab', { name: '代理与内核' }))
        expect(getSvcInFlightSpy).not.toHaveBeenCalled()
        resolveInstall({
          installed: true,
          running: true,
          pipeReachable: true,
          protocolVersion: 1,
          servicePid: 88,
          message: 'ok',
          canManage: true
        })
        await waitFor(() => {
          expect(svSlow.getByTestId('settings-service-installed-pill')).toHaveTextContent('已安装')
        })
        svSlow.unmount()
        getSvcInFlightSpy.mockRestore()
        slowInstallSpy.mockRestore()

        // 6. AppProxy no longer offers WinDivert placeholder button
        const ap = render(<AppProxyPage />)
        expect(ap.queryByRole('button', { name: /WinDivert/i })).not.toBeInTheDocument()
        ap.unmount()
      } finally {
        getSvcSpy.mockRestore()
        installSpy.mockRestore()
        uninstallSpy.mockRestore()
      }
    } finally {
      if (prevSettings) await api.saveSettings(prevSettings)
      useAppStore.setState({ settings: prevSettings, toast: prevToast })
    }
  })

  it('Round 53: Override Manager CRUD/reorder/toggle/profile-scope/diff modal and CSP-safe zero-network JS sandbox', async () => {
    const prevSettings = useAppStore.getState().settings
    const prevProfiles = useAppStore.getState().profiles
    const prevToast = useAppStore.getState().toast
    try {
      await useAppStore.getState().bootstrap()
      const {
        buildSandboxedWorkerSource,
        computeConfigPatchObject,
        runJsOverrideInSandbox
      } = await import('../utils/jsOverrideSandbox')
      const { ProfilesPage } = await import('../pages/Profiles')

      // 1. Worker source avoids new Function/eval (CSP-safe) and locks down network/IPC globals
      const src = buildSandboxedWorkerSource('function main(c) { c.x = 1; return c; }')
      expect(src).not.toContain('new Function')
      expect(src).not.toContain('eval(')
      expect(src).toContain("'fetch'")
      expect(src).toContain("'XMLHttpRequest'")
      expect(src).toContain("'WebSocket'")
      expect(src).toContain("'WebTransport'")
      expect(src).toContain("'importScripts'")
      expect(src).toContain("'Worker'")
      expect(src).toContain('Object.prototype')
      expect(src).toContain("'postMessage'")
      expect(src).toContain("'addEventListener'")
      expect(src).toContain("'onmessage'")
      expect(src).toContain('configurable: false')
      // __sxPost must stay block-scoped above __sxRunMain so userScript cannot access it
      expect(src.indexOf('const __sxPost')).toBeLessThan(src.indexOf('function __sxRunMain'))
      expect(src.slice(src.indexOf('function __sxRunMain'))).not.toContain('__sxPost')

      // Key-level patch preserves untouched keys & emits -deletedKey
      const patch = computeConfigPatchObject(
        { 'mixed-port': 17890, 'drop-key': 1, rules: ['MATCH,PROXY'] },
        { 'mixed-port': 17890, 'log-level': 'debug', rules: ['MATCH,DIRECT'] }
      )
      expect(patch).toEqual({
        '-drop-key': true,
        'log-level': 'debug',
        rules: ['MATCH,DIRECT']
      })

      // jsdom has no Worker — returns clean structured error
      const sbRes = await runJsOverrideInSandbox('mixed-port: 17890\n', 'function main(c){return c;}')
      expect(sbRes.ok).toBe(false)
      expect(sbRes.error).toContain('Web Worker')

      // 2. ProfilesPage Override Manager full flow: create YAML -> switch kind swaps default snippet -> create JS -> toggle -> reorder -> diff -> delete
      const pv = render(<ProfilesPage />)
      expect(await pv.findByTestId('profiles-overrides-panel')).toBeInTheDocument()

      fireEvent.click(pv.getByTestId('overrides-new-yaml-btn'))
      const editor = (await screen.findByTestId('override-content-editor')) as HTMLTextAreaElement
      expect(editor.value).toContain('+rules:')
      // Switching YAML -> JS swaps default snippet automatically
      fireEvent.click(screen.getByRole('button', { name: 'JS 沙箱' }))
      expect(editor.value).toContain('function main(config)')
      // Empty name shows inline error instead of silently creating
      fireEvent.click(screen.getByTestId('override-run-sandbox-btn'))
      expect(await screen.findByTestId('override-editor-error')).toHaveTextContent('覆写名称')
      // Switch back to YAML and save first override
      fireEvent.click(screen.getByRole('button', { name: 'YAML 合并' }))
      expect(editor.value).toContain('+rules:')
      fireEvent.change(screen.getByTestId('override-name-input'), {
        target: { value: 'YamlFirst' }
      })
      fireEvent.click(screen.getByTestId('override-save-btn'))
      expect(await pv.findByText('YamlFirst')).toBeInTheDocument()

      // Create second profile-scoped JS override using target selector
      fireEvent.click(pv.getByTestId('overrides-new-js-btn'))
      fireEvent.change(await screen.findByTestId('override-name-input'), {
        target: { value: 'JsSecond' }
      })
      fireEvent.click(screen.getByRole('button', { name: '指定订阅' }))
      expect(await screen.findByTestId('override-profile-select-wrap')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('override-save-btn'))
      expect(await pv.findByText('JsSecond')).toBeInTheDocument()

      // Reorder second override up
      fireEvent.click(pv.getByRole('button', { name: '上移覆写 JsSecond' }))
      await waitFor(() => {
        const listText = pv.getByTestId('overrides-list').textContent ?? ''
        expect(listText.indexOf('JsSecond')).toBeLessThan(listText.indexOf('YamlFirst'))
      })

      // Toggle off first override
      const toggleBtn = pv.getByRole('switch', { name: '切换覆写 YamlFirst' })
      fireEvent.click(toggleBtn)
      await waitFor(() => {
        expect(pv.getByRole('switch', { name: '切换覆写 YamlFirst' })).toHaveAttribute(
          'aria-checked',
          'false'
        )
      })

      // Diff preview shows enabled JsSecond
      fireEvent.click(pv.getByTestId('overrides-preview-diff-btn'))
      expect(await screen.findByTestId('override-diff-modal')).toHaveTextContent('JsSecond')
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('override-diff-modal')).not.toBeInTheDocument())

      // Delete both overrides to keep mock state clean
      for (const n of ['JsSecond', 'YamlFirst']) {
        fireEvent.click(pv.getByRole('button', { name: `删除覆写 ${n}` }))
        fireEvent.click(await screen.findByTestId('override-confirm-delete-btn'))
        await waitFor(() => expect(pv.queryByText(n)).not.toBeInTheDocument())
      }
      pv.unmount()
    } finally {
      const rem = await api.listOverrides()
      for (const it of rem.items) await api.deleteOverride(it.id)
      useAppStore.setState({
        settings: prevSettings,
        profiles: prevProfiles,
        toast: prevToast
      })
    }
  })

  it('Round 54: Zero-dep CodeEditor handles YAML lint line pin, Ctrl+F Escape inside Modal, Tab/Shift+Tab indent, and mounts in Profiles/Overrides/Settings', async () => {
    const { CodeEditor } = await import('../components/CodeEditor')
    const { Modal } = await import('../components/Modal')
    const { SettingsPage } = await import('../pages/Settings')
    const { ProfilesPage } = await import('../pages/Profiles')

    // 1. Standalone CodeEditor inside Modal: Ctrl+F -> match count -> Escape keeps Modal open
    const modalClose = vi.fn()
    const Wrapper = () => {
      const [val, setVal] = useState('rules:\n  - DOMAIN,alpha.test,PROXY\n  - DOMAIN,alpha.test,DIRECT\n')
      return (
        <Modal open title="编辑器测试弹窗" onClose={modalClose}>
          <CodeEditor
            testId="demo-editor"
            ariaLabel="YAML 编辑器"
            language="yaml"
            value={val}
            onChange={setVal}
          />
        </Modal>
      )
    }
    const view = render(<Wrapper />)
    const ta = (await screen.findByTestId('demo-editor')) as HTMLTextAreaElement

    // Tab inserts 2 spaces, Shift+Tab outdents 2 spaces
    ta.setSelectionRange(0, 0)
    fireEvent.keyDown(ta, { key: 'Tab' })
    await waitFor(() => expect(ta.value.startsWith('  rules:')).toBe(true))
    ta.setSelectionRange(0, 2)
    fireEvent.keyDown(ta, { key: 'Tab', shiftKey: true })
    await waitFor(() => expect(ta.value.startsWith('rules:')).toBe(true))

    // Ctrl+F search finds 2 matches; Enter advances; Escape closes search bar WITHOUT closing Modal
    fireEvent.keyDown(ta, { key: 'f', ctrlKey: true })
    const searchInput = await screen.findByTestId('code-editor-search-input')
    fireEvent.change(searchInput, { target: { value: 'alpha.test' } })
    expect(screen.getByTestId('code-editor-search-count')).toHaveTextContent('1/2')
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    expect(screen.getByTestId('code-editor-search-count')).toHaveTextContent('2/2')
    fireEvent.keyDown(searchInput, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('code-editor-search-bar')).not.toBeInTheDocument())
    expect(modalClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Invalid YAML triggers debounced lint error line pin
    fireEvent.change(ta, { target: { value: 'ok: 1\nbad: [1, 2\n' } })
    const errBox = await screen.findByTestId('code-editor-error', {}, { timeout: 1500 })
    expect(errBox).toHaveAttribute('role', 'alert')
    const errGutter = screen.getByTestId('code-editor-gutter').querySelector('[data-error-line="true"]')
    expect(errGutter).not.toBeNull()
    view.unmount()

    // 2. SettingsPage mounts CodeEditor for custom CSS
    const prevSettings = useAppStore.getState().settings
    const prevProfiles = useAppStore.getState().profiles
    try {
      await useAppStore.getState().bootstrap()
      const sv = render(<SettingsPage />)
      fireEvent.click(await sv.findByRole('tab', { name: '界面与模块定制' }))
      expect(await sv.findByTestId('settings-custom-css-editor')).toBeInTheDocument()
      sv.unmount()

      // 3. ProfilesPage Override modal mounts CodeEditor with override-content-editor testId & 4 YAML presets
      const pv = render(<ProfilesPage />)
      fireEvent.click(await pv.findByTestId('overrides-new-yaml-btn'))
      const ovEditor = (await screen.findByTestId('override-content-editor')) as HTMLTextAreaElement
      expect(screen.getByTestId('override-content-editor-wrapper')).toBeInTheDocument()
      expect(screen.getByTestId('override-yaml-presets')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('override-preset-ai-routing'))
      expect(ovEditor.value).toContain('openai.com')
      expect((screen.getByTestId('override-name-input') as HTMLInputElement).value).toBe('AI 服务增强路由')
      fireEvent.click(screen.getByTestId('override-preset-fake-ip-skip'))
      expect(ovEditor.value).toContain('fake-ip-filter+')
      pv.unmount()
    } finally {
      useAppStore.setState({ settings: prevSettings, profiles: prevProfiles })
    }
  })

  it('Round 55: Workspace presets allowlist export/import and Ctrl+K CommandPalette navigation/focus restore', async () => {
    const {
      exportWorkspacePresetJson,
      parseWorkspacePresetJson
    } = await import('../utils/workspacePresets')
    const { normalizeAdvancedCustomization } = await import('../types/sparklex')
    const { Layout } = await import('../components/Layout')
    const { SettingsPage } = await import('../pages/Settings')

    // 1. Export omits customCss & wallpaperDataPath; import rejects unknown/secret keys & >64 KiB
    const adv = normalizeAdvancedCustomization({
      accentColor: '#006FEE',
      customCss: 'body { color: red; }',
      wallpaperDataPath: 'C:\\secret.png'
    })
    const exported = exportWorkspacePresetJson(adv, 'dark')
    expect(exported).not.toContain('customCss')
    expect(exported).not.toContain('secret.png')
    const parsed = parseWorkspacePresetJson(exported)
    expect(parsed.schema).toBe('prismline-workspace-preset')
    expect(parsed.theme).toBe('dark')
    expect(parsed.preset.accentColor).toBe('#006FEE')

    // Legacy SparkleX workspace preset schema remains readable for smooth migration
    const legacyParsed = parseWorkspacePresetJson(
      JSON.stringify({
        schema: 'sparklex-workspace-preset',
        version: 1,
        theme: 'light',
        preset: { sidebarStyle: 'soft' }
      })
    )
    expect(legacyParsed.preset.sidebarStyle).toBe('soft')

    expect(() =>
      parseWorkspacePresetJson(
        JSON.stringify({
          schema: 'prismline-workspace-preset',
          version: 1,
          preset: { customCss: 'evil' }
        })
      )
    ).toThrow(/不允许/)
    expect(() =>
      parseWorkspacePresetJson(' '.repeat(65 * 1024))
    ).toThrow(/64 KiB/)

    const prevSettings = useAppStore.getState().settings
    const prevPage = useAppStore.getState().page
    try {
      await useAppStore.getState().bootstrap()

      // 2. SettingsPage applies named preset & validates bad JSON import inline
      const sv = render(<SettingsPage />)
      expect(await sv.findByTestId('settings-workspace-presets-card')).toBeInTheDocument()
      fireEvent.click(sv.getByTestId('workspace-preset-glass-acrylic'))
      await waitFor(() =>
        expect(useAppStore.getState().settings?.advanced?.wallpaperPreset).toBe('aurora')
      )
      fireEvent.click(sv.getByTestId('workspace-preset-import-btn'))
      const badTa = await screen.findByTestId('workspace-preset-import-textarea')
      fireEvent.change(badTa, { target: { value: '{"schema":"bad"}' } })
      fireEvent.click(screen.getByTestId('workspace-preset-import-confirm'))
      expect(await screen.findByTestId('workspace-preset-import-error')).toHaveAttribute(
        'role',
        'alert'
      )
      fireEvent.keyDown(window, { key: 'Escape' })
      sv.unmount()

      // 3. Layout Ctrl+K opens CommandPalette, filters, navigates on Enter, and Escape restores focus
      const lv = render(
        <Layout>
          <button type="button" data-testid="palette-origin-btn">
            origin
          </button>
        </Layout>
      )
      const origin = lv.getByTestId('palette-origin-btn')
      origin.focus()
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      const pInput = await screen.findByTestId('command-palette-input')
      fireEvent.change(pInput, { target: { value: '规则' } })
      fireEvent.keyDown(pInput, { key: 'ArrowDown' })
      fireEvent.keyDown(pInput, { key: 'Enter' })
      await waitFor(() => expect(useAppStore.getState().page).toBe('rules'))
      await waitFor(() => expect(screen.queryByTestId('command-palette-dialog')).not.toBeInTheDocument())
      lv.unmount()
    } finally {
      useAppStore.setState({ settings: prevSettings, page: prevPage })
    }
  })

  it('Round 56: RuleMatchSimulatorCard in RulesPage and DnsQueryWorkbenchCard in ToolboxPage validate inputs and show structured results', async () => {
    const prevSettings = useAppStore.getState().settings
    try {
      await useAppStore.getState().bootstrap()
      const { RulesPage } = await import('../pages/Rules')
      const { ToolboxPage } = await import('../pages/Toolbox')

      // 1. RulesPage rule-match simulator
      const rv = render(<RulesPage />)
      expect(await rv.findByTestId('rule-match-simulator-card')).toBeInTheDocument()
      fireEvent.click(rv.getByTestId('rule-sim-submit'))
      expect(await rv.findByTestId('rule-sim-error')).toHaveAttribute('role', 'alert')

      fireEvent.change(rv.getByTestId('rule-sim-host'), { target: { value: 'api.openai.com' } })
      fireEvent.click(rv.getByTestId('rule-sim-submit'))
      const resBox = await rv.findByTestId('rule-sim-result')
      expect(resBox).toHaveTextContent('PROXY')
      expect(resBox).toHaveTextContent('DOMAIN-SUFFIX,openai.com,PROXY')
      rv.unmount()

      // 2. ToolboxPage DNS query workbench
      const tv = render(<ToolboxPage />)
      expect(await tv.findByTestId('dns-query-workbench-card')).toBeInTheDocument()
      fireEvent.change(tv.getByTestId('dns-wb-domain'), { target: { value: 'bad domain!' } })
      fireEvent.click(tv.getByTestId('dns-wb-submit'))
      expect(await tv.findByTestId('dns-wb-error')).toHaveAttribute('role', 'alert')

      fireEvent.change(tv.getByTestId('dns-wb-domain'), { target: { value: 'example.com' } })
      fireEvent.click(tv.getByRole('button', { name: 'AAAA' }))
      fireEvent.click(tv.getByTestId('dns-wb-submit'))
      const dnsRes = await tv.findByTestId('dns-wb-result')
      expect(dnsRes).toHaveTextContent('NOERROR')
      expect(dnsRes).toHaveTextContent('2001:db8::10')
      tv.unmount()
    } finally {
      useAppStore.setState({ settings: prevSettings })
    }
  })

  it('Round 57: CSV formula neutralization, Connections pause/CSV, Logs safe regex & autoscroll lock, and Proxies regex node tags', async () => {
    const {
      NODE_TAG_RULES_KEY,
      formatConnectionsCsv,
      neutralizeCsvCell,
      safeCompileRegex
    } = await import('../utils/powerFeatures')
    const { ConnectionsPage } = await import('../pages/Connections')
    const { LogsPage } = await import('../pages/Logs')
    const { ProxiesPage } = await import('../pages/Proxies')

    // ReDoS guards reject overlapping alternation, wrapped alternation, optional nested quantifiers & multi-digit backrefs
    expect(safeCompileRegex('(a|aa)+').regex).toBeNull()
    expect(safeCompileRegex('((a|aa))+').regex).toBeNull()
    expect(safeCompileRegex('(?:(a|aa))+').regex).toBeNull()
    expect(safeCompileRegex('(a?)+').regex).toBeNull()
    expect(safeCompileRegex('(a)\\10+').regex).toBeNull()
    expect(safeCompileRegex('(info|warn)?').regex).not.toBeNull()
    expect(safeCompileRegex('香港|HK').regex).not.toBeNull()
    expect(safeCompileRegex('info|warn', 128, 'ig').regex?.global).toBe(false)

    // 1. Strict CSV formula-injection neutralization (incl. leading whitespace)
    expect(neutralizeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"')
    expect(neutralizeCsvCell('+1+1')).toBe('"\'+1+1"')
    expect(neutralizeCsvCell('-10')).toBe('"\'-10"')
    expect(neutralizeCsvCell('@SUM(A1)')).toBe('"\'@SUM(A1)"')
    expect(neutralizeCsvCell('\tevil')).toBe('"\'\tevil"')
    expect(neutralizeCsvCell('\revil')).toBe('"\'\revil"')
    expect(neutralizeCsvCell('  =1+1')).toBe('"\'  =1+1"')
    const csv = formatConnectionsCsv([
      {
        host: '=HYPERLINK("https://evil.test")',
        process: 'app.exe',
        ip: '192.0.2.1',
        port: '443',
        network: 'tcp',
        rule: 'MATCH',
        chain: 'PROXY',
        uploadBytes: 12,
        downloadBytes: 34,
        durationSecs: 5
      }
    ])
    expect(csv).toContain('"\'=HYPERLINK(""https://evil.test"")"')

    const prevSettings = useAppStore.getState().settings
    try {
      localStorage.removeItem(NODE_TAG_RULES_KEY)
      await useAppStore.getState().bootstrap()

      // 2. ConnectionsPage pause toggle + CSV export button
      const cv = render(<ConnectionsPage />)
      const pauseBtn = await cv.findByTestId('connections-pause-btn')
      expect(cv.getByTestId('connections-export-csv-btn')).toBeInTheDocument()
      fireEvent.click(pauseBtn)
      expect(await cv.findByTestId('connections-paused-badge')).toBeInTheDocument()
      cv.unmount()

      // 3. LogsPage safe regex toggle + invalid regex + >128 cap + autoscroll lock
      const lv = render(<LogsPage />)
      fireEvent.click(await lv.findByTestId('logs-regex-toggle'))
      const logInput = lv.getByLabelText('过滤日志关键字')
      fireEvent.change(logInput, { target: { value: '[unclosed' } })
      expect(await lv.findByTestId('logs-regex-error')).toHaveAttribute('role', 'alert')
      fireEvent.change(logInput, { target: { value: 'a'.repeat(129) } })
      expect(await lv.findByTestId('logs-regex-error')).toHaveTextContent('128')
      fireEvent.change(logInput, { target: { value: 'info|warn' } })
      expect(lv.queryByTestId('logs-regex-error')).not.toBeInTheDocument()
      const scrollBtn = lv.getByTestId('logs-autoscroll-toggle')
      expect(scrollBtn).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(scrollBtn)
      expect(scrollBtn).toHaveAttribute('aria-pressed', 'true')
      lv.unmount()

      // 4. ProxiesPage custom regex node tags modal
      const pv = render(<ProxiesPage />)
      fireEvent.click(await pv.findByTestId('proxies-tags-btn'))
      expect(await screen.findByTestId('proxies-tags-modal')).toBeInTheDocument()
      fireEvent.change(screen.getByTestId('proxies-tag-label-input'), { target: { value: 'HK' } })
      fireEvent.change(screen.getByTestId('proxies-tag-pattern-input'), { target: { value: '[bad' } })
      fireEvent.click(screen.getByTestId('proxies-tag-add-btn'))
      expect(await screen.findByTestId('proxies-tag-error')).toHaveAttribute('role', 'alert')
      fireEvent.change(screen.getByTestId('proxies-tag-pattern-input'), { target: { value: '香港|HK' } })
      fireEvent.click(screen.getByTestId('proxies-tag-add-btn'))
      expect(await screen.findByTestId('proxies-tag-filter-bar')).toHaveTextContent('HK')
      fireEvent.keyDown(window, { key: 'Escape' })
      pv.unmount()
    } finally {
      localStorage.removeItem(NODE_TAG_RULES_KEY)
      useAppStore.setState({ settings: prevSettings })
    }
  })

  it('R91-R92: Settings portable mode & HKCU URL scheme card renders status and toggles cleanly', async () => {
    const prevSettings = useAppStore.getState().settings
    try {
      await useAppStore.getState().bootstrap()
      const { SettingsPage } = await import('../pages/Settings')
      const sv = render(<SettingsPage />)
      fireEvent.click(await sv.findByRole('tab', { name: '代理与内核' }))
      expect(await sv.findByTestId('settings-portable-scheme-card')).toBeInTheDocument()
      expect(sv.getByTestId('settings-portable-badge')).toHaveTextContent('标准模式')
      const sw = sv.getByRole('switch', { name: '注册 prismline、clash 与 mihomo 协议关联' })
      await waitFor(() => expect(sw).not.toBeDisabled())
      expect(sw).toHaveAttribute('aria-checked', 'false')
      fireEvent.click(sw)
      await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
      fireEvent.click(sw)
      await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'))
      sv.unmount()
    } finally {
      useAppStore.setState({ settings: prevSettings })
    }
  })
})
