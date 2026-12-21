interface ToggleSwitchProps {
  checked: boolean
  onChange: (next: boolean) => void
  ariaLabel?: string
  disabled?: boolean
  testId?: string
}

export function ToggleSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  testId
}: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-testid={testId}
      onClick={() => {
        if (!disabled) onChange(!checked)
      }}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-0 p-0.5 transition-colors duration-200 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
        checked
          ? 'bg-[var(--brand)]'
          : 'bg-[var(--surface-2)] ring-1 ring-inset ring-[var(--line-strong)]'
      }`}
    >
      <span
        className={`block h-4 w-4 rounded-full bg-white shadow-xs transition-transform duration-200 ease-[var(--ease-spring)] ${
          checked ? 'translate-x-4' : 'translate-x-0'
        }`}
      />
    </button>
  )
}
