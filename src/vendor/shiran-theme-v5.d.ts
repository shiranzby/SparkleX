export interface ShiranThemeController {
  readonly theme: 'light' | 'dark'
  readonly preference: 'light' | 'dark' | null
  setTheme(
    value: 'light' | 'dark',
    options?: { point?: { x: number; y: number } | null; persist?: boolean; animate?: boolean }
  ): Promise<{ theme: 'light' | 'dark'; cancelled: boolean }>
  refresh(): void
  followSystem(): Promise<{ theme: 'light' | 'dark'; cancelled: boolean }>
  destroy(): void
}

export function initThemeToggle(options?: {
  storageKey?: string
  attribute?: string | null
  extraAttributes?: string[]
  darkClassTarget?: 'html' | 'body' | null
  pageSize?: 'normal' | 'long'
  onApply?: (theme: 'light' | 'dark') => void
}): ShiranThemeController
