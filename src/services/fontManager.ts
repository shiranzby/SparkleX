import type { CustomFontMeta, FontInventory, FontSettings } from '../types/sparklex'

interface LoadedFontEntry {
  family: string
  face?: FontFace
}

const loadedFontCache = new Map<string, LoadedFontEntry>()

function isVariableFont(meta: CustomFontMeta): boolean {
  const probe = `${meta.displayName} ${meta.fileName}`.toLowerCase()
  return probe.includes('vf') || probe.includes('variable')
}

export function extractCustomFontBaseKey(displayName: string): string {
  const cleaned = displayName
    .toLowerCase()
    .replace(
      /[-_\s.]?(extralight|ultralight|extrabold|ultrabold|semibold|demibold|regular|medium|normal|light|heavy|black|bold|thin|hairline|italic|oblique|vf|variable|w\d{3}|极细体|细体|常规体|常规|中等|半粗体|半粗|粗体|特粗体)/g,
      ''
    )
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
  return cleaned || displayName.toLowerCase()
}

export function unloadCustomFontCache(fontId: string): void {
  const prefix = `${fontId}:`
  for (const [key, entry] of loadedFontCache.entries()) {
    if (!key.startsWith(prefix)) continue
    if (entry.face && typeof document !== 'undefined' && document.fonts) {
      try {
        document.fonts.delete(entry.face)
      } catch {
        // ignore mock or detached FontFaceSet errors
      }
    }
    loadedFontCache.delete(key)
  }
}

export function buildFontFamilyStack(
  settings: FontSettings,
  inventory?: FontInventory | null,
  loadedCustomFamily?: string | null
): string {
  const fallbackTail =
    '"Noto Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif'

  switch (settings.preference) {
    case 'customImported':
      if (loadedCustomFamily) {
        return `"${loadedCustomFamily}", "PingFang SC", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
      }
      return `"PingFang SC", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
    case 'systemPingFang':
      return `"PingFang SC", "苹方-简", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
    case 'systemCustom': {
      const chosen = settings.systemFontFamily?.trim()
      if (chosen) {
        return `"${chosen}", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
      }
      return `"PingFang SC", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
    }
    case 'builtinHarmony':
      return `"HarmonyOS Sans SC Builtin", ${fallbackTail}`
    case 'systemYaHei':
      return `"Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif`
    case 'auto':
    default: {
      if (loadedCustomFamily) {
        return `"${loadedCustomFamily}", "PingFang SC", "苹方-简", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
      }
      if (inventory?.pingfangInstalled) {
        return `"PingFang SC", "苹方-简", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
      }
      return `"PingFang SC", "苹方-简", "HarmonyOS Sans SC Builtin", ${fallbackTail}`
    }
  }
}

export async function mountCustomFontFace(
  meta: CustomFontMeta,
  readDataUrl: (fontId: string) => Promise<string>,
  aliasFamily?: string
): Promise<string> {
  const targetFamily = aliasFamily?.trim() || meta.familyName
  const resolvedWeight = isVariableFont(meta) ? '100 900' : String(meta.weight || 400)
  const cacheKey = `${meta.id}:${targetFamily}:${resolvedWeight}`
  if (loadedFontCache.has(cacheKey)) {
    return loadedFontCache.get(cacheKey)!.family
  }
  const dataUrl = await readDataUrl(meta.id)
  if (!dataUrl) {
    throw new Error(`自定义字体「${meta.displayName}」内容为空`)
  }
  let loadedFace: FontFace | undefined
  if (typeof FontFace !== 'undefined' && typeof document !== 'undefined' && document.fonts) {
    const face = new FontFace(targetFamily, `url(${dataUrl})`, {
      weight: resolvedWeight,
      style: 'normal'
    })
    loadedFace = await face.load()
    document.fonts.add(loadedFace)
  }
  loadedFontCache.set(cacheKey, { family: targetFamily, face: loadedFace })
  return targetFamily
}

function resolveTargetCustomFont(
  settings: FontSettings,
  inventory: FontInventory | null
): CustomFontMeta | null {
  const list = inventory?.customFonts ?? []
  if (list.length === 0) return null
  if (settings.preference !== 'auto' && settings.preference !== 'customImported') {
    return null
  }
  if (settings.customFontId) {
    const explicit = list.find((f) => f.id === settings.customFontId)
    if (explicit) return explicit
  }
  return list[0]
}

export function writeFontSettingsToDocument(settings: FontSettings, stack: string): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.style.setProperty('--font-sans', stack)
  root.style.setProperty(
    '--app-font-size',
    `${Math.min(18, Math.max(12, settings.fontSize || 14))}px`
  )
  root.style.setProperty('--app-font-weight', String(settings.fontWeight || 400))
  root.dataset.fontSharp = settings.clearTypeSharp ? '1' : '0'
}

export async function applyFontSettingsToDocument(
  settings: FontSettings,
  inventory: FontInventory | null,
  readDataUrl: (fontId: string) => Promise<string>,
  applyDom = true
): Promise<string> {
  let activeCustomFamily: string | null = null
  const targetMeta = resolveTargetCustomFont(settings, inventory)
  if (targetMeta) {
    try {
      activeCustomFamily = await mountCustomFontFace(targetMeta, readDataUrl)
      // Mount static sibling weights from the SAME font family only (never mix variable or other families)
      if (!isVariableFont(targetMeta)) {
        const targetBaseKey = extractCustomFontBaseKey(targetMeta.displayName)
        const siblings = (inventory?.customFonts ?? []).filter(
          (f) =>
            f.id !== targetMeta.id &&
            !isVariableFont(f) &&
            f.weight !== targetMeta.weight &&
            extractCustomFontBaseKey(f.displayName) === targetBaseKey
        )
        for (const sibling of siblings) {
          await mountCustomFontFace(sibling, readDataUrl, activeCustomFamily).catch(() => undefined)
        }
      }
    } catch {
      activeCustomFamily = null
    }
  }
  const stack = buildFontFamilyStack(settings, inventory, activeCustomFamily)
  if (applyDom) {
    writeFontSettingsToDocument(settings, stack)
  }
  return stack
}
