import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpToLine,
  Check,
  Copy,
  Download,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import { CSelect } from '../components/CSelect'
import { SegmentedTabs } from '../components/SegmentedTabs'
import { safeCompileRegex } from '../utils/powerFeatures'
import { useDocumentVisible } from '../hooks/useDocumentVisible'
import { api } from '../services/api'
import { getCachedLogsSnapshot, setCachedLogsSnapshot } from '../services/runtimeWarmCache'
import { useAppStore } from '../store/useAppStore'
import { copyTextWithFallback } from '../utils/clipboard'

export type LogLevelFilter = 'all' | 'error' | 'warn' | 'info' | 'debug'
type ParsedLevel = 'error' | 'warn' | 'info' | 'debug'
type LogSourceTab = 'core' | 'app'

interface ParsedLogEntry {
  key: string
  raw: string
  timeDisplay: string
  level: ParsedLevel
  message: string
  source: LogSourceTab
  fresh: boolean
}

// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g

export function stripAnsiSequences(line: string): string {
  return line.replace(ANSI_CSI_RE, '')
}

/**
 * Scrubs subscription tokens, URL basic auth, Bearer credentials, KV secrets, and Windows/Unix usernames
 * before copying or exporting diagnostic logs.
 */
export function sanitizeLogForIssue(text: string): string {
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^:@/\s]+:[^@/\s]+@/g, '$1***@')
    .replace(
      /([?&](?:token|key|api_?key|secret|password|passwd|pwd|auth|pass|access_token|sub|uuid|sig|signature)=)[^&\s#]+/gi,
      '$1***'
    )
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 ***')
    .replace(
      /\b(controller_secret|access_token|api_?key|password|passwd|secret|token|auth_key)\b\s*([:=])\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1$2***'
    )
    .replace(/([A-Za-z]:\\+Users\\+)[^\\\r\n\s"]+/gi, '$1<user>')
    .replace(/(\/(?:Users|home)\/)[^/\r\n\s"]+/g, '$1<user>')
}

function normalizeLevel(raw: string): ParsedLevel {
  const lower = raw.trim().toLowerCase()
  if (lower === 'error' || lower === 'err' || lower === 'fatal' || lower === 'panic') {
    return 'error'
  }
  if (lower === 'warn' || lower === 'warning') {
    return 'warn'
  }
  if (lower === 'debug' || lower === 'trace') {
    return 'debug'
  }
  return 'info'
}

function formatTimeHms(isoOrRaw: string): string {
  const parsed = Date.parse(isoOrRaw)
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed)
    return d.toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  }
  return '--:--:--'
}

function parseLogLine(
  rawLine: string,
  index: number,
  source: LogSourceTab,
  seenKeys: Set<string>,
  seedBaseline: boolean
): ParsedLogEntry {
  const clean = stripAnsiSequences(rawLine).trimEnd()
  let working = clean
  let stderrPrefix = false
  if (working.startsWith('[stderr]')) {
    stderrPrefix = true
    working = working.slice('[stderr]'.length).trimStart()
  }

  let timeDisplay = '--:--:--'
  let level: ParsedLevel = stderrPrefix ? 'error' : 'info'
  let message = working

  if (source === 'core') {
    const m1 = working.match(/^time=(?:"([^"]+)"|(\S+))\s+level=(\w+)\s+msg=(.*)$/i)
    if (m1) {
      timeDisplay = formatTimeHms(m1[1] || m1[2] || '')
      level = normalizeLevel(m1[3] || (stderrPrefix ? 'error' : 'info'))
      let msgBody = (m1[4] || '').trim()
      if (msgBody.startsWith('"') && msgBody.endsWith('"')) {
        try {
          msgBody = JSON.parse(msgBody) as string
        } catch {
          msgBody = msgBody.slice(1, -1)
        }
      }
      message = msgBody
    } else {
      const m2 = working.match(/^level=(\w+)\s+msg=(.*)$/i)
      if (m2) {
        level = normalizeLevel(m2[1] || 'info')
        message = (m2[2] || '').trim().replace(/^"(.*)"$/, '$1')
      } else {
        const mBracket = working.match(/^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\]\s*(.*)$/)
        if (mBracket) {
          timeDisplay = formatTimeHms(mBracket[1])
          message = mBracket[2]
        }
        if (/fatal|error|panic|failed/i.test(working)) level = 'error'
        else if (/warn/i.test(working)) level = 'warn'
        else if (/debug/i.test(working)) level = 'debug'
      }
    }
  } else {
    const mIso = working.match(
      /^\[?(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))\]?\s*(ERROR|WARN|INFO|DEBUG|TRACE)?\s*(.*)$/i
    )
    if (mIso) {
      timeDisplay = formatTimeHms(mIso[1])
      level = normalizeLevel(mIso[2] || (/fatal|error/i.test(mIso[3]) ? 'error' : 'info'))
      message = (mIso[3] || '').trim() || working
    } else if (/fatal|error|failed/i.test(working)) {
      level = 'error'
    } else if (/warn/i.test(working)) {
      level = 'warn'
    }
  }

  const key = `${source}:${index}:${clean}`
  const isFresh = !seedBaseline && !seenKeys.has(clean)
  return { key, raw: clean, timeDisplay, level, message, source, fresh: isFresh }
}

export function LogsPage() {
  const { settings, coreStatus, patchAdvanced, notify } = useAppStore()
  const [tab, setTab] = useState<LogSourceTab>('core')
  const [coreLines, setCoreLines] = useState<string[]>(
    () => getCachedLogsSnapshot()?.coreLines ?? []
  )
  const [appLines, setAppLines] = useState<string[]>(
    () => getCachedLogsSnapshot()?.appLines ?? []
  )
  const [paused, setPaused] = useState(false)
  const [query, setQuery] = useState('')
  const [regexMode, setRegexMode] = useState(false)
  const [autoScrollLock, setAutoScrollLock] = useState(false)
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>('all')
  const [atTop, setAtTop] = useState(true)
  const [copied, setCopied] = useState(false)
  const [exportedPath, setExportedPath] = useState<string | null>(null)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const seenKeysRef = useRef<{ core: Set<string>; app: Set<string> }>({
    core: new Set(),
    app: new Set()
  })
  const seededTabsRef = useRef<{ core: boolean; app: boolean }>({ core: false, app: false })
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const pendingTabRef = useRef<LogSourceTab | null>(null)
  const prevScrollHeightRef = useRef(0)
  const prevNewestKeyRef = useRef('')
  const prevViewSigRef = useRef('')
  const copiedTimerRef = useRef<number | null>(null)
  const docVisible = useDocumentVisible()
  const prevActiveRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    }
  }, [])

  const loadLogs = useCallback(async (overrideTab?: LogSourceTab) => {
    const reqTab = overrideTab ?? tab
    if (inFlightRef.current) {
      if (overrideTab) pendingTabRef.current = overrideTab
      return
    }
    inFlightRef.current = true
    try {
      const [core, app] = await Promise.all([
        api.getCoreLogs(),
        reqTab === 'app' ? api.getAppLogs() : Promise.resolve<string[] | null>(null)
      ])
      if (!mountedRef.current) return
      setCachedLogsSnapshot(app !== null ? { coreLines: core, appLines: app } : { coreLines: core })
      setCoreLines(core)
      if (app !== null) setAppLines(app)
    } catch {
      // ignore transient poll failures while core stops
    } finally {
      inFlightRef.current = false
      const pending = pendingTabRef.current
      if (pending && mountedRef.current) {
        pendingTabRef.current = null
        void loadLogs(pending)
      }
    }
  }, [tab])

  useEffect(() => {
    void loadLogs(tab)
  }, [loadLogs, tab])

  useEffect(() => {
    const active = !paused && docVisible
    const justResumed = !prevActiveRef.current && active
    prevActiveRef.current = active
    if (!active) return
    if (justResumed) void loadLogs()
    const timer = setInterval(() => {
      void loadLogs()
    }, 1500)
    return () => clearInterval(timer)
  }, [loadLogs, paused, docVisible])

  useEffect(() => {
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0
    }
    setAtTop(true)
  }, [tab])

  const parsedEntries = useMemo<ParsedLogEntry[]>(() => {
    const rawList = tab === 'core' ? coreLines : appLines
    const seedBaseline = !seededTabsRef.current[tab]
    const tabSeen = seenKeysRef.current[tab]
    return rawList.map((line, i) =>
      parseLogLine(line, i, tab, tabSeen, seedBaseline)
    )
  }, [tab, coreLines, appLines])

  useEffect(() => {
    if (parsedEntries.length > 0) {
      seededTabsRef.current[tab] = true
      const tabSeen = seenKeysRef.current[tab]
      if (tabSeen.size > 4000) {
        seenKeysRef.current[tab] = new Set(parsedEntries.slice(-1500).map((e) => e.raw))
      } else {
        for (const e of parsedEntries) {
          tabSeen.add(e.raw)
        }
      }
    }
  }, [parsedEntries, tab])

  const levelCounts = useMemo(() => {
    const counts: Record<LogLevelFilter, number> = {
      all: parsedEntries.length,
      error: 0,
      warn: 0,
      info: 0,
      debug: 0
    }
    for (const e of parsedEntries) {
      counts[e.level] += 1
    }
    return counts
  }, [parsedEntries])

  const compiledRegex = useMemo(
    () => (regexMode ? safeCompileRegex(query, 128, 'i') : { regex: null, error: null }),
    [regexMode, query]
  )

  const filteredNewestFirst = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matched = parsedEntries.filter((e) => {
      if (levelFilter !== 'all' && e.level !== levelFilter) return false
      if (!q) return true
      if (regexMode) {
        if (compiledRegex.error || !compiledRegex.regex) return false
        return compiledRegex.regex.test(e.raw) || compiledRegex.regex.test(e.message)
      }
      return e.raw.toLowerCase().includes(q) || e.message.toLowerCase().includes(q)
    })
    return matched.slice().reverse()
  }, [parsedEntries, query, levelFilter, regexMode, compiledRegex])

  const newestEntryKey = filteredNewestFirst[0]?.raw ?? ''
  const viewSig = `${tab}|${query}|${levelFilter}|${regexMode}`
  useLayoutEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    const nextScrollHeight = vp.scrollHeight
    const prevScrollHeight = prevScrollHeightRef.current
    const prevNewestKey = prevNewestKeyRef.current
    const sigChanged = prevViewSigRef.current !== viewSig
    if (sigChanged) {
      prevViewSigRef.current = viewSig
      prevScrollHeightRef.current = nextScrollHeight
      prevNewestKeyRef.current = newestEntryKey
      return
    }
    if (
      prevNewestKey &&
      newestEntryKey &&
      newestEntryKey !== prevNewestKey &&
      nextScrollHeight > prevScrollHeight &&
      (autoScrollLock || !atTop)
    ) {
      vp.scrollTop += nextScrollHeight - prevScrollHeight
    } else if (!autoScrollLock && atTop && newestEntryKey !== prevNewestKey) {
      vp.scrollTop = 0
    }
    prevScrollHeightRef.current = nextScrollHeight
    prevNewestKeyRef.current = newestEntryKey
  }, [viewSig, newestEntryKey, filteredNewestFirst.length, autoScrollLock, atTop])

  const buildDiagnosticHeader = useCallback(() => {
    const lines = [
      `=== Prismline Diagnostic Bundle ===`,
      `GeneratedAt: ${new Date().toISOString()}`,
      `CoreRunning: ${coreStatus?.running ? 'true' : 'false'}`,
      `CoreVersion: ${coreStatus?.version ?? 'unknown'}`,
      `CorePID: ${coreStatus?.pid ?? 'none'}`,
      `Mode: ${settings?.proxyMode ?? 'rule'} | LogLevel: ${settings?.advanced?.logLevel ?? 'info'} | MixedPort: ${settings?.mixedPort ?? 17890} | ControllerPort: ${settings?.controllerPort ?? 17897}`,
      `TunEnabled: ${settings?.tunEnabled ? 'true' : 'false'} | SysProxy: ${settings?.systemProxyEnabled ? 'true' : 'false'}`,
      `LastError: ${coreStatus?.lastError ? sanitizeLogForIssue(coreStatus.lastError) : 'none'}`,
      ``
    ]
    return lines.join('\n')
  }, [coreStatus, settings])

  const copySanitizedLogs = async () => {
    const body = filteredNewestFirst
      .map((e) => `[${e.source}] ${sanitizeLogForIssue(e.raw)}`)
      .join('\n')
    const payload = `${buildDiagnosticHeader()}${body}`
    const ok = await copyTextWithFallback(payload)
    if (ok) {
      setCopied(true)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000)
      notify('ok', `已复制 ${filteredNewestFirst.length} 条脱敏日志到剪贴板`)
    } else {
      notify('err', '复制失败，请使用「导出诊断包」')
    }
  }

  const exportDiagnosticBundle = async () => {
    try {
      const [freshCore, freshApp] = await Promise.all([api.getCoreLogs(), api.getAppLogs()])
      const sections = [
        buildDiagnosticHeader(),
        `--- Mihomo Core Logs (${freshCore.length} lines) ---`,
        ...freshCore.map((l) => sanitizeLogForIssue(stripAnsiSequences(l))),
        ``,
        `--- Desktop Startup / App Logs (${freshApp.length} lines) ---`,
        ...freshApp.map((l) => sanitizeLogForIssue(stripAnsiSequences(l)))
      ]
      const savedPath = await api.exportDiagnosticBundle(sections.join('\n'))
      setExportedPath(savedPath)
      notify('ok', `诊断包已保存：${savedPath}`)
    } catch (e) {
      notify('err', String(e))
    }
  }

  const handleClearLogs = async () => {
    try {
      if (tab === 'core') {
        await api.clearCoreLogs()
        setCoreLines([])
        setCachedLogsSnapshot({ coreLines: [] })
      } else {
        await api.clearAppLogs()
        setAppLines([])
        setCachedLogsSnapshot({ appLines: [] })
      }
      seenKeysRef.current[tab].clear()
      prevScrollHeightRef.current = 0
      prevNewestKeyRef.current = ''
      notify('ok', '当前日志视图已清空')
    } catch (e) {
      notify('err', String(e))
    }
  }

  const jumpToLatest = () => {
    if (viewportRef.current) {
      viewportRef.current.scrollTo({ top: 0, behavior: 'smooth' })
    }
    setAtTop(true)
  }

  return (
    <div className="flex flex-col gap-4 h-[calc(100vh-var(--topbar-h)-2.5rem)] min-h-[480px]">
      <div className="sx-card p-3.5 space-y-3 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Sub-tab Switcher */}
            <SegmentedTabs<LogSourceTab>
              variant="brand"
              size="sm"
              value={tab}
              onChange={(next) => {
                setTab(next)
                setLevelFilter('all')
              }}
              ariaLabel="日志来源"
              testId="logs-source-tabs"
              options={[
                { value: 'core', label: 'Mihomo 内核日志' },
                { value: 'app', label: '桌面启动日志' }
              ]}
            />

            {/* Level Filter Segmented Switch */}
            <SegmentedTabs<LogLevelFilter>
              size="xs"
              role="group"
              value={levelFilter}
              onChange={setLevelFilter}
              ariaLabel="日志级别过滤"
              testId="logs-level-tabs"
              options={[
                { value: 'all', label: `全部 (${levelCounts.all})` },
                { value: 'error', label: `ERROR (${levelCounts.error})` },
                { value: 'warn', label: `WARN (${levelCounts.warn})` },
                { value: 'info', label: `INFO (${levelCounts.info})` },
                { value: 'debug', label: `DEBUG (${levelCounts.debug})` }
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!atTop && (
              <button
                type="button"
                onClick={jumpToLatest}
                className="sx-btn-sm text-xs border-[var(--brand)]/40 bg-[var(--brand-soft)] text-[var(--brand-text)]"
              >
                <ArrowUpToLine className="w-3.5 h-3.5" /> 回到顶部
              </button>
            )}

            <button
              type="button"
              data-testid="logs-autoscroll-toggle"
              aria-pressed={autoScrollLock}
              onClick={() => setAutoScrollLock((v) => !v)}
              className={`sx-btn-sm text-xs ${
                autoScrollLock
                  ? 'border-[var(--brand-line)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : ''
              }`}
            >
              锁定滚动
            </button>

            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="sx-btn-sm text-xs"
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  paused ? 'bg-[var(--amber-ink)]' : 'bg-[var(--green-ink)] animate-pulse'
                }`}
              />
              {paused ? '自动刷新已暂停' : '自动刷新中'}
            </button>

            <button
              type="button"
              onClick={() => void loadLogs()}
              className="sx-btn-sm text-xs"
            >
              <RefreshCw className="w-3.5 h-3.5" /> 刷新
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t border-[var(--line)]">
          <div className="flex items-center gap-2 flex-1 min-w-[220px]">
            <input
              type="text"
              data-page-search="true"
              aria-label="过滤日志关键字"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={regexMode ? '输入正则表达式（<= 128 字符）...' : '过滤日志关键字...'}
              className="sx-input max-w-md text-sm"
            />
            <button
              type="button"
              data-testid="logs-regex-toggle"
              aria-label="切换正则表达式过滤"
              aria-pressed={regexMode}
              onClick={() => setRegexMode((v) => !v)}
              className={`sx-btn text-xs font-mono shrink-0 ${
                regexMode
                  ? 'border-[var(--brand-line)] bg-[var(--brand-soft)] text-[var(--brand-text)]'
                  : ''
              }`}
              title="切换安全正则表达式过滤（最长 128 字符）"
            >
              .*
            </button>
            {query && (
              <button
                type="button"
                aria-label="清空过滤关键字"
                onClick={() => setQuery('')}
                className="sx-btn px-2 text-[var(--muted)] hover:text-[var(--ink)]"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[144px] shrink-0">
              <CSelect
                value={settings?.advanced?.logLevel ?? 'info'}
                disabled={!settings}
                ariaLabel="内核日志级别"
                options={[
                  { value: 'silent', label: 'log: silent' },
                  { value: 'error', label: 'log: error' },
                  { value: 'warning', label: 'log: warning' },
                  { value: 'info', label: 'log: info' },
                  { value: 'debug', label: 'log: debug' }
                ]}
                onChange={(next) => {
                  if (!useAppStore.getState().settings) return
                  void patchAdvanced({ logLevel: next as 'silent' | 'error' | 'warning' | 'info' | 'debug' })
                    .then(() => notify('ok', `日志级别已切换为 ${next}`))
                    .catch(() => undefined)
                }}
              />
            </div>
            <button
              type="button"
              onClick={() => void copySanitizedLogs()}
              className="sx-btn text-xs hover:border-[var(--brand)]"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-[var(--green-ink)]" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? '已复制脱敏日志' : '复制脱敏日志'}
            </button>
            <button
              type="button"
              onClick={() => void exportDiagnosticBundle()}
              className="sx-btn sx-btn-primary text-xs"
            >
              <Download className="w-3.5 h-3.5" /> 导出诊断包
            </button>
            <button
              type="button"
              onClick={() => void handleClearLogs()}
              className="sx-btn text-xs text-[var(--red-ink)] hover:bg-[var(--red-bg)]"
            >
              <Trash2 className="w-3.5 h-3.5" /> 清空
            </button>
          </div>
        </div>

        {tab === 'core' && settings?.advanced?.logLevel === 'silent' && (
          <div className="px-3 py-2 rounded-[9px] bg-[var(--amber-bg)] text-[var(--amber-ink)] text-xs">
            当前内核日志等级为 silent，Mihomo 不会输出常规路由记录；可直接在上方「内核日志级别」切换为 info 或 debug。
          </div>
        )}

        {regexMode && compiledRegex.error && (
          <div
            role="alert"
            data-testid="logs-regex-error"
            className="px-3 py-2 rounded-[9px] bg-[var(--red-bg)] text-[var(--red-ink)] text-xs"
          >
            {compiledRegex.error}
          </div>
        )}

        {exportedPath && (
          <div className="px-3 py-2 rounded-[9px] bg-[var(--brand-soft)] text-[var(--brand-text)] text-xs flex items-center gap-2 font-mono break-all">
            <ShieldCheck className="w-4 h-4 shrink-0" /> 已安全脱敏并导出诊断日志：{exportedPath}
          </div>
        )}
      </div>

      {/* Reverse-chronological Log Console (Newest First + Sparkle .sx-log-fresh-in) */}
      <div className="sx-card overflow-hidden flex-1 min-h-0 flex flex-col">
        <div
          ref={viewportRef}
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop
            setAtTop(top < 48)
          }}
          className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--line)]/60 font-mono text-[13.5px] leading-relaxed"
        >
          {filteredNewestFirst.length === 0 ? (
            <div className="p-10 text-center text-sm text-[var(--muted)] font-sans">
              暂无匹配日志输出（启动内核或调整等级/关键字过滤后将自动记录）
            </div>
          ) : (
            filteredNewestFirst.map((entry) => {
              const badgeCls =
                entry.level === 'error'
                  ? 'bg-[var(--red-bg)] text-[var(--red-ink)]'
                  : entry.level === 'warn'
                    ? 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
                    : entry.level === 'debug'
                      ? 'bg-[var(--surface-2)] text-[var(--muted)]'
                      : 'bg-[var(--brand-soft)] text-[var(--brand-text)]'
              const textCls =
                entry.level === 'error'
                  ? 'text-[var(--red-ink)]'
                  : entry.level === 'warn'
                    ? 'text-[var(--amber-ink)]'
                    : 'text-[var(--ink)]'

              return (
                <div
                  key={entry.key}
                  className={`px-3.5 py-2 flex items-start gap-2.5 hover:bg-[var(--surface-2)]/60 ${
                    entry.fresh ? 'sx-log-fresh-in' : ''
                  }`}
                >
                  <span className="text-[12px] text-[var(--muted)] shrink-0 num pt-0.5">
                    {entry.timeDisplay}
                  </span>
                  <span className="text-[12px] w-[42px] text-center px-1 py-0.5 rounded bg-[var(--surface-2)] text-[var(--muted)] shrink-0 uppercase">
                    {entry.source === 'core' ? 'CORE' : 'APP'}
                  </span>
                  <span className={`text-[12px] w-[52px] text-center px-1 py-0.5 rounded font-semibold uppercase shrink-0 ${badgeCls}`}>
                    {entry.level}
                  </span>
                  <span className={`break-all leading-relaxed flex-1 ${textCls}`}>
                    {entry.message || entry.raw}
                  </span>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
