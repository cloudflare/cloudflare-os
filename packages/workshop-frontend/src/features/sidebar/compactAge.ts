/**
 * A row's age in the harness sidebars' form: "now", "7m", "3h", "5d", "6w", "2y". Coarse on
 * purpose: it tells how stale a chat is at a glance, not when it happened.
 */
export const compactAge = (date: Date, now = Date.now()): string => {
  const minutes = Math.floor(Math.max(0, now - date.getTime()) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  if (days < 365) return `${Math.floor(days / 7)}w`
  return `${Math.floor(days / 365)}y`
}
