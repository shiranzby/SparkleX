import { useEffect, useId, useState } from 'react'
import { isSafePublicHttpUrl } from '../types/sparklex'

export interface ServiceBrandIconProps {
  serviceId?: string | null
  label?: string | null
  iconUrl?: string | null
  size?: 'xs' | 'sm' | 'md'
  className?: string
}

const SIZE_MAP = {
  xs: { px: 14, cls: 'w-3.5 h-3.5 text-[9px]' },
  sm: { px: 16, cls: 'w-4 h-4 text-[10px]' },
  md: { px: 20, cls: 'w-5 h-5 text-[11px]' }
} as const

function resolveKnownId(serviceId?: string | null, label?: string | null): string {
  const id = (serviceId ?? '').trim().toLowerCase()
  if (id) return id
  const name = (label ?? '').trim().toLowerCase()
  if (name.includes('openai') || name.includes('chatgpt')) return 'chatgpt'
  if (name.includes('claude')) return 'claude'
  if (name.includes('gemini')) return 'gemini'
  if (name.includes('cursor')) return 'cursor'
  if (name.includes('grok')) return 'grok'
  if (name.includes('github')) return 'github'
  if (name.includes('google')) return 'google'
  if (name.includes('cloudflare')) return 'cloudflare'
  if (name.includes('youtube')) return 'youtube'
  if (name.includes('netflix')) return 'netflix'
  if (name.includes('disney')) return 'disney'
  if (name.includes('tiktok')) return 'tiktok'
  if (name.includes('spotify')) return 'spotify'
  if (name.includes('baidu') || name.includes('百度')) return 'baidu'
  return ''
}

function renderBuiltinBrandSvg(id: string, cls: string, geminiGradId: string) {
  switch (id) {
    case 'chatgpt':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#10A37F" />
          <path
            d="M12 5.4a3.3 3.3 0 0 1 3.15 2.34 3.3 3.3 0 0 1 3.65 3.28c0 .93-.39 1.77-1.01 2.37a3.3 3.3 0 0 1-1.92 4.24 3.3 3.3 0 0 1-3.87 1.07 3.3 3.3 0 0 1-4.8-1.35 3.3 3.3 0 0 1-1.99-4.29 3.3 3.3 0 0 1 1.08-4.74A3.3 3.3 0 0 1 12 5.4Zm0 3.3a3.3 3.3 0 1 0 0 6.6 3.3 3.3 0 0 0 0-6.6Z"
            fill="none"
            stroke="#fff"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'claude':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#D97757" />
          <path
            d="M12 5v14M5 12h14M7.05 7.05l9.9 9.9M16.95 7.05l-9.9 9.9"
            stroke="#fff"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'gemini':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <defs>
            <linearGradient id={geminiGradId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="55%" stopColor="#9B72CB" />
              <stop offset="100%" stopColor="#D96570" />
            </linearGradient>
          </defs>
          <rect width="24" height="24" rx="6" fill={`url(#${geminiGradId})`} />
          <path
            d="M12 4.5c.45 4.2 3.3 7.05 7.5 7.5-4.2.45-7.05 3.3-7.5 7.5-.45-4.2-3.3-7.05-7.5-7.5 4.2-.45 7.05-3.3 7.5-7.5Z"
            fill="#fff"
          />
        </svg>
      )
    case 'cursor':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#111827" />
          <path d="M12 4.8 18.5 8.5v7L12 19.2l-6.5-3.7v-7L12 4.8Z" fill="#fff" fillOpacity="0.16" stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="m12 4.8 6.5 3.7L12 12.2 5.5 8.5 12 4.8Z" fill="#fff" />
          <path d="M12 12.2v7" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      )
    case 'grok':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#0F172A" />
          <path d="M16.2 7.8a5.8 5.8 0 1 0 .6 7.5M8 16l8-8" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
        </svg>
      )
    case 'github':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#24292F" />
          <path
            d="M12 5a7 7 0 0 0-2.21 13.64c.35.06.48-.15.48-.34v-1.2c-1.95.42-2.36-.94-2.36-.94-.32-.81-.78-1.03-.78-1.03-.64-.43.05-.42.05-.42.7.05 1.07.72 1.07.72.63 1.07 1.65.76 2.05.58.06-.45.24-.76.44-.94-1.56-.18-3.2-.78-3.2-3.47 0-.77.28-1.4.72-1.89-.07-.18-.31-.89.07-1.86 0 0 .59-.19 1.92.72a6.65 6.65 0 0 1 3.5 0c1.33-.91 1.92-.72 1.92-.72.38.97.14 1.68.07 1.86.45.49.72 1.12.72 1.89 0 2.7-1.64 3.29-3.21 3.47.25.22.48.65.48 1.31v1.94c0 .19.13.41.48.34A7 7 0 0 0 12 5Z"
            fill="#fff"
          />
        </svg>
      )
    case 'google':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#fff" stroke="#E2E8F0" strokeWidth="1" />
          <path d="M18.4 12.2c0-.46-.04-.9-.12-1.32H12v2.52h3.6a3.08 3.08 0 0 1-1.34 2.02v1.67h2.16c1.27-1.16 1.98-2.88 1.98-4.89Z" fill="#4285F4" />
          <path d="M12 18.75c1.8 0 3.3-.6 4.4-1.62l-2.16-1.67c-.6.4-1.35.64-2.24.64-1.72 0-3.18-1.16-3.7-2.72H6.07v1.72A6.75 6.75 0 0 0 12 18.75Z" fill="#34A853" />
          <path d="M8.3 13.38a4.05 4.05 0 0 1 0-2.76V8.9H6.07a6.75 6.75 0 0 0 0 6.2l2.23-1.72Z" fill="#FBBC05" />
          <path d="M12 7.9c.98 0 1.85.34 2.54 1l1.9-1.9A6.45 6.45 0 0 0 12 5.25 6.75 6.75 0 0 0 6.07 8.9l2.23 1.72C8.82 9.06 10.28 7.9 12 7.9Z" fill="#EA4335" />
        </svg>
      )
    case 'cloudflare':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#F38020" />
          <path d="M7.5 16h9.6a2.3 2.3 0 0 0 .2-4.58 3.6 3.6 0 0 0-6.85-1.08A2.8 2.8 0 0 0 7.5 16Z" fill="#fff" />
        </svg>
      )
    case 'youtube':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#FF0000" />
          <path d="m10 8.2 6.5 3.8-6.5 3.8V8.2Z" fill="#fff" />
        </svg>
      )
    case 'netflix':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#141414" />
          <path d="M8.2 6h2.6l5 12h-2.6l-5-12Z" fill="#E50914" />
          <rect x="8.2" y="6" width="2.4" height="12" fill="#B20710" />
          <rect x="13.4" y="6" width="2.4" height="12" fill="#B20710" />
        </svg>
      )
    case 'disney':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#113CCF" />
          <path d="M6.8 11.2a6.4 6.4 0 0 1 10.6-1.4" fill="none" stroke="#8FB8FF" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M9.2 9.5v8.2h2.8a3.8 3.8 0 0 0 0-7.6H9.2Z" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
        </svg>
      )
    case 'tiktok':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#0F0F12" />
          <path d="M14.2 6v8.1a2.7 2.7 0 1 1-2.1-2.64" fill="none" stroke="#25F4EE" strokeWidth="2" strokeLinecap="round" />
          <path d="M14.7 6.3a3.6 3.6 0 0 0 3.1 2.7" fill="none" stroke="#FE2C55" strokeWidth="2" strokeLinecap="round" />
          <path d="M13.6 6v8.3a2.7 2.7 0 1 1-2.1-2.64" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      )
    case 'spotify':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#1DB954" />
          <path d="M7.2 9.8c3.2-.9 6.8-.6 9.6.8M7.9 12.8c2.6-.7 5.5-.5 7.8.7M8.7 15.7c2-.5 4.2-.3 6 .6" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      )
    case 'baidu':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="#2932E1" />
          <circle cx="8.2" cy="9.2" r="1.45" fill="#fff" />
          <circle cx="10.8" cy="7.1" r="1.45" fill="#fff" />
          <circle cx="13.8" cy="7.2" r="1.45" fill="#fff" />
          <circle cx="16.1" cy="9.5" r="1.45" fill="#fff" />
          <path d="M8.8 14.3c0-1.9 1.4-3.3 3.2-3.3s3.2 1.4 3.2 3.3c0 1.6-1 2.7-2.2 2.7-.5 0-.8-.2-1-.2s-.5.2-1 .2c-1.2 0-2.2-1.1-2.2-2.7Z" fill="#fff" />
        </svg>
      )
    default:
      return null
  }
}

export function ServiceBrandIcon({
  serviceId,
  label,
  iconUrl,
  size = 'sm',
  className = ''
}: ServiceBrandIconProps) {
  const safeUrl = iconUrl ? isSafePublicHttpUrl(iconUrl) : null
  const geminiGradId = `sx-brand-gemini-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [safeUrl])

  const dim = SIZE_MAP[size]
  const resolvedId = resolveKnownId(serviceId, label)

  if (safeUrl && !imgFailed) {
    return (
      <img
        src={safeUrl}
        alt=""
        width={dim.px}
        height={dim.px}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
        className={`${dim.cls} rounded-[5px] object-cover shrink-0 border border-black/10 bg-[var(--surface-solid)] ${className}`}
      />
    )
  }

  const builtIn = resolvedId
    ? renderBuiltinBrandSvg(resolvedId, `${dim.cls} shrink-0 ${className}`, geminiGradId)
    : null
  if (builtIn) return builtIn

  const initial = ((label ?? serviceId ?? '?').trim().charAt(0) || '?').toUpperCase()
  return (
    <span
      aria-hidden="true"
      className={`${dim.cls} rounded-[5px] bg-[var(--brand-soft)] text-[var(--brand-text)] border border-[var(--brand-line)] font-semibold inline-flex items-center justify-center shrink-0 leading-none ${className}`}
    >
      {initial}
    </span>
  )
}
