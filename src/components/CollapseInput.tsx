import { useEffect, useRef, useState } from 'react'
import { SparkleSearchIcon } from './SparkleGroupIcons'

interface CollapseInputProps {
  value: string
  onValueChange: (value: string) => void
  placeholder?: string
  groupName?: string
  autoFocus?: boolean
  onAutoFocusHandled?: () => void
}

export function CollapseInput({
  value,
  onValueChange,
  placeholder = '筛选节点',
  groupName,
  autoFocus = false,
  onAutoFocusHandled
}: CollapseInputProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)
  const handledRef = useRef(onAutoFocusHandled)
  handledRef.current = onAutoFocusHandled
  const [internalValue, setInternalValue] = useState(value)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!composingRef.current) {
      setInternalValue(value)
    }
  }, [value])

  useEffect(() => {
    if (autoFocus) {
      inputRef.current?.focus()
      handledRef.current?.()
    }
  }, [autoFocus])

  const expanded = focused || internalValue.length > 0

  return (
    <div
      className={`inline-flex items-center rounded-lg transition-all duration-200 ${
        expanded
          ? 'border border-[var(--line)] bg-[var(--surface-2)]'
          : 'border border-transparent bg-transparent hover:bg-[var(--surface-2)]'
      }`}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <input
        ref={inputRef}
        type="text"
        aria-label={groupName ? `搜索节点 ${groupName}` : '搜索节点'}
        placeholder={placeholder}
        value={internalValue}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false
          const nextValue = event.currentTarget.value
          setInternalValue(nextValue)
          onValueChange(nextValue)
        }}
        onChange={(event) => {
          const nextValue = event.target.value
          setInternalValue(nextValue)
          if (!composingRef.current) {
            onValueChange(nextValue)
          }
        }}
        onKeyDown={(event) => {
          if (event.key === ' ' || event.key === 'Enter') {
            event.stopPropagation()
          }
        }}
        className={`bg-transparent border-0 outline-none text-xs text-[var(--ink)] placeholder:text-[var(--muted)] transition-all duration-200 ${
          expanded ? 'w-24 sm:w-32 px-2.5 py-1' : 'w-0 px-0 py-1 opacity-0 focus:w-24 sm:focus:w-32 focus:px-2.5 focus:opacity-100'
        }`}
      />
      <button
        type="button"
        aria-label={groupName ? `展开或收起节点搜索 ${groupName}` : '展开或收起节点搜索'}
        title="搜索组内节点"
        className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-[var(--muted)] hover:text-[var(--ink)] bg-transparent border-0 cursor-pointer shrink-0 transition-colors"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation()
          if (focused && !internalValue) {
            inputRef.current?.blur()
          } else {
            inputRef.current?.focus()
          }
        }}
      >
        <SparkleSearchIcon className="w-4 h-4" />
      </button>
    </div>
  )
}
