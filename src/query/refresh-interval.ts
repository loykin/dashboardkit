const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 }
const MAX_INTERVAL_MS = 24 * UNIT_MS['h']!

/** Milliseconds of an auto-refresh interval such as "30s", or null if it is off or invalid. */
export function parseRefreshInterval(text: string | undefined): number | null {
  const match = /^(\d+)([smh])$/.exec(text ?? '')
  if (!match) return null
  const ms = Number(match[1]) * UNIT_MS[match[2]!]!
  return ms > 0 && ms <= MAX_INTERVAL_MS ? ms : null
}
