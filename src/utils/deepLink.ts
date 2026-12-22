const MAX_DEEP_LINK_LEN = 4096

export function unwrapSubscriptionDeepLink(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_LEN || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null
  }
  if (!/^(prismline|clash|mihomo|sparklex):\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    let target = ''
    for (const [k, v] of parsed.searchParams.entries()) {
      if (k.toLowerCase() === 'url') {
        target = v.trim()
        break
      }
    }
    if (!target || target.length > MAX_DEEP_LINK_LEN || /[\x00-\x1f\x7f]/.test(target)) {
      return null
    }
    const inner = new URL(target)
    if (inner.protocol !== 'http:' && inner.protocol !== 'https:') return null
    return inner.toString()
  } catch {
    return null
  }
}

export function normalizeImportUrlInput(raw: string): string {
  const trimmed = raw.trim()
  return unwrapSubscriptionDeepLink(trimmed) ?? trimmed
}

let pendingDeepLinkUrl: string | null = null
const listeners = new Set<() => void>()

export function setPendingDeepLinkUrl(url: string): void {
  const unwrapped = normalizeImportUrlInput(url)
  if (
    /^https?:\/\//i.test(unwrapped) &&
    unwrapped.length <= MAX_DEEP_LINK_LEN &&
    !/[\x00-\x1f\x7f]/.test(unwrapped)
  ) {
    pendingDeepLinkUrl = unwrapped
    for (const cb of listeners) cb()
  }
}

export function consumePendingDeepLinkUrl(): string | null {
  const val = pendingDeepLinkUrl
  pendingDeepLinkUrl = null
  return val
}

export function subscribePendingDeepLink(cb: () => void): () => void {
  listeners.add(cb)
  if (pendingDeepLinkUrl !== null) cb()
  return () => {
    listeners.delete(cb)
  }
}
