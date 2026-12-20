export function formatBytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`
  if (n > 0) return `${Math.max(1, Math.round(n / 1e3))} KB`
  return '0'
}

export const formatCount = (n: number) => n.toLocaleString('en')

/** "Today", "Yesterday", "3 days ago", then a date. */
export function formatDay(iso: string | null, now = new Date()): string {
  if (!iso) return 'Never'
  const d = new Date(iso)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(now) - start(d)) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return `${days} days ago`
  return d.toLocaleDateString('en', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
}

/** A calendar date such as "28 Dec", for dates ahead (formatDay counts backwards). */
export function formatDate(iso: string, now = new Date()): string {
  const d = new Date(iso)
  return d.toLocaleDateString('en', { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
}

/** "14:02" for today, otherwise a day. */
export function formatWhen(iso: string | null, now = new Date()): string {
  if (!iso) return 'Never'
  const d = new Date(iso)
  if (formatDay(iso, now) === 'Today') return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return formatDay(iso, now)
}

export const KIND_LABEL = { movies: 'Films', shows: 'TV', music: 'Music' } as const
export const APP_LABEL = { halo: 'Halo', lmp: 'Last Music Player', subsonic: 'Subsonic apps', any: 'Any app' } as const

/** Last part of a path, either separator. */
export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p
