import yaml from 'js-yaml'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from 'react'

export type CodeEditorLanguage = 'yaml' | 'js' | 'css'

export interface CodeEditorProps {
  id?: string
  testId?: string
  ariaLabel: string
  language: CodeEditorLanguage
  value: string
  onChange: (next: string) => void
  onFocus?: () => void
  onBlur?: () => void
  readOnly?: boolean
  disabled?: boolean
  placeholder?: string
  minRows?: number
  maxHeightClass?: string
  errorLine?: number | null
  errorMessage?: string | null
  enableYamlLint?: boolean
}

interface SearchMatch {
  start: number
  end: number
}

export const CODE_EDITOR_HIGHLIGHT_LIMIT = 65_536

const JS_TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\b(?:function|const|let|var|return|if|else|for|while|do|switch|case|break|continue|typeof|instanceof|new|try|catch|finally|throw|true|false|null|undefined|in|of)\b|\b\d+(?:\.\d+)?\b)/g

const CSS_TOKEN_RE =
  /(\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|@[a-zA-Z-]+|#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms|deg|fr)?\b|[a-zA-Z-]+(?=\s*:))/g

function tokenizeYamlLine(line: string, lineKey: number): ReactNode {
  if (/^\s*#/.test(line)) {
    return (
      <span key={lineKey} className="text-[var(--muted)]">
        {line}
      </span>
    )
  }

  // Split trailing inline comment outside quotes
  let commentIdx = -1
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      commentIdx = i
      break
    }
  }
  const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line
  const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : ''

  const keyMatch = /^(\s*(?:-\s+)?)([+-]?[A-Za-z0-9_.\u4e00-\u9fa5-]+)(\s*:)(.*)$/.exec(codePart)
  if (keyMatch) {
    const [, prefix, key, colon, rest] = keyMatch
    const trimmedRest = rest.trim()
    let valNode: ReactNode = rest
    if (/^(true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(trimmedRest)) {
      valNode = <span className="text-[var(--amber-ink)]">{rest}</span>
    } else if (/^('.*'|".*")$/.test(trimmedRest)) {
      valNode = <span className="text-[var(--green-ink)]">{rest}</span>
    }
    return (
      <span key={lineKey}>
        {prefix && <span className="text-[var(--muted)]">{prefix}</span>}
        <span className="text-[var(--brand-text)]">{key}</span>
        <span className="text-[var(--muted)]">{colon}</span>
        {valNode}
        {commentPart && <span className="text-[var(--muted)]">{commentPart}</span>}
      </span>
    )
  }

  const listMatch = /^(\s*-\s+)(.*)$/.exec(codePart)
  if (listMatch) {
    const [, bullet, item] = listMatch
    return (
      <span key={lineKey}>
        <span className="text-[var(--muted)]">{bullet}</span>
        <span className="text-[var(--green-ink)]">{item}</span>
        {commentPart && <span className="text-[var(--muted)]">{commentPart}</span>}
      </span>
    )
  }

  return (
    <span key={lineKey}>
      {codePart}
      {commentPart && <span className="text-[var(--muted)]">{commentPart}</span>}
    </span>
  )
}

function tokenizeByRegex(
  source: string,
  regex: RegExp,
  classify: (token: string) => string
): ReactNode[] {
  const nodes: ReactNode[] = []
  regex.lastIndex = 0
  let last = 0
  let m: RegExpExecArray | null
  let idx = 0
  while ((m = regex.exec(source)) !== null) {
    if (m.index > last) {
      nodes.push(source.slice(last, m.index))
    }
    const tok = m[0]
    nodes.push(
      <span key={idx++} className={classify(tok)}>
        {tok}
      </span>
    )
    last = m.index + tok.length
    if (tok.length === 0) regex.lastIndex++
  }
  if (last < source.length) {
    nodes.push(source.slice(last))
  }
  return nodes
}

function highlightCode(value: string, language: CodeEditorLanguage): ReactNode {
  if (!value) return '\n'
  if (value.length > CODE_EDITOR_HIGHLIGHT_LIMIT) return value
  if (language === 'yaml') {
    const lines = value.split('\n')
    return lines.map((line, i) => (
      <span key={i}>
        {tokenizeYamlLine(line, i)}
        {i < lines.length - 1 ? '\n' : ''}
      </span>
    ))
  }
  if (language === 'js') {
    return tokenizeByRegex(value, JS_TOKEN_RE, (tok) => {
      if (tok.startsWith('//') || tok.startsWith('/*')) return 'text-[var(--muted)]'
      if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('`')) {
        return 'text-[var(--green-ink)]'
      }
      if (/^\d/.test(tok)) return 'text-[var(--amber-ink)]'
      return 'text-[var(--brand-text)]'
    })
  }
  return tokenizeByRegex(value, CSS_TOKEN_RE, (tok) => {
    if (tok.startsWith('/*')) return 'text-[var(--muted)]'
    if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('#')) {
      return 'text-[var(--green-ink)]'
    }
    if (tok.startsWith('@')) return 'text-[var(--brand-text)]'
    if (/^\d/.test(tok)) return 'text-[var(--amber-ink)]'
    return 'text-[var(--brand-text)]'
  })
}

export function CodeEditor({
  id,
  testId,
  ariaLabel,
  language,
  value,
  onChange,
  onFocus,
  onBlur,
  readOnly = false,
  disabled = false,
  placeholder,
  minRows = 12,
  maxHeightClass = 'max-h-[420px]',
  errorLine = null,
  errorMessage = null,
  enableYamlLint = true
}: CodeEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const preRef = useRef<HTMLPreElement>(null)
  const gutterRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)
  const [lintError, setLintError] = useState<{ line: number | null; message: string } | null>(null)

  const lineCount = useMemo(() => Math.max(1, value.split('\n').length), [value])
  const minHeightPx = Math.max(4, minRows) * 24 + 20

  // Debounced live YAML lint via js-yaml JSON_SCHEMA
  useEffect(() => {
    if (language !== 'yaml' || !enableYamlLint) {
      setLintError(null)
      return
    }
    if (!value.trim()) {
      setLintError(null)
      return
    }
    const timer = window.setTimeout(() => {
      try {
        yaml.load(value, { schema: yaml.JSON_SCHEMA })
        setLintError(null)
      } catch (err) {
        const mark = (err as { mark?: { line?: number } } | null)?.mark
        const rawMsg = err instanceof Error ? err.message : String(err)
        const firstLine = rawMsg.split('\n')[0].trim()
        setLintError({
          line: typeof mark?.line === 'number' ? mark.line + 1 : null,
          message: firstLine || 'YAML 语法错误'
        })
      }
    }, 200)
    return () => window.clearTimeout(timer)
  }, [value, language, enableYamlLint])

  const effectiveErrorLine = errorLine ?? lintError?.line ?? null
  const effectiveErrorMsg = errorMessage ?? lintError?.message ?? null

  const matches = useMemo<SearchMatch[]>(() => {
    if (!searchOpen || !searchQuery) return []
    const needle = searchQuery.toLowerCase()
    const hay = value.toLowerCase()
    const out: SearchMatch[] = []
    let pos = 0
    while (pos <= hay.length - needle.length && out.length < 500) {
      const found = hay.indexOf(needle, pos)
      if (found < 0) break
      out.push({ start: found, end: found + needle.length })
      pos = found + Math.max(1, needle.length)
    }
    return out
  }, [searchOpen, searchQuery, value])

  useEffect(() => {
    if (matches.length === 0) {
      setActiveMatchIdx(0)
    } else if (activeMatchIdx >= matches.length) {
      setActiveMatchIdx(0)
    }
  }, [matches.length, activeMatchIdx])

  useLayoutEffect(() => {
    const sel = pendingSelectionRef.current
    const ta = textareaRef.current
    if (!sel || !ta) return
    pendingSelectionRef.current = null
    ta.setSelectionRange(sel.start, sel.end)
  }, [value])

  const highlighted = useMemo(() => highlightCode(value, language), [value, language])

  const syncScroll = () => {
    const ta = textareaRef.current
    if (!ta) return
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop
      preRef.current.scrollLeft = ta.scrollLeft
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop
    }
  }

  const jumpToMatch = (idx: number) => {
    const m = matches[idx]
    const ta = textareaRef.current
    if (!m || !ta) return
    ta.focus()
    ta.setSelectionRange(m.start, m.end)
    const lineIdx = value.slice(0, m.start).split('\n').length - 1
    const targetScrollTop = Math.max(0, lineIdx * 24 - ta.clientHeight / 2 + 12)
    ta.scrollTop = targetScrollTop
    syncScroll()
    searchInputRef.current?.focus()
  }

  const focusTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
  }, [])

  const openSearch = () => {
    setSearchOpen(true)
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 0)
  }

  const closeSearch = () => {
    setSearchOpen(false)
    textareaRef.current?.focus()
  }

  const handleContainerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      e.stopPropagation()
      openSearch()
    }
  }

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab' && !readOnly && !disabled) {
      e.preventDefault()
      const ta = e.currentTarget
      const start = ta.selectionStart
      const end = ta.selectionEnd
      if (e.shiftKey) {
        const lineStart = value.lastIndexOf('\n', start - 1) + 1
        const block = value.slice(lineStart, end)
        const lines = block.split('\n')
        let removedFirst = 0
        let totalRemoved = 0
        const updated = lines
          .map((ln, idx) => {
            const spaces = ln.startsWith('  ') ? 2 : ln.startsWith(' ') ? 1 : 0
            if (idx === 0) removedFirst = spaces
            totalRemoved += spaces
            return ln.slice(spaces)
          })
          .join('\n')
        const nextVal = value.slice(0, lineStart) + updated + value.slice(end)
        const nextStart = Math.max(lineStart, start - removedFirst)
        const nextEnd = Math.max(nextStart, end - totalRemoved)
        pendingSelectionRef.current = { start: nextStart, end: nextEnd }
        onChange(nextVal)
      } else if (start === end) {
        const nextVal = `${value.slice(0, start)}  ${value.slice(end)}`
        pendingSelectionRef.current = { start: start + 2, end: start + 2 }
        onChange(nextVal)
      } else {
        const lineStart = value.lastIndexOf('\n', start - 1) + 1
        const block = value.slice(lineStart, end)
        const lines = block.split('\n')
        const updated = lines.map((ln) => `  ${ln}`).join('\n')
        const nextVal = value.slice(0, lineStart) + updated + value.slice(end)
        pendingSelectionRef.current = {
          start: start + 2,
          end: end + lines.length * 2
        }
        onChange(nextVal)
      }
    }
  }

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      e.nativeEvent.stopImmediatePropagation?.()
      closeSearch()
      return
    }
    if (e.key === 'Enter' && matches.length > 0) {
      e.preventDefault()
      e.stopPropagation()
      const delta = e.shiftKey ? -1 : 1
      const nextIdx = (activeMatchIdx + delta + matches.length) % matches.length
      setActiveMatchIdx(nextIdx)
      jumpToMatch(nextIdx)
    }
  }

  const langBadge = language === 'yaml' ? 'YAML' : language === 'js' ? 'JS' : 'CSS'

  return (
    <div
      data-testid={testId ? `${testId}-wrapper` : undefined}
      onKeyDown={handleContainerKeyDown}
      className="rounded-lg border border-[var(--line)] bg-[var(--surface-2)] overflow-hidden flex flex-col"
    >
      {searchOpen && (
        <div
          data-testid="code-editor-search-bar"
          className="shrink-0 flex flex-wrap items-center gap-1.5 px-2.5 py-1.5 border-b border-[var(--line)] bg-[var(--surface)]"
        >
          <Search className="w-3.5 h-3.5 text-[var(--muted)] shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            data-testid="code-editor-search-input"
            aria-label="在编辑器中搜索"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value)
              setActiveMatchIdx(0)
            }}
            onKeyDown={handleSearchKeyDown}
            placeholder="查找文本（Enter 下一个 / Shift+Enter 上一个 / Esc 关闭）"
            className="sx-input flex-1 min-w-[140px] py-1 text-xs min-h-[26px]"
          />
          <span
            data-testid="code-editor-search-count"
            className="text-[11px] font-mono text-[var(--ink-2)] px-1 tabular-nums"
          >
            {matches.length > 0 ? `${activeMatchIdx + 1}/${matches.length}` : '0/0'}
          </span>
          <button
            type="button"
            disabled={matches.length === 0}
            aria-label="上一个匹配"
            className="sx-btn min-h-[24px] px-1.5 text-xs disabled:opacity-35"
            onClick={() => {
              const nextIdx = (activeMatchIdx - 1 + matches.length) % matches.length
              setActiveMatchIdx(nextIdx)
              jumpToMatch(nextIdx)
            }}
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={matches.length === 0}
            aria-label="下一个匹配"
            className="sx-btn min-h-[24px] px-1.5 text-xs disabled:opacity-35"
            onClick={() => {
              const nextIdx = (activeMatchIdx + 1) % matches.length
              setActiveMatchIdx(nextIdx)
              jumpToMatch(nextIdx)
            }}
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="关闭搜索栏"
            className="sx-btn min-h-[24px] px-1.5 text-xs"
            onClick={closeSearch}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div
        className={`relative flex flex-1 min-h-0 ${maxHeightClass}`}
        style={{ minHeight: `${minHeightPx}px` }}
      >
        <div
          ref={gutterRef}
          aria-hidden="true"
          data-testid="code-editor-gutter"
          className="shrink-0 w-11 overflow-hidden select-none border-r border-[var(--line)] bg-[var(--surface)] pt-2.5 pb-6 text-right font-mono text-xs leading-6 text-[var(--muted)] tabular-nums"
        >
          {Array.from({ length: lineCount }, (_, idx) => {
            const ln = idx + 1
            const isErr = effectiveErrorLine === ln
            return (
              <div
                key={ln}
                data-error-line={isErr ? 'true' : undefined}
                className={`px-2 ${isErr ? 'bg-[var(--red-bg)] text-[var(--red-ink)]' : ''}`}
              >
                {ln}
              </div>
            )
          })}
        </div>

        <div className="relative flex-1 min-w-0 overflow-hidden">
          <pre
            ref={preRef}
            aria-hidden="true"
            className="pointer-events-none m-0 h-full w-full overflow-hidden whitespace-pre px-3 pt-2.5 pb-6 font-mono text-xs leading-6 text-[var(--ink)]"
            style={{ tabSize: 2 }}
          >
            {highlighted}
            {'\n'}
          </pre>
          <textarea
            ref={textareaRef}
            id={id}
            data-testid={testId}
            aria-label={ariaLabel}
            aria-invalid={effectiveErrorMsg ? true : undefined}
            value={value}
            readOnly={readOnly}
            disabled={disabled}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            placeholder={placeholder}
            onFocus={onFocus}
            onBlur={onBlur}
            onScroll={syncScroll}
            onKeyDown={handleTextareaKeyDown}
            onChange={(e) => onChange(e.target.value)}
            className="absolute inset-0 h-full w-full resize-none overflow-auto whitespace-pre border-0 bg-transparent px-3 pt-2.5 pb-6 font-mono text-xs leading-6 text-transparent caret-[var(--ink)] focus:outline-none focus:ring-1 focus:ring-inset focus:ring-[var(--brand)] placeholder:text-[var(--muted)]"
            style={{ tabSize: 2 }}
          />
        </div>
      </div>

      {effectiveErrorMsg && (
        <div
          role="alert"
          data-testid="code-editor-error"
          className="shrink-0 px-3 py-1.5 text-[11px] bg-[var(--red-bg)] text-[var(--red-ink)] border-t border-[var(--line)] break-all"
        >
          {effectiveErrorLine ? `第 ${effectiveErrorLine} 行：` : ''}
          {effectiveErrorMsg}
        </div>
      )}

      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1 border-t border-[var(--line)] bg-[var(--surface)] text-[11px] text-[var(--ink-2)]">
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span className="px-1.5 py-0.5 rounded bg-[var(--brand-soft)] text-[var(--brand-text)] text-[10px]">
            {langBadge}
          </span>
          <span>{lineCount} 行</span>
          <span>{value.length} 字符</span>
        </div>
        <button
          type="button"
          className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--soft)] text-[var(--ink-2)] cursor-pointer border-0 bg-transparent text-[11px]"
          onClick={openSearch}
        >
          <Search className="w-3 h-3" />
          <span>查找 (Ctrl+F)</span>
        </button>
      </div>
    </div>
  )
}
