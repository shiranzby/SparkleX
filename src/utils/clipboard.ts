/**
 * Copies plain text to the clipboard using `navigator.clipboard.writeText` with a
 * hidden `<textarea>` + `document.execCommand('copy')` fallback for WebView2 / HTTP contexts.
 * Always resolves to a boolean and never throws or exposes copied secrets in error messages.
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback when clipboard promise is denied.
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    return false
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  try {
    ta.select()
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false
  } catch {
    return false
  } finally {
    ta.remove()
  }
}
