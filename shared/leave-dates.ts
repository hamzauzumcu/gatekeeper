// Pure date/duration helpers for leave requests, shared by the dashboard (calendar,
// totals) and the worker (MCP who_is_off), so both agree on which days a request
// covers. Dates are plain YYYY-MM-DD strings with UTC math to dodge DST/timezone.

// Parse a raw duration string into a number. Handles comma decimals ("2,5"),
// Turkish half-words ("buçuk"/"yarım" → +0.5), and free text with a number
// embedded ("5 hours" → 5, "1 buçuk saat" → 1.5). Returns null if no amount.
export function parseAmount(raw: string | null | undefined): number | null {
  if (!raw) return null
  const s = raw.toLowerCase().replace(',', '.')
  const half = /bu[çc]uk|yar[ıi]m|half/.test(s) ? 0.5 : 0
  const m = s.match(/\d+(?:\.\d+)?/)
  if (!m) return half || null
  return parseFloat(m[0]) + half
}

// Normalize a raw date to a YYYY-MM-DD key, or null if it isn't a plain ISO date.
export function isoDay(raw: string | null | undefined): string | null {
  const m = (raw ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

function toUTC(day: string): number {
  const [y, m, d] = day.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

// A YYYY-MM-DD key n days after `day` (n may be negative).
export function addDays(day: string, n: number): string {
  const dt = new Date(toUTC(day) + n * 86400000)
  const y = dt.getUTCFullYear()
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const da = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${mo}-${da}`
}

// Whole days from a to b (b - a); negative if b precedes a.
export function daysBetween(a: string, b: string): number {
  return Math.round((toUTC(b) - toUTC(a)) / 86400000)
}

// Weekday of an ISO day as 0=Monday … 6=Sunday.
export function weekdayMon(day: string): number {
  return (new Date(toUTC(day)).getUTCDay() + 6) % 7
}

// The calendar span a leave occupies. Prefer an explicit end_date; otherwise
// derive the end from working_days so a "30.03.2026 · 3 days" request with no
// (or a same-as-start) end_date still spans three cells. Returns null if the
// start date isn't a usable ISO date.
export function leaveSpan(
  r: { start_date: string | null; end_date: string | null; working_days: string | null },
): { start: string; end: string; days: number } | null {
  const start = isoDay(r.start_date)
  if (!start) return null
  const end = isoDay(r.end_date)
  if (end && daysBetween(start, end) > 0) {
    return { start, end, days: daysBetween(start, end) + 1 }
  }
  const dur = parseAmount(r.working_days)
  const span = Math.max(1, Math.ceil(dur ?? 1))
  return { start, end: addDays(start, span - 1), days: span }
}
