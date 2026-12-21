import { isTauriEnv } from '../services/api'

export function openExternalUrl(rawUrl: string): void {
  const targetUrl = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    return
  }
  const safeHref = parsed.toString()
  if (isTauriEnv()) {
    void import('@tauri-apps/plugin-opener')
      .then(({ openUrl }) => openUrl(safeHref))
      .catch(() => {
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(safeHref, '_blank', 'noopener,noreferrer')
        }
      })
  } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(safeHref, '_blank', 'noopener,noreferrer')
  }
}
