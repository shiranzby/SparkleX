export interface ConnectionsCsvRow {
  host: string
  process: string
  ip: string
  port: string
  network: string
  rule: string
  chain: string
  uploadBytes: number
  downloadBytes: number
  durationSecs: number
}

const FORMULA_LEAD_RE = /^(?:[=+\-@\t\r]|\s+[=+\-@])/

export function neutralizeCsvCell(raw: string | number | null | undefined): string {
  const s = raw === null || raw === undefined ? '' : String(raw)
  const safe = FORMULA_LEAD_RE.test(s) ? `'${s}` : s
  return `"${safe.replace(/"/g, '""')}"`
}

export function formatConnectionsCsv(rows: ConnectionsCsvRow[]): string {
  const header = [
    '主机/域名',
    '进程',
    '目标IP',
    '端口',
    '协议',
    '命中规则',
    '代理链',
    '上传字节',
    '下载字节',
    '时长(秒)'
  ]
  const lines = [header.map((h) => neutralizeCsvCell(h)).join(',')]
  for (const r of rows) {
    lines.push(
      [
        r.host,
        r.process,
        r.ip,
        r.port,
        r.network,
        r.rule,
        r.chain,
        r.uploadBytes,
        r.downloadBytes,
        r.durationSecs
      ]
        .map((c) => neutralizeCsvCell(c))
        .join(',')
    )
  }
  return lines.join('\r\n')
}

export function safeCompileRegex(
  pattern: string,
  maxLen = 128,
  flags = 'i'
): { regex: RegExp | null; error: string | null } {
  const clean = pattern.trim()
  if (!clean) return { regex: null, error: null }
  if (clean.length > maxLen) {
    return { regex: null, error: `正则表达式长度不能超过 ${maxLen} 字符` }
  }
  try {
    return { regex: new RegExp(clean, flags), error: null }
  } catch (err) {
    return {
      regex: null,
      error: `正则表达式无效：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export const NODE_TAG_RULES_KEY = 'sparklex-node-tag-rules'
export const MAX_NODE_TAG_RULES = 16
export const MAX_NODE_TAG_LABEL = 24
export const MAX_NODE_TAG_PATTERN = 64

export interface NodeTagRule {
  id: string
  label: string
  pattern: string
}

export function loadNodeTagRules(): NodeTagRule[] {
  try {
    if (typeof localStorage === 'undefined') return []
    const raw = localStorage.getItem(NODE_TAG_RULES_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: NodeTagRule[] = []
    for (const item of parsed) {
      if (out.length >= MAX_NODE_TAG_RULES) break
      if (!item || typeof item !== 'object') continue
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `tag-${out.length}`
      const label =
        typeof item.label === 'string' ? item.label.trim().slice(0, MAX_NODE_TAG_LABEL) : ''
      const pattern =
        typeof item.pattern === 'string' ? item.pattern.trim().slice(0, MAX_NODE_TAG_PATTERN) : ''
      if (label && pattern && safeCompileRegex(pattern, MAX_NODE_TAG_PATTERN).regex) {
        out.push({ id, label, pattern })
      }
    }
    return out
  } catch {
    return []
  }
}

export function saveNodeTagRules(rules: NodeTagRule[]): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(NODE_TAG_RULES_KEY, JSON.stringify(rules.slice(0, MAX_NODE_TAG_RULES)))
  } catch {
    // ignore storage quota errors
  }
}

export interface CompiledNodeTagRule {
  id: string
  label: string
  regex: RegExp
}

export function compileNodeTagRules(rules: NodeTagRule[]): CompiledNodeTagRule[] {
  const out: CompiledNodeTagRule[] = []
  for (const r of rules) {
    const compiled = safeCompileRegex(r.pattern, MAX_NODE_TAG_PATTERN)
    if (compiled.regex) {
      out.push({ id: r.id, label: r.label, regex: compiled.regex })
    }
  }
  return out
}

export function matchCompiledNodeTags(
  nodeName: string,
  compiled: ReadonlyArray<{ label: string; regex: RegExp }>
): string[] {
  if (!nodeName || compiled.length === 0) return []
  const labels: string[] = []
  for (const r of compiled) {
    if (r.regex.test(nodeName) && !labels.includes(r.label)) {
      labels.push(r.label)
    }
  }
  return labels
}

export function matchNodeTags(nodeName: string, rules: NodeTagRule[]): string[] {
  return matchCompiledNodeTags(nodeName, compileNodeTagRules(rules))
}
