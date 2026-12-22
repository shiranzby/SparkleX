import { Globe, Search } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../services/api'
import type { DnsQueryResponse, DnsQueryType } from '../types/sparklex'
import { SegmentedTabs } from './SegmentedTabs'

const QTYPE_OPTIONS: ReadonlyArray<{ value: DnsQueryType; label: string }> = [
  { value: 'A', label: 'A' },
  { value: 'AAAA', label: 'AAAA' },
  { value: 'CNAME', label: 'CNAME' },
  { value: 'TXT', label: 'TXT' },
  { value: 'MX', label: 'MX' },
  { value: 'HTTPS', label: 'HTTPS' }
]

const DOMAIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/

export function DnsQueryWorkbenchCard() {
  const [domain, setDomain] = useState('')
  const [qtype, setQtype] = useState<DnsQueryType>('A')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [res, setRes] = useState<DnsQueryResponse | null>(null)

  const handleQuery = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    const clean = domain.trim()
    if (!clean || clean.length > 253 || !DOMAIN_RE.test(clean)) {
      setError('请输入合法的 ASCII 域名（1–253 字符，不含协议或路径）')
      return
    }
    setError(null)
    setBusy(true)
    try {
      const data = await api.queryMihomoDns(clean, qtype)
      setRes(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setRes(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      data-testid="dns-query-workbench-card"
      className="sx-card p-4 sm:p-5 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe className="w-4 h-4 text-[var(--brand)]" />
          <h2 className="text-sm font-semibold text-[var(--ink)]">Mihomo DNS 查询工作台</h2>
        </div>
        <span className="text-[11px] text-[var(--muted)]">
          直连托管内核 <code className="font-mono text-[11px]">/dns/query</code>（仅允许 A / AAAA / CNAME / TXT / MX / HTTPS）
        </span>
      </div>

      <form onSubmit={(e) => void handleQuery(e)} className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          data-testid="dns-wb-domain"
          aria-label="DNS 查询域名"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="如 example.com"
          className="sx-input text-xs flex-1 min-w-[200px]"
        />
        <SegmentedTabs<DnsQueryType>
          role="group"
          size="xs"
          ariaLabel="DNS 记录类型"
          value={qtype}
          onChange={setQtype}
          options={QTYPE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        />
        <button
          type="submit"
          data-testid="dns-wb-submit"
          disabled={busy}
          className="sx-btn sx-btn-primary text-xs shrink-0"
        >
          <Search className="w-3.5 h-3.5" />
          <span>{busy ? '查询中...' : '查询'}</span>
        </button>
      </form>

      {error && (
        <div
          role="alert"
          data-testid="dns-wb-error"
          className="text-xs text-[var(--red-ink)] bg-[var(--red-bg)] px-3 py-2 rounded-lg"
        >
          {error}
        </div>
      )}

      {res && (
        <div role="status" data-testid="dns-wb-result" className="sx-card-subtle p-3 space-y-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`text-[11px] font-semibold px-2 py-0.5 rounded font-mono ${
                res.status === 0
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
              }`}
            >
              {res.status === 0 ? 'NOERROR' : `RCODE ${res.status}`}
            </span>
            <span className="font-mono text-[11px] text-[var(--ink-2)]">
              {res.question} · {res.qtype}
            </span>
            <span className="text-[11px] text-[var(--ink-2)] num">{res.elapsedMs} ms</span>
          </div>
          {res.answers.length === 0 ? (
            <div className="text-[11px] text-[var(--ink-2)]">（无应答记录）</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px] font-mono">
                <thead>
                  <tr className="text-[var(--ink-2)] border-b border-[var(--line)]">
                    <th className="py-1 pr-3 font-medium">名称</th>
                    <th className="py-1 pr-3 font-medium">类型</th>
                    <th className="py-1 pr-3 font-medium">TTL</th>
                    <th className="py-1 font-medium">值</th>
                  </tr>
                </thead>
                <tbody>
                  {res.answers.map((ans, idx) => (
                    <tr key={`${ans.name}-${idx}`} className="border-b border-[var(--line)] last:border-0">
                      <td className="py-1 pr-3 text-[var(--ink)]">{ans.name}</td>
                      <td className="py-1 pr-3 text-[var(--brand-text)]">{ans.rtype}</td>
                      <td className="py-1 pr-3 text-[var(--ink-2)] num">{ans.ttl}</td>
                      <td className="py-1 text-[var(--ink)] break-all">{ans.data}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
