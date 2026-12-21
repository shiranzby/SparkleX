export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let v = bytes
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx += 1
  }
  const fixed = v >= 100 || idx === 0 ? 0 : v >= 10 ? 1 : 2
  return `${v.toFixed(fixed)} ${units[idx]}`
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s'
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let idx = 0
  let v = bps
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx += 1
  }
  const fixed = v >= 100 || idx === 0 ? 0 : 1
  return `${v.toFixed(fixed)} ${units[idx]}`
}

export function formatQuotaGigabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0G'
  const gb = bytes / (1024 * 1024 * 1024)
  return `${gb >= 100 ? gb.toFixed(0) : gb.toFixed(1)}G`
}

export function formatMemoryMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatUptime(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return '0 分钟'
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  const s = secs % 60
  if (h > 0) return `${h} 小时 ${m} 分钟`
  if (m > 0) return `${m} 分钟 ${s} 秒`
  return `${s} 秒`
}
