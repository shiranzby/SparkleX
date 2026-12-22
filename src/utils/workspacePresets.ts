import type { AdvancedCustomization } from '../types/sparklex'

export const WORKSPACE_PRESET_MAX_BYTES = 64 * 1024

export interface WorkspacePresetPatch {
  accentColor?: string
  sidebarStyle?: 'solid' | 'soft'
  sidebarWidth?: number
  showSidebarStatusCard?: boolean
  proxyColumns?: number
  proxyCardDensity?: 'compact' | 'standard' | 'comfortable'
  connectionLayout?: 'card' | 'table'
  uiScalePct?: number
  fontScalePct?: number
  wallpaperMode?: 'none' | 'preset'
  wallpaperPreset?: 'aurora' | 'mist' | 'sunset' | 'grid'
  wallpaperOpacityPct?: number
  wallpaperBlurPx?: number
  cardOpacityPct?: number
  cardBlurPx?: number
  shellOpacityPct?: number
}

export interface WorkspacePresetExport {
  schema: 'prismline-workspace-preset'
  version: 1
  theme?: 'light' | 'dark'
  preset: WorkspacePresetPatch
}

export interface NamedWorkspacePreset {
  id: 'classic-clean' | 'glass-acrylic' | 'minimal-compact'
  name: string
  description: string
  preset: WorkspacePresetPatch
}

export const WORKSPACE_PRESETS: ReadonlyArray<NamedWorkspacePreset> = [
  {
    id: 'classic-clean',
    name: '经典纯净',
    description: '实心侧栏 · 标准密度 · 无壁纸高对比',
    preset: {
      accentColor: '#006FEE',
      sidebarStyle: 'solid',
      sidebarWidth: 220,
      showSidebarStatusCard: true,
      proxyCardDensity: 'standard',
      connectionLayout: 'table',
      uiScalePct: 100,
      fontScalePct: 100,
      wallpaperMode: 'none',
      wallpaperOpacityPct: 0,
      wallpaperBlurPx: 0,
      cardOpacityPct: 100,
      cardBlurPx: 0,
      shellOpacityPct: 100
    }
  },
  {
    id: 'glass-acrylic',
    name: '通透毛玻璃',
    description: '柔和侧栏 · 极光壁纸 · 半透明模糊卡片',
    preset: {
      accentColor: '#006FEE',
      sidebarStyle: 'soft',
      sidebarWidth: 228,
      showSidebarStatusCard: true,
      proxyCardDensity: 'comfortable',
      connectionLayout: 'card',
      uiScalePct: 100,
      fontScalePct: 100,
      wallpaperMode: 'preset',
      wallpaperPreset: 'aurora',
      wallpaperOpacityPct: 45,
      wallpaperBlurPx: 14,
      cardOpacityPct: 78,
      cardBlurPx: 16,
      shellOpacityPct: 82
    }
  },
  {
    id: 'minimal-compact',
    name: '极简紧凑',
    description: '窄侧栏 · 紧凑密度 · 95% 信息高密布局',
    preset: {
      accentColor: '#0284C7',
      sidebarStyle: 'solid',
      sidebarWidth: 200,
      showSidebarStatusCard: false,
      proxyCardDensity: 'compact',
      connectionLayout: 'table',
      uiScalePct: 95,
      fontScalePct: 95,
      wallpaperMode: 'none',
      wallpaperOpacityPct: 0,
      wallpaperBlurPx: 0,
      cardOpacityPct: 100,
      cardBlurPx: 0,
      shellOpacityPct: 100
    }
  }
]

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const ALLOWED_PRESET_KEYS = new Set<string>([
  'accentColor',
  'sidebarStyle',
  'sidebarWidth',
  'showSidebarStatusCard',
  'proxyColumns',
  'proxyCardDensity',
  'connectionLayout',
  'uiScalePct',
  'fontScalePct',
  'wallpaperMode',
  'wallpaperPreset',
  'wallpaperOpacityPct',
  'wallpaperBlurPx',
  'cardOpacityPct',
  'cardBlurPx',
  'shellOpacityPct'
])

function clampInt(val: unknown, min: number, max: number, label: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`预设字段 ${label} 必须是数字`)
  }
  return Math.max(min, Math.min(max, Math.round(val)))
}

export function exportWorkspacePresetJson(
  adv: AdvancedCustomization,
  theme: 'light' | 'dark'
): string {
  const payload: WorkspacePresetExport = {
    schema: 'prismline-workspace-preset',
    version: 1,
    theme,
    preset: {
      accentColor: HEX_COLOR_RE.test(adv.accentColor) ? adv.accentColor : '#006FEE',
      sidebarStyle: adv.sidebarStyle === 'soft' ? 'soft' : 'solid',
      sidebarWidth: Math.max(180, Math.min(320, Math.round(adv.sidebarWidth))),
      showSidebarStatusCard: Boolean(adv.showSidebarStatusCard),
      proxyColumns: Math.max(0, Math.min(6, Math.round(adv.proxyColumns))),
      proxyCardDensity: adv.proxyCardDensity,
      connectionLayout: adv.connectionLayout,
      uiScalePct: Math.max(85, Math.min(135, Math.round(adv.uiScalePct))),
      fontScalePct: Math.max(85, Math.min(135, Math.round(adv.fontScalePct))),
      // Never export custom wallpaper file paths or customCss/secrets.
      wallpaperMode: adv.wallpaperMode === 'preset' ? 'preset' : 'none',
      wallpaperPreset: adv.wallpaperPreset,
      wallpaperOpacityPct: Math.max(0, Math.min(100, Math.round(adv.wallpaperOpacityPct))),
      wallpaperBlurPx: Math.max(0, Math.min(40, Math.round(adv.wallpaperBlurPx))),
      cardOpacityPct: Math.max(0, Math.min(100, Math.round(adv.cardOpacityPct))),
      cardBlurPx: Math.max(0, Math.min(40, Math.round(adv.cardBlurPx))),
      shellOpacityPct: Math.max(0, Math.min(100, Math.round(adv.shellOpacityPct)))
    }
  }
  return JSON.stringify(payload, null, 2)
}

export function parseWorkspacePresetJson(rawJson: string): WorkspacePresetExport {
  const bytes = new TextEncoder().encode(rawJson).byteLength
  if (bytes > WORKSPACE_PRESET_MAX_BYTES) {
    throw new Error('预设 JSON 超过 64 KiB 安全上限')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error('预设 JSON 格式无效')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('预设根节点必须为 JSON 对象')
  }
  const obj = parsed as Record<string, unknown>
  if (
    (obj.schema !== 'prismline-workspace-preset' &&
      obj.schema !== 'sparklex-workspace-preset') ||
    obj.version !== 1
  ) {
    throw new Error('不支持的预设 schema 或版本（需要 prismline-workspace-preset v1，兼容 sparklex-workspace-preset）')
  }
  for (const key of Object.keys(obj)) {
    if (!['schema', 'version', 'theme', 'preset'].includes(key)) {
      throw new Error(`预设包含不允许的顶层字段：${key}`)
    }
  }
  if (!obj.preset || typeof obj.preset !== 'object' || Array.isArray(obj.preset)) {
    throw new Error('预设缺少 preset 对象')
  }
  const rawPreset = obj.preset as Record<string, unknown>
  for (const key of Object.keys(rawPreset)) {
    if (!ALLOWED_PRESET_KEYS.has(key)) {
      throw new Error(`预设包含不允许的外观字段（已拒绝敏感/路径字段）：${key}`)
    }
  }

  const preset: WorkspacePresetPatch = {}
  if (rawPreset.accentColor !== undefined) {
    if (typeof rawPreset.accentColor !== 'string' || !HEX_COLOR_RE.test(rawPreset.accentColor)) {
      throw new Error('accentColor 必须为 6 位十六进制色值（如 #006FEE）')
    }
    preset.accentColor = rawPreset.accentColor
  }
  if (rawPreset.sidebarStyle !== undefined) {
    if (rawPreset.sidebarStyle !== 'solid' && rawPreset.sidebarStyle !== 'soft') {
      throw new Error('sidebarStyle 仅允许 solid 或 soft')
    }
    preset.sidebarStyle = rawPreset.sidebarStyle
  }
  if (rawPreset.sidebarWidth !== undefined) {
    preset.sidebarWidth = clampInt(rawPreset.sidebarWidth, 180, 320, 'sidebarWidth')
  }
  if (rawPreset.showSidebarStatusCard !== undefined) {
    if (typeof rawPreset.showSidebarStatusCard !== 'boolean') {
      throw new Error('showSidebarStatusCard 必须为布尔值')
    }
    preset.showSidebarStatusCard = rawPreset.showSidebarStatusCard
  }
  if (rawPreset.proxyColumns !== undefined) {
    preset.proxyColumns = clampInt(rawPreset.proxyColumns, 0, 6, 'proxyColumns')
  }
  if (rawPreset.proxyCardDensity !== undefined) {
    if (
      rawPreset.proxyCardDensity !== 'compact' &&
      rawPreset.proxyCardDensity !== 'standard' &&
      rawPreset.proxyCardDensity !== 'comfortable'
    ) {
      throw new Error('proxyCardDensity 仅允许 compact / standard / comfortable')
    }
    preset.proxyCardDensity = rawPreset.proxyCardDensity
  }
  if (rawPreset.connectionLayout !== undefined) {
    if (rawPreset.connectionLayout !== 'card' && rawPreset.connectionLayout !== 'table') {
      throw new Error('connectionLayout 仅允许 card 或 table')
    }
    preset.connectionLayout = rawPreset.connectionLayout
  }
  if (rawPreset.uiScalePct !== undefined) {
    preset.uiScalePct = clampInt(rawPreset.uiScalePct, 85, 135, 'uiScalePct')
  }
  if (rawPreset.fontScalePct !== undefined) {
    preset.fontScalePct = clampInt(rawPreset.fontScalePct, 85, 135, 'fontScalePct')
  }
  if (rawPreset.wallpaperMode !== undefined) {
    if (rawPreset.wallpaperMode !== 'none' && rawPreset.wallpaperMode !== 'preset') {
      throw new Error('wallpaperMode 仅允许 none 或 preset（不导入本地路径）')
    }
    preset.wallpaperMode = rawPreset.wallpaperMode
  }
  if (rawPreset.wallpaperPreset !== undefined) {
    if (
      rawPreset.wallpaperPreset !== 'aurora' &&
      rawPreset.wallpaperPreset !== 'mist' &&
      rawPreset.wallpaperPreset !== 'sunset' &&
      rawPreset.wallpaperPreset !== 'grid'
    ) {
      throw new Error('wallpaperPreset 值无效')
    }
    preset.wallpaperPreset = rawPreset.wallpaperPreset
  }
  if (rawPreset.wallpaperOpacityPct !== undefined) {
    preset.wallpaperOpacityPct = clampInt(rawPreset.wallpaperOpacityPct, 0, 100, 'wallpaperOpacityPct')
  }
  if (rawPreset.wallpaperBlurPx !== undefined) {
    preset.wallpaperBlurPx = clampInt(rawPreset.wallpaperBlurPx, 0, 40, 'wallpaperBlurPx')
  }
  if (rawPreset.cardOpacityPct !== undefined) {
    preset.cardOpacityPct = clampInt(rawPreset.cardOpacityPct, 0, 100, 'cardOpacityPct')
  }
  if (rawPreset.cardBlurPx !== undefined) {
    preset.cardBlurPx = clampInt(rawPreset.cardBlurPx, 0, 40, 'cardBlurPx')
  }
  if (rawPreset.shellOpacityPct !== undefined) {
    preset.shellOpacityPct = clampInt(rawPreset.shellOpacityPct, 0, 100, 'shellOpacityPct')
  }

  let theme: 'light' | 'dark' | undefined
  if (obj.theme !== undefined) {
    if (obj.theme !== 'light' && obj.theme !== 'dark') {
      throw new Error('theme 仅允许 light 或 dark')
    }
    theme = obj.theme
  }
  return { schema: 'prismline-workspace-preset', version: 1, theme, preset }
}
