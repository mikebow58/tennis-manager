// lib/cron-schedule.js
//
// Pure date and schedule helpers for the cron test log (Dec 26, 2026).
// No database access and no imports, so every function here can be unit
// tested in plain Node.
//
// WHY THIS FILE EXISTS
//   1. The /admin/test-log page shows "what runs next" by reading the real
//      schedules out of vercel.json (passed in by the caller), so the page
//      can never drift from the actual cron registrations. Times are shown
//      in Mountain time AS THEY ACTUALLY FALL, which makes the known
//      MDT-vs-MST drift visible: in winter, "0 14 * * *" is 7:00am, not 8:00am.
//   2. The Check C verification in lib/test-guide.js needs a CORRECT
//      "Mountain wall-clock time -> instant" conversion. daily-8am's own
//      Check C parses a Mountain start_time as UTC (known issue, Oct 30,
//      2026), so the guide must not reuse that logic. mountainWallToDate()
//      handles DST correctly via Intl.
//
// SUPPORTED CRON SYNTAX
//   Only the simple five-field shape used in vercel.json today:
//   "<minute> <hour> * * <day-of-week or *>". Anything else is skipped by
//   parseSimpleCron() (returns null) rather than guessed at.

/**
 * Adds whole days to a 'YYYY-MM-DD' string and returns a 'YYYY-MM-DD' string.
 * Anchored at noon UTC so no timezone rollover can shift the calendar day.
 */
export function addDaysStr(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// Offset of America/Denver from UTC, in milliseconds, at the given instant
// (negative: -7h in MST, -6h in MDT).
function mountainOffsetMs(utcMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs))
  const get = (type) => Number(parts.find((p) => p.type === type).value)
  const wallAsUtc = Date.UTC(
    get('year'), get('month') - 1, get('day'),
    get('hour'), get('minute'), get('second')
  )
  // The formatted wall time has no milliseconds, so compare against the
  // instant truncated to whole seconds.
  return wallAsUtc - Math.floor(utcMs / 1000) * 1000
}

/**
 * Converts a Mountain wall-clock date and time (e.g. '2026-12-28', '08:00:00')
 * to the real instant it denotes. Correct in both MST and MDT, including on
 * the days the clocks change.
 *
 * @param {string} dateStr 'YYYY-MM-DD'
 * @param {string} timeStr 'HH:MM' or 'HH:MM:SS'
 * @returns {Date}
 */
export function mountainWallToDate(dateStr, timeStr) {
  const [y, mo, d] = dateStr.split('-').map(Number)
  const [hh, mm] = timeStr.split(':').map(Number)
  const wallAsUtc = Date.UTC(y, mo - 1, d, hh, mm || 0)
  const firstGuess = wallAsUtc - mountainOffsetMs(wallAsUtc)
  // Second pass: the offset at the first guess is the authoritative one
  // (matters only within a few hours of a DST change).
  return new Date(wallAsUtc - mountainOffsetMs(firstGuess))
}

/**
 * Parses "<minute> <hour> * * <dow|*>" into numbers, or null if the
 * expression uses anything fancier.
 */
export function parseSimpleCron(expr) {
  const fields = String(expr).trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [minute, hour, dom, month, dow] = fields
  if (dom !== '*' || month !== '*') return null
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return null
  if (dow !== '*' && !/^[0-7]$/.test(dow)) return null
  return {
    minute: Number(minute),
    hour: Number(hour),
    dow: dow === '*' ? null : Number(dow) % 7, // 7 is also Sunday
  }
}

/**
 * First UTC instant strictly after `after` that matches the expression,
 * or null if the expression is unsupported.
 */
export function nextOccurrence(expr, after) {
  const parsed = parseSimpleCron(expr)
  if (!parsed) return null
  for (let i = 0; i < 9; i++) {
    const candidate = new Date(Date.UTC(
      after.getUTCFullYear(),
      after.getUTCMonth(),
      after.getUTCDate() + i,
      parsed.hour,
      parsed.minute
    ))
    if (candidate.getTime() <= after.getTime()) continue
    if (parsed.dow !== null && candidate.getUTCDay() !== parsed.dow) continue
    return candidate
  }
  return null
}

/**
 * The next `count` scheduled runs across all registrations, soonest first.
 * A route registered several times (waitlist-checkpoint) appears once per
 * registration occurrence.
 *
 * @param {Array<{path: string, schedule: string}>} crons vercel.json "crons"
 * @param {Date} now
 * @param {number} count
 * @returns {Array<{name: string, at: Date}>}
 */
export function getUpcomingRuns(crons, now, count = 8) {
  const runs = []
  for (const cron of crons ?? []) {
    const name = String(cron.path).replace('/api/cron/', '')
    let cursor = now
    for (let i = 0; i < 3; i++) {
      const next = nextOccurrence(cron.schedule, cursor)
      if (!next) break
      runs.push({ name, at: next })
      cursor = next
    }
  }
  runs.sort((a, b) => a.at.getTime() - b.at.getTime())
  return runs.slice(0, count)
}

/** "Sun, Dec 27, 7:00 AM MST" — the actual Mountain clock time of an instant. */
export function formatMountain(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date)
}