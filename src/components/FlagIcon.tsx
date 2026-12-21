import { Fragment, type ReactNode } from 'react'
import {
  inferCountryCodeFromText,
  normalizeIsoCountryCode,
  tokenizeFlagRuns
} from '../utils/countryFlags'

export interface FlagIconProps {
  code?: string | null
  size?: 'xs' | 'sm' | 'md'
  className?: string
}

const SIZE_CLASSES: Record<NonNullable<FlagIconProps['size']>, string> = {
  xs: 'w-[14px] h-[10.5px]',
  sm: 'w-[16px] h-[12px]',
  md: 'w-[20px] h-[15px]'
}

function renderFlagArtwork(code: string): ReactNode {
  switch (code) {
    case 'HK':
      return (
        <>
          <rect width="24" height="18" fill="#DE2910" />
          <g fill="#FFFFFF" transform="translate(12 9)">
            <circle r="1.4" cy="-3.3" />
            <circle r="1.4" cx="3.1" cy="-1.0" />
            <circle r="1.4" cx="1.9" cy="2.7" />
            <circle r="1.4" cx="-1.9" cy="2.7" />
            <circle r="1.4" cx="-3.1" cy="-1.0" />
            <circle r="1.3" fill="#DE2910" />
          </g>
        </>
      )
    case 'MO':
      return (
        <>
          <rect width="24" height="18" fill="#00785E" />
          <circle cx="12" cy="9.5" r="3.4" fill="#FFFFFF" />
          <path d="M8.4 12.2h7.2" stroke="#FFFFFF" strokeWidth="1" />
          <circle cx="12" cy="4.2" r="0.9" fill="#FFDE00" />
        </>
      )
    case 'TW':
      return (
        <>
          <rect width="24" height="18" fill="#FE0000" />
          <rect width="12" height="9" fill="#000095" />
          <circle cx="6" cy="4.5" r="2.2" fill="#FFFFFF" />
        </>
      )
    case 'CN':
      return (
        <>
          <rect width="24" height="18" fill="#DE2910" />
          <polygon points="4.5,2.6 5.2,4.7 7.4,4.7 5.6,6 6.3,8.1 4.5,6.8 2.7,8.1 3.4,6 1.6,4.7 3.8,4.7" fill="#FFDE00" />
          <circle cx="9.2" cy="2.8" r="0.6" fill="#FFDE00" />
          <circle cx="10.8" cy="4.4" r="0.6" fill="#FFDE00" />
          <circle cx="10.8" cy="6.6" r="0.6" fill="#FFDE00" />
          <circle cx="9.2" cy="8.1" r="0.6" fill="#FFDE00" />
        </>
      )
    case 'SG':
      return (
        <>
          <rect width="24" height="9" fill="#EF3340" />
          <rect y="9" width="24" height="9" fill="#FFFFFF" />
          <circle cx="6.2" cy="4.5" r="2.8" fill="#FFFFFF" />
          <circle cx="7.4" cy="4.5" r="2.35" fill="#EF3340" />
          <circle cx="8.2" cy="3.1" r="0.55" fill="#FFFFFF" />
          <circle cx="9.8" cy="3.8" r="0.55" fill="#FFFFFF" />
          <circle cx="9.4" cy="5.6" r="0.55" fill="#FFFFFF" />
          <circle cx="7.7" cy="5.9" r="0.55" fill="#FFFFFF" />
        </>
      )
    case 'JP':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <circle cx="12" cy="9" r="4.6" fill="#BC002D" />
        </>
      )
    case 'KR':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <circle cx="12" cy="9" r="4.1" fill="#CD2E3A" />
          <path d="M7.9 9a4.1 4.1 0 0 0 8.2 0 2.05 2.05 0 0 0-4.1 0 2.05 2.05 0 0 1-4.1 0z" fill="#0047A0" />
          <path d="M4 4.2l2.4-1.6M4.8 5.4l2.4-1.6M17.6 14.4l2.4-1.6M16.8 13.2l2.4-1.6" stroke="#111827" strokeWidth="1" />
        </>
      )
    case 'US':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <path d="M0 0h24v2H0zM0 4h24v2H0zM0 8h24v2H0zM0 12h24v2H0zM0 16h24v2H0z" fill="#B22234" />
          <rect width="11" height="10" fill="#3C3B6E" />
          <g fill="#FFFFFF">
            <circle cx="2.3" cy="2.2" r="0.6" />
            <circle cx="5.5" cy="2.2" r="0.6" />
            <circle cx="8.7" cy="2.2" r="0.6" />
            <circle cx="3.9" cy="4.8" r="0.6" />
            <circle cx="7.1" cy="4.8" r="0.6" />
            <circle cx="2.3" cy="7.4" r="0.6" />
            <circle cx="5.5" cy="7.4" r="0.6" />
            <circle cx="8.7" cy="7.4" r="0.6" />
          </g>
        </>
      )
    case 'GB':
      return (
        <>
          <rect width="24" height="18" fill="#012169" />
          <path d="M0 0l24 18M24 0L0 18" stroke="#FFFFFF" strokeWidth="3.2" />
          <path d="M0 0l24 18M24 0L0 18" stroke="#C8102E" strokeWidth="1.5" />
          <path d="M12 0v18M0 9h24" stroke="#FFFFFF" strokeWidth="5" />
          <path d="M12 0v18M0 9h24" stroke="#C8102E" strokeWidth="3" />
        </>
      )
    case 'CA':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <rect width="5.8" height="18" fill="#FF0000" />
          <rect x="18.2" width="5.8" height="18" fill="#FF0000" />
          <path d="M12 4l1.1 2.5 2.4-.5-1.1 2.1 2 1.2-2.2.8.3 1.9h-1.8v2.2h-1.4V12H9.5l.3-1.9-2.2-.8 2-1.2-1.1-2.1 2.4.5z" fill="#FF0000" />
        </>
      )
    case 'DE':
      return (
        <>
          <rect width="24" height="6" fill="#111111" />
          <rect y="6" width="24" height="6" fill="#DD0000" />
          <rect y="12" width="24" height="6" fill="#FFCE00" />
        </>
      )
    case 'FR':
      return (
        <>
          <rect width="8" height="18" fill="#0055A4" />
          <rect x="8" width="8" height="18" fill="#FFFFFF" />
          <rect x="16" width="8" height="18" fill="#EF4135" />
        </>
      )
    case 'NL':
      return (
        <>
          <rect width="24" height="6" fill="#AE1C28" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#21468B" />
        </>
      )
    case 'RU':
      return (
        <>
          <rect width="24" height="6" fill="#FFFFFF" />
          <rect y="6" width="24" height="6" fill="#0039A6" />
          <rect y="12" width="24" height="6" fill="#D52B1E" />
        </>
      )
    case 'IT':
      return (
        <>
          <rect width="8" height="18" fill="#009246" />
          <rect x="8" width="8" height="18" fill="#FFFFFF" />
          <rect x="16" width="8" height="18" fill="#CE2B37" />
        </>
      )
    case 'IE':
      return (
        <>
          <rect width="8" height="18" fill="#169B62" />
          <rect x="8" width="8" height="18" fill="#FFFFFF" />
          <rect x="16" width="8" height="18" fill="#FF883E" />
        </>
      )
    case 'BE':
      return (
        <>
          <rect width="8" height="18" fill="#111111" />
          <rect x="8" width="8" height="18" fill="#FDDA24" />
          <rect x="16" width="8" height="18" fill="#EF3340" />
        </>
      )
    case 'RO':
      return (
        <>
          <rect width="8" height="18" fill="#002B7F" />
          <rect x="8" width="8" height="18" fill="#FCD116" />
          <rect x="16" width="8" height="18" fill="#CE1126" />
        </>
      )
    case 'LU':
      return (
        <>
          <rect width="24" height="6" fill="#ED2939" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#00A1DE" />
        </>
      )
    case 'AT':
      return (
        <>
          <rect width="24" height="6" fill="#ED2939" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#ED2939" />
        </>
      )
    case 'HU':
      return (
        <>
          <rect width="24" height="6" fill="#CD2A3E" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#436F4D" />
        </>
      )
    case 'UA':
      return (
        <>
          <rect width="24" height="9" fill="#005BBB" />
          <rect y="9" width="24" height="9" fill="#FFD500" />
        </>
      )
    case 'PL':
      return (
        <>
          <rect width="24" height="9" fill="#FFFFFF" />
          <rect y="9" width="24" height="9" fill="#DC143C" />
        </>
      )
    case 'ID':
      return (
        <>
          <rect width="24" height="9" fill="#CE1126" />
          <rect y="9" width="24" height="9" fill="#FFFFFF" />
        </>
      )
    case 'ES':
      return (
        <>
          <rect width="24" height="4.5" fill="#AA151B" />
          <rect y="4.5" width="24" height="9" fill="#F1BF00" />
          <rect y="13.5" width="24" height="4.5" fill="#AA151B" />
        </>
      )
    case 'PT':
      return (
        <>
          <rect width="9" height="18" fill="#006600" />
          <rect x="9" width="15" height="18" fill="#FF0000" />
          <circle cx="9" cy="9" r="3" fill="#FFCC00" />
        </>
      )
    case 'IN':
      return (
        <>
          <rect width="24" height="6" fill="#FF9933" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#138808" />
          <circle cx="12" cy="9" r="1.9" fill="none" stroke="#000080" strokeWidth="0.9" />
        </>
      )
    case 'CH':
      return (
        <>
          <rect width="24" height="18" fill="#FF0000" />
          <rect x="10.2" y="3.5" width="3.6" height="11" fill="#FFFFFF" />
          <rect x="6.5" y="7.2" width="11" height="3.6" fill="#FFFFFF" />
        </>
      )
    case 'SE':
      return (
        <>
          <rect width="24" height="18" fill="#006AA7" />
          <rect x="7" width="3.2" height="18" fill="#FECC00" />
          <rect y="7.4" width="24" height="3.2" fill="#FECC00" />
        </>
      )
    case 'FI':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <rect x="7" width="3.5" height="18" fill="#003580" />
          <rect y="7.25" width="24" height="3.5" fill="#003580" />
        </>
      )
    case 'DK':
      return (
        <>
          <rect width="24" height="18" fill="#C60C30" />
          <rect x="7" width="2.8" height="18" fill="#FFFFFF" />
          <rect y="7.6" width="24" height="2.8" fill="#FFFFFF" />
        </>
      )
    case 'NO':
      return (
        <>
          <rect width="24" height="18" fill="#BA0C2F" />
          <path d="M8.5 0v18M0 9h24" stroke="#FFFFFF" strokeWidth="4.2" />
          <path d="M8.5 0v18M0 9h24" stroke="#00205B" strokeWidth="2.1" />
        </>
      )
    case 'IS':
      return (
        <>
          <rect width="24" height="18" fill="#02529C" />
          <path d="M8.5 0v18M0 9h24" stroke="#FFFFFF" strokeWidth="4.2" />
          <path d="M8.5 0v18M0 9h24" stroke="#DC1E35" strokeWidth="2.1" />
        </>
      )
    case 'AU':
    case 'NZ':
      return (
        <>
          <rect width="24" height="18" fill="#012169" />
          <path d="M0 0l12 9M12 0L0 9" stroke="#FFFFFF" strokeWidth="1.8" />
          <path d="M6 0v9M0 4.5h12" stroke="#FFFFFF" strokeWidth="2.6" />
          <path d="M6 0v9M0 4.5h12" stroke="#C8102E" strokeWidth="1.4" />
          <circle cx="17.5" cy="5" r="1" fill={code === 'NZ' ? '#C8102E' : '#FFFFFF'} />
          <circle cx="20.5" cy="8.5" r="0.9" fill={code === 'NZ' ? '#C8102E' : '#FFFFFF'} />
          <circle cx="18" cy="13" r="1" fill={code === 'NZ' ? '#C8102E' : '#FFFFFF'} />
          <circle cx="6" cy="13.2" r="1.4" fill="#FFFFFF" />
        </>
      )
    case 'BR':
      return (
        <>
          <rect width="24" height="18" fill="#009739" />
          <polygon points="12,2.5 21.5,9 12,15.5 2.5,9" fill="#FEDD00" />
          <circle cx="12" cy="9" r="3.4" fill="#012169" />
        </>
      )
    case 'AR':
      return (
        <>
          <rect width="24" height="6" fill="#74ACDF" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#74ACDF" />
          <circle cx="12" cy="9" r="1.8" fill="#F6B40E" />
        </>
      )
    case 'CL':
      return (
        <>
          <rect width="24" height="9" fill="#FFFFFF" />
          <rect y="9" width="24" height="9" fill="#D52B1E" />
          <rect width="9" height="9" fill="#0039A6" />
          <polygon points="4.5,2 5.2,4.1 7.4,4.1 5.6,5.3 6.3,7.3 4.5,6.1 2.7,7.3 3.4,5.3 1.6,4.1 3.8,4.1" fill="#FFFFFF" />
        </>
      )
    case 'MX':
      return (
        <>
          <rect width="8" height="18" fill="#006847" />
          <rect x="8" width="8" height="18" fill="#FFFFFF" />
          <rect x="16" width="8" height="18" fill="#CE1126" />
          <circle cx="12" cy="9" r="1.7" fill="#8B5A2B" />
        </>
      )
    case 'TR':
      return (
        <>
          <rect width="24" height="18" fill="#E30A17" />
          <circle cx="10" cy="9" r="4.1" fill="#FFFFFF" />
          <circle cx="11.2" cy="9" r="3.3" fill="#E30A17" />
          <polygon points="15.2,9 17.5,8.2 16.2,10.2 16.2,7.8 17.5,9.8" fill="#FFFFFF" />
        </>
      )
    case 'MY':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <path d="M0 0h24v2H0zM0 4h24v2H0zM0 8h24v2H0zM0 12h24v2H0zM0 16h24v2H0z" fill="#CC0001" />
          <rect width="12" height="10" fill="#010066" />
          <circle cx="5.2" cy="5" r="2.7" fill="#FFCC00" />
          <circle cx="6.2" cy="5" r="2.2" fill="#010066" />
          <circle cx="8.6" cy="5" r="1.2" fill="#FFCC00" />
        </>
      )
    case 'TH':
      return (
        <>
          <rect width="24" height="18" fill="#A51931" />
          <rect y="3" width="24" height="12" fill="#F4F5F8" />
          <rect y="6" width="24" height="6" fill="#2D2A4A" />
        </>
      )
    case 'VN':
      return (
        <>
          <rect width="24" height="18" fill="#DA251D" />
          <polygon points="12,3.5 13.5,8.1 18.3,8.1 14.4,10.9 15.9,15.4 12,12.6 8.1,15.4 9.6,10.9 5.7,8.1 10.5,8.1" fill="#FFFF00" />
        </>
      )
    case 'PH':
      return (
        <>
          <rect width="24" height="9" fill="#0038A8" />
          <rect y="9" width="24" height="9" fill="#CE1126" />
          <polygon points="0,0 10.5,9 0,18" fill="#FFFFFF" />
          <circle cx="3.6" cy="9" r="1.7" fill="#FCD116" />
        </>
      )
    case 'IL':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <rect y="2" width="24" height="2.4" fill="#0038B8" />
          <rect y="13.6" width="24" height="2.4" fill="#0038B8" />
          <polygon points="12,5.4 15.2,10.8 8.8,10.8" fill="none" stroke="#0038B8" strokeWidth="1" />
          <polygon points="12,12.6 15.2,7.2 8.8,7.2" fill="none" stroke="#0038B8" strokeWidth="1" />
        </>
      )
    case 'AE':
      return (
        <>
          <rect width="24" height="6" fill="#00732F" />
          <rect y="6" width="24" height="6" fill="#FFFFFF" />
          <rect y="12" width="24" height="6" fill="#111111" />
          <rect width="6" height="18" fill="#FF0000" />
        </>
      )
    case 'ZA':
      return (
        <>
          <rect width="24" height="9" fill="#E03C31" />
          <rect y="9" width="24" height="9" fill="#001489" />
          <path d="M0 0l10 9-10 9" fill="#111111" stroke="#FFB81C" strokeWidth="1.6" />
          <path d="M0 0l10 9h14M0 18l10-9" fill="none" stroke="#007749" strokeWidth="2.8" />
        </>
      )
    case 'CZ':
      return (
        <>
          <rect width="24" height="9" fill="#FFFFFF" />
          <rect y="9" width="24" height="9" fill="#D7141A" />
          <polygon points="0,0 12,9 0,18" fill="#11457E" />
        </>
      )
    case 'GR':
      return (
        <>
          <rect width="24" height="18" fill="#FFFFFF" />
          <path d="M0 0h24v2H0zM0 4h24v2H0zM0 8h24v2H0zM0 12h24v2H0zM0 16h24v2H0z" fill="#0D5EAF" />
          <rect width="10" height="10" fill="#0D5EAF" />
          <path d="M5 0v10M0 5h10" stroke="#FFFFFF" strokeWidth="2" />
        </>
      )
    default: {
      // Deterministic path-only geometric badge fallback for rare ISO-3166 codes (zero <text> nodes)
      const h1 = ((code.charCodeAt(0) - 65) * 37 + (code.charCodeAt(1) - 65) * 17) % 360
      const h2 = (h1 + 140) % 360
      return (
        <>
          <rect width="24" height="6" fill={`hsl(${h1}, 62%, 44%)`} />
          <rect y="6" width="24" height="6" fill="#F4F4F5" />
          <rect y="12" width="24" height="6" fill={`hsl(${h2}, 58%, 38%)`} />
          <circle cx="12" cy="9" r="2.6" fill={`hsl(${h1}, 62%, 44%)`} opacity="0.88" />
        </>
      )
    }
  }
}

/**
 * Pure offline SVG flag icon (aria-hidden, zero <text>/<title> children so button
 * textContent and ARIA accessible names are never altered).
 */
export function FlagIcon({ code, size = 'sm', className = '' }: FlagIconProps) {
  const iso = normalizeIsoCountryCode(code)
  const sizeCls = SIZE_CLASSES[size]
  if (!iso) {
    return (
      <svg
        viewBox="0 0 24 18"
        aria-hidden="true"
        className={`inline-block shrink-0 rounded-[2px] border border-black/10 dark:border-white/15 align-[-1px] ${sizeCls} ${className}`}
      >
        <rect width="24" height="18" fill="var(--surface-2)" />
        <circle cx="12" cy="9" r="5.5" fill="none" stroke="var(--muted)" strokeWidth="1.2" />
        <ellipse cx="12" cy="9" rx="2.6" ry="5.5" fill="none" stroke="var(--muted)" strokeWidth="1" />
        <path d="M6.5 9h11" stroke="var(--muted)" strokeWidth="1" />
      </svg>
    )
  }

  return (
    <svg
      viewBox="0 0 24 18"
      aria-hidden="true"
      data-flag-code={iso}
      className={`inline-block shrink-0 rounded-[2px] ring-1 ring-inset ring-black/12 dark:ring-white/18 align-[-1px] ${sizeCls} ${className}`}
    >
      {renderFlagArtwork(iso)}
    </svg>
  )
}

export interface FlagTextProps {
  text: string
  inferMissingFlag?: boolean
  size?: FlagIconProps['size']
  className?: string
}

/**
 * Converts Unicode Regional Indicator flag emojis to offline SVG FlagIcons in-place,
 * and optionally prepends an inferred SVG flag when no emoji flag is present.
 */
export function FlagText({
  text,
  inferMissingFlag = false,
  size = 'sm',
  className = ''
}: FlagTextProps) {
  if (!text) return null
  const tokens = tokenizeFlagRuns(text)
  const hasFlagToken = tokens.some((t) => t.type === 'flag')

  if (hasFlagToken) {
    const shouldTruncate = /\btruncate\b/.test(className)
    return (
      <span className={`inline-flex items-center gap-[3px] min-w-0 max-w-full ${className}`}>
        {tokens.map((tok, idx) =>
          tok.type === 'flag' ? (
            <FlagIcon key={`f-${idx}-${tok.code}`} code={tok.code} size={size} />
          ) : shouldTruncate ? (
            <span key={`t-${idx}`} className="truncate min-w-0">
              {tok.value}
            </span>
          ) : (
            <Fragment key={`t-${idx}`}>{tok.value}</Fragment>
          )
        )}
      </span>
    )
  }

  if (inferMissingFlag) {
    const inferred = inferCountryCodeFromText(text)
    if (inferred) {
      return (
        <span className={`inline-flex items-center gap-1 min-w-0 max-w-full ${className}`}>
          <FlagIcon code={inferred} size={size} />
          <span className="truncate">{text}</span>
        </span>
      )
    }
  }

  return className ? <span className={className}>{text}</span> : <>{text}</>
}
