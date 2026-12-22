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

function hasNestedQuantifierReDoS(pattern: string): boolean {
  let groupHasQuantifier = false
  let groupHasAlternation = false
  const stack: Array<{ quant: boolean; alt: boolean }> = []
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      // Backreference with quantifier (including multi-digit like \10+) can trigger exponential backtracking
      if (i + 1 < pattern.length && /[1-9]/.test(pattern[i + 1])) {
        let j = i + 1
        while (j < pattern.length && /[0-9]/.test(pattern[j])) j++
        const next = pattern[j]
        if (next === '+' || next === '*' || next === '?' || next === '{') return true
        i = j - 1
        continue
      }
      i++
      continue
    }
    if (ch === '[') {
      inClass = true
      continue
    }
    if (ch === ']' && inClass) {
      inClass = false
      continue
    }
    if (inClass) continue
    if (ch === '(') {
      stack.push({ quant: groupHasQuantifier, alt: groupHasAlternation })
      groupHasQuantifier = false
      groupHasAlternation = false
      continue
    }
    if (ch === '|') {
      groupHasAlternation = true
      continue
    }
    if (ch === ')') {
      const innerHadQuant: boolean = groupHasQuantifier
      const innerHadAlt: boolean = groupHasAlternation
      const prev = stack.pop() ?? { quant: false, alt: false }
      const next = pattern[i + 1]
      const groupRepeatingQuant: boolean = next === '+' || next === '*' || next === '{'
      if ((innerHadQuant || innerHadAlt) && groupRepeatingQuant) return true
      groupHasQuantifier = prev.quant || innerHadQuant || groupRepeatingQuant
      groupHasAlternation = prev.alt || innerHadAlt
      continue
    }
    if (ch === '+' || ch === '*' || ch === '?') {
      groupHasQuantifier = true
    } else if (ch === '{') {
      const close = pattern.indexOf('}', i + 1)
      if (close > i && /^\{\d+,?\d*\}/.test(pattern.slice(i, close + 1))) {
        groupHasQuantifier = true
      }
    }
  }
  return false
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
  if (hasNestedQuantifierReDoS(clean)) {
    return { regex: null, error: '正则表达式包含嵌套量词或高回溯风险，已拒绝编译' }
  }
  const safeFlags = flags.replace(/[gy]/g, '')
  try {
    return { regex: new RegExp(clean, safeFlags), error: null }
  } catch (err) {
    return {
      regex: null,
      error: `正则表达式无效：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export const NODE_TAG_RULES_KEY = 'prismline-node-tag-rules'
const LEGACY_NODE_TAG_RULES_KEY = 'sparklex-node-tag-rules'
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
    const raw =
      localStorage.getItem(NODE_TAG_RULES_KEY) ?? localStorage.getItem(LEGACY_NODE_TAG_RULES_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: NodeTagRule[] = []
    for (const item of parsed) {
      if (out.length >= MAX_NODE_TAG_RULES) break
      if (!item || typeof item !== 'object') continue
      const id =
        typeof item.id === 'string' && item.id.trim()
          ? item.id.trim().slice(0, 64)
          : `tag-${out.length}`
      const label =
        typeof item.label === 'string' ? item.label.trim().slice(0, MAX_NODE_TAG_LABEL) : ''
      const pattern = typeof item.pattern === 'string' ? item.pattern.trim() : ''
      if (
        label &&
        pattern &&
        pattern.length <= MAX_NODE_TAG_PATTERN &&
        safeCompileRegex(pattern, MAX_NODE_TAG_PATTERN).regex
      ) {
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
    const rx = r.regex.global || r.regex.sticky
      ? new RegExp(r.regex.source, r.regex.flags.replace(/[gy]/g, ''))
      : r.regex
    if (rx.test(nodeName) && !labels.includes(r.label)) {
      labels.push(r.label)
    }
  }
  return labels
}

export function matchNodeTags(nodeName: string, rules: NodeTagRule[]): string[] {
  return matchCompiledNodeTags(nodeName, compileNodeTagRules(rules))
}
