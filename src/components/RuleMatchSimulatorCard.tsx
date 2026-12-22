import { Play, Route } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../services/api'
import type { RuleMatchResult } from '../types/sparklex'

export function RuleMatchSimulatorCard() {
  const [host, setHost] = useState('')
  const [ip, setIp] = useState('')
  const [process, setProcess] = useState('')
  const [dstPort, setDstPort] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<RuleMatchResult | null>(null)

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    const cleanHost = host.trim()
    const cleanIp = ip.trim()
    const cleanProc = process.trim()
    const portNum = dstPort.trim() ? Number(dstPort.trim()) : null
    if (!cleanHost && !cleanIp && !cleanProc && portNum === null) {
      setError('请至少填写域名、IP、进程名或目标端口之一')
      return
    }
    if (portNum !== null && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
      setError('目标端口必须为 1–65535 的整数')
      return
    }
    setError(null)
    setBusy(true)
    try {
      const res = await api.simulateRuleMatch({
        host: cleanHost || null,
        ip: cleanIp || null,
        process: cleanProc || null,
        dstPort: portNum
      })
      setResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setResult(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      data-testid="rule-match-simulator-card"
      className="sx-card p-4 sm:p-5 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Route className="w-4 h-4 text-[var(--brand)]" />
          <h2 className="text-sm font-semibold text-[var(--ink)]">规则命中模拟器</h2>
        </div>
        <span className="text-[11px] text-[var(--muted)]">
          按最终生效运行时规则顺序匹配（支持域名/通配符/CIDR/进程/端口/MATCH）
        </span>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
        <input
          type="text"
          data-testid="rule-sim-host"
          aria-label="模拟域名"
          value={host}
          onChange={(e) => setHost(e.target.value)}
          placeholder="域名，如 api.openai.com"
          className="sx-input text-xs"
        />
        <input
          type="text"
          data-testid="rule-sim-ip"
          aria-label="模拟 IP"
          value={ip}
          onChange={(e) => setIp(e.target.value)}
          placeholder="目标 IP，如 192.168.1.10"
          className="sx-input text-xs"
        />
        <input
          type="text"
          data-testid="rule-sim-process"
          aria-label="模拟进程名"
          value={process}
          onChange={(e) => setProcess(e.target.value)}
          placeholder="进程，如 Code.exe"
          className="sx-input text-xs"
        />
        <input
          type="text"
          data-testid="rule-sim-port"
          aria-label="模拟目标端口"
          value={dstPort}
          onChange={(e) => setDstPort(e.target.value)}
          placeholder="端口，如 443"
          className="sx-input text-xs num"
        />
        <button
          type="submit"
          data-testid="rule-sim-submit"
          disabled={busy}
          className="sx-btn sx-btn-primary text-xs justify-center"
        >
          <Play className="w-3.5 h-3.5" />
          <span>{busy ? '匹配中...' : '模拟匹配'}</span>
        </button>
      </form>

      {error && (
        <div
          role="alert"
          data-testid="rule-sim-error"
          className="text-xs text-[var(--red-ink)] bg-[var(--red-bg)] px-3 py-2 rounded-lg"
        >
          {error}
        </div>
      )}

      {result && (
        <div
          role="status"
          data-testid="rule-sim-result"
          className="sx-card-subtle p-3 space-y-1.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`text-[11px] font-semibold px-2 py-0.5 rounded ${
                result.matched
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
              }`}
            >
              {result.matched ? `命中出口：${result.target ?? '-'}` : '未命中静态规则'}
            </span>
            {result.ruleIndex !== null && (
              <span className="text-[11px] font-mono text-[var(--ink-2)] num">
                第 {result.ruleIndex + 1} 条 ({result.ruleType})
              </span>
            )}
            {result.skippedDynamicRules > 0 && (
              <span className="text-[11px] px-2 py-0.5 rounded bg-[var(--amber-bg)] text-[var(--amber-ink)]">
                跳过动态/复合规则 {result.skippedDynamicRules} 条（RULE-SET/GEOIP/GEOSITE/REGEX/逻辑或扩展规则）
              </span>
            )}
          </div>
          {result.ruleLine && (
            <div className="font-mono text-[11px] text-[var(--ink)] break-all">{result.ruleLine}</div>
          )}
          <div className="text-[11px] text-[var(--ink-2)]">{result.reason}</div>
        </div>
      )}
    </section>
  )
}
