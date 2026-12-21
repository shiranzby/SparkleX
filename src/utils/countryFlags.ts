export const KNOWN_FLAG_ISO_CODES = new Set([
  'HK', 'TW', 'MO', 'CN', 'SG', 'JP', 'KR', 'US', 'CA', 'GB',
  'DE', 'FR', 'NL', 'RU', 'IN', 'AU', 'NZ', 'BR', 'AR', 'CL',
  'MX', 'TR', 'MY', 'TH', 'VN', 'PH', 'ID', 'IT', 'ES', 'PT',
  'CH', 'SE', 'NO', 'FI', 'DK', 'PL', 'UA', 'IE', 'AT', 'BE',
  'LU', 'IS', 'IL', 'AE', 'ZA', 'RO', 'HU', 'CZ', 'GR'
])

const SKIP_EXACT = new Set([
  'AUTO', 'DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL', 'PROXY'
])

const LEADING_CODE_RE = /^[\s[(（]*([A-Z]{2})(?:[\s|_\-·•:：/\]）)])/
const UPPERCASE_ISO_TOKEN_RE = /(?:^|[\s|_\-·•:：/\[(（])([A-Z]{2})(?=$|[\s|_\-·•:：/\])）0-9])/g
const AMBIGUOUS_EN_PREFIX = new Set(['IN', 'NO', 'IT', 'IS', 'AT', 'BE', 'AR', 'CL', 'CH', 'ID', 'MY'])

const KEYWORD_COUNTRY_RULES: ReadonlyArray<[RegExp, string]> = [
  [/香港|hong\s*kong/i, 'HK'],
  [/台湾|台北|高雄|台中|taiwan|taipei/i, 'TW'],
  [/澳门|澳門|macau|macao/i, 'MO'],
  [/新加坡|狮城|singapore/i, 'SG'],
  [/日本|东京|東京|大阪|名古屋|福冈|japan|tokyo|osaka/i, 'JP'],
  [/韩国|韓國|首尔|釜山|korea|seoul/i, 'KR'],
  [/美国|美國|圣何塞|洛杉矶|西雅图|硅谷|俄勒冈|爱荷华|南卡|纽约|达拉斯|芝加哥|凤凰城|迈阿密|亚特兰大|美西|美东|united\s*states|san\s*jose|los\s*angeles|seattle|oregon|iowa|new\s*york|dallas|chicago|miami|\busa\b/i, 'US'],
  [/英国|英國|伦敦|united\s*kingdom|britain|london/i, 'GB'],
  [/德国|德國|法兰克福|慕尼黑|柏林|germany|frankfurt/i, 'DE'],
  [/法国|法國|巴黎|\bfrance\b|\bparis\b/i, 'FR'],
  [/荷兰|荷蘭|阿姆斯特丹|netherlands|amsterdam/i, 'NL'],
  [/俄罗斯|俄羅斯|莫斯科|圣彼得堡|russia|moscow/i, 'RU'],
  [/印度尼西亚|印尼|雅加达|indonesia|jakarta/i, 'ID'],
  [/印度|孟买|新德里|\bindia\b|\bmumbai\b/i, 'IN'],
  [/澳大利亚|澳洲|悉尼|墨尔本|australia|sydney|melbourne/i, 'AU'],
  [/新西兰|紐西蘭|奥克兰|new\s*zealand|auckland/i, 'NZ'],
  [/加拿大|多伦多|温哥华|蒙特利尔|canada|toronto|vancouver/i, 'CA'],
  [/土耳其|伊斯坦布尔|turkey|türkiye|istanbul/i, 'TR'],
  [/马来西亚|馬來西亞|吉隆坡|malaysia|kuala\s*lumpur/i, 'MY'],
  [/泰国|泰國|曼谷|thailand|bangkok/i, 'TH'],
  [/越南|胡志明|河内|vietnam|hanoi/i, 'VN'],
  [/菲律宾|菲律賓|马尼拉|philippines|manila/i, 'PH'],
  [/巴西|圣保罗|brazil|sao\s*paulo/i, 'BR'],
  [/阿根廷|布宜诺斯艾利斯|argentina/i, 'AR'],
  [/智利|圣地亚哥|\bchile\b/i, 'CL'],
  [/墨西哥|\bmexico\b/i, 'MX'],
  [/南非|约翰内斯堡|south\s*africa/i, 'ZA'],
  [/阿联酋|迪拜|阿布扎比|\buae\b|\bdubai\b/i, 'AE'],
  [/以色列|特拉维夫|israel/i, 'IL'],
  [/罗马尼亚|布加勒斯特|romania/i, 'RO'],
  [/意大利|米兰|罗马|\bitaly\b|\bmilan\b|\brome\b/i, 'IT'],
  [/西班牙|马德里|巴塞罗那|\bspain\b|\bmadrid\b/i, 'ES'],
  [/葡萄牙|里斯本|portugal|lisbon/i, 'PT'],
  [/瑞士|苏黎世|日内瓦|switzerland|zurich/i, 'CH'],
  [/瑞典|斯德哥尔摩|sweden|stockholm/i, 'SE'],
  [/挪威|奥斯陆|norway|\boslo\b/i, 'NO'],
  [/芬兰|赫尔辛基|finland|helsinki/i, 'FI'],
  [/丹麦|哥本哈根|denmark/i, 'DK'],
  [/波兰|华沙|poland|warsaw/i, 'PL'],
  [/乌克兰|基辅|ukraine|kyiv/i, 'UA'],
  [/爱尔兰|都柏林|ireland|dublin/i, 'IE'],
  [/奥地利|维也纳|austria|vienna/i, 'AT'],
  [/比利时|布鲁塞尔|belgium/i, 'BE'],
  [/卢森堡|luxembourg/i, 'LU'],
  [/冰岛|雷克雅未克|iceland/i, 'IS'],
  [/匈牙利|布达佩斯|hungary/i, 'HU'],
  [/捷克|布拉格|\bczech\b/i, 'CZ'],
  [/希腊|雅典|\bgreece\b/i, 'GR'],
  [/中国|大陆|大陸|北京|上海|广州|深圳|杭州|\bchina\b/i, 'CN']
]

export function normalizeIsoCountryCode(code?: string | null): string | null {
  if (!code) return null
  const upper = code.trim().toUpperCase()
  if (upper === 'UK') return 'GB'
  if (/^[A-Z]{2}$/.test(upper)) return upper
  return null
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff
}

export type FlagToken =
  | { type: 'text'; value: string }
  | { type: 'flag'; code: string }

/**
 * Splits a string into plain text runs and ISO-3166 flag tokens for all Unicode
 * Regional Indicator pairs (including consecutive multi-flag strings like HK+SG+JP+US).
 */
export function tokenizeFlagRuns(text: string): FlagToken[] {
  if (!text) return []
  const cps = Array.from(text)
  const tokens: FlagToken[] = []
  let buf = ''
  const flush = () => {
    if (buf) {
      tokens.push({ type: 'text', value: buf })
      buf = ''
    }
  }

  for (let i = 0; i < cps.length; i += 1) {
    const ch = cps[i]
    const cp = ch.codePointAt(0) ?? 0
    if (i + 1 < cps.length) {
      const nextCp = cps[i + 1].codePointAt(0) ?? 0
      if (isRegionalIndicator(cp) && isRegionalIndicator(nextCp)) {
        flush()
        const iso = String.fromCharCode(65 + (cp - 0x1f1e6), 65 + (nextCp - 0x1f1e6))
        tokens.push({ type: 'flag', code: iso })
        i += 1
        // Skip optional emoji variation selector immediately after flag pair
        if (i + 1 < cps.length && cps[i + 1].codePointAt(0) === 0xfe0f) {
          i += 1
        }
        continue
      }
    }
    buf += ch
  }
  flush()
  return tokens
}

export function inferCountryCodeFromText(text?: string | null): string | null {
  if (!text) return null
  const trimmed = text.trim()
  if (!trimmed) return null
  if (SKIP_EXACT.has(trimmed.toUpperCase())) return null

  const riFlags = tokenizeFlagRuns(trimmed).filter(
    (t): t is { type: 'flag'; code: string } => t.type === 'flag'
  )
  if (riFlags.length === 1) {
    return normalizeIsoCountryCode(riFlags[0].code)
  }

  const leading = trimmed.match(LEADING_CODE_RE)
  if (leading) {
    const raw = leading[1].toUpperCase()
    const normalized = raw === 'UK' ? 'GB' : raw
    const isBracketed = /^[\s]*[\[(（]/.test(trimmed)
    const isPipePrefixed = /^[\s]*[A-Z]{2}\s*\|/.test(trimmed)
    if (
      KNOWN_FLAG_ISO_CODES.has(normalized) &&
      (isBracketed || isPipePrefixed || !AMBIGUOUS_EN_PREFIX.has(raw))
    ) {
      return normalized
    }
  }

  for (const [re, iso] of KEYWORD_COUNTRY_RULES) {
    if (re.test(trimmed)) return iso
  }

  // Case-sensitive uppercase ISO token fallback (e.g. "Node SG-01", "UK Fast") to avoid false positives on "My", "us", "de"
  UPPERCASE_ISO_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = UPPERCASE_ISO_TOKEN_RE.exec(trimmed)) !== null) {
    const raw = match[1]
    const sliceFromToken = trimmed.slice(match.index).replace(/^[\s|_\-·•:：/\[(（]+/, '')
    if (/^CN2/i.test(sliceFromToken)) continue
    const normalized = raw === 'UK' ? 'GB' : raw
    if (KNOWN_FLAG_ISO_CODES.has(normalized) && !AMBIGUOUS_EN_PREFIX.has(raw)) {
      return normalized
    }
  }
  return null
}
