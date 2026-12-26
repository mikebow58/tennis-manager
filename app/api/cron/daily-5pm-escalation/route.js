/**
 * daily-5pm-escalation — Vercel Cron Job
 *
 * Scheduled: 17:00 MDT daily (23:00 UTC, "0 23 * * *" in vercel.json).
 * Admin-adjustable via admin_settings.escalation_time, but the Vercel
 * schedule is hardcoded — changing the setting does not automatically
 * reschedule the cron. The setting controls the email copy only in V2.
 *
 * PURPOSE:
 * Read-only check (see the waitlist-expiry note below for one addition).
 * For every closed, non-cancelled session scheduled for tomorrow that is
 * still short (has tentative players), sends the organizer an escalation
 * notice with full context and a recommendation to begin manual outreach
 * before the 6pm automated broadcast window closes.
 *
 * No player notifications. Organizer-only email.
 *
 * REVISION (Dec 26, 2026 -- cron test log):
 *   CHANGE: the handler is now wrapped with withCronLog() (lib/cron-log.js),
 *   which records every authorized run in public.cron_run_log for the
 *   /admin/test-log page. The body of the handler is UNCHANGED. Only the
 *   function name and the export changed: `export async function GET` became
 *   `async function handleDaily5pmEscalation` plus `export const GET =
 *   withCronLog('daily-5pm-escalation', handleDaily5pmEscalation)`.
 *   The wrapper never alters the response, never logs unauthorized calls,
 *   and cannot make this cron fail if logging fails.
 *   NOTE: this cron returns its result under the key `outcome` (singular),
 *   unlike daily-8am and daily-10am which use `outcomes`. The guide in
 *   lib/test-guide.js reads the singular key.
 *   TESTING NOTE: there is no de-duplication, so every manual run emails the
 *   organizer again for each short session.
 *
 * REVISION (Oct 30, 2026 — split-location day sweep):
 *   SYMPTOM: the escalation notice's session line named the session's venue
 *   (falling back to the literal text "TBD") even on a split-location day,
 *   where nobody — including the organizer — knows which venue a player
 *   will be at until court assignment is approved/sent.
 *   ROOT CAUSE: venue was read straight off the session record
 *   (session.locations.name), a per-session guess made before assignment.
 *   FIX: venue now comes from getVenueForEmail(session.id)
 *   (lib/day-capacity.js), which returns null on split days and on any
 *   query error; sendEscalationNotice drops the venue from the session line
 *   when null. The `locations ( name )` join is dropped and the
 *   '?? "TBD"' fallback is removed on purpose.
 *   KNOWN CONSEQUENCE, NOT CHANGED: this cron still sends one notice per
 *   short session record. On a split day where BOTH sibling sessions are
 *   short, the organizer now receives two notices with the same subject and
 *   no venue to tell them apart (the date, time and roster counts in the
 *   body still differ). Combining them into one per-day notice is a design
 *   change, flagged for the split-day review.
 *
 * THIS REVISION (Sept 2026 session — waitlist-expiry redesign): this cron
 * now also calls checkAllExpiredWaitlists() (lib/sub-requests.js) once, at
 * the very start of the run, before the escalation-email logic below. This
 * is the final backstop for the waitlist-expiry redesign — see that
 * function's own header for the full design. It is silent to the
 * organizer (checkAllExpiredWaitlists only emails players via
 * broadcastToAllAvailable), so this cron's own escalation email is
 * unaffected in tone or trigger condition. Running it first means that if
 * it does expire and expand a stale waitlist broadcast for a session this
 * cron is about to check, the escalation email's own "current sub request
 * status" field below correctly reflects the fresh all_available/
 * late_cancellation request rather than a stale closed waitlist one. This
 * is the only DB-writing side effect this cron now has; the escalation
 * check itself remains read-only exactly as before.
 *
 * DECISION TREE (Phase 1 Section 4.7):
 *   1. Query sessions WHERE session_date = tomorrow AND status = 'closed'
 *      AND cancelled_at IS NULL, in a sent week.
 *   2. For each: is it short?
 *      COUNT(availability WHERE court_assignment_status = 'tentative') > 0
 *   3. If short: fetch sub request status and last cancellation time.
 *      Send escalation notice to organizer.
 *   4. If not short: no action.
 *
 * FIX (Sept 3 session — found live during the two-week cron load test):
 * subsNeeded was computed as (4 - (tentativeCount % 4)) % 4 || 4 — using
 * ONLY the tentative count. That formula is correct only when
 * confirmedCount is already a clean multiple of 4, which was always true
 * before any sub-request claim existed (Procedure 1 always produces
 * complete courts of 4 plus a single incomplete remainder). It breaks the
 * moment a sub-request respondent is promoted straight to 'confirmed'
 * (Phase 3 Group 3) without a full Procedure 2 rebalance — confirmedCount
 * is then no longer guaranteed to be a multiple of 4 on its own. Confirmed
 * live: session 72 at 18 signed up (16 confirmed + 2 tentative) received
 * one successful sub-request claim, becoming 19 signed up (17 confirmed +
 * 2 tentative). The old formula reported subsNeeded=2 (from tentativeCount
 * alone); the correct value is 1 (19 needs 1 more to reach 20), matching
 * the session detail page's own totalSignedUp-based calculation. This is
 * the same broken invariant behind two prior fixes this test: the Aug 30
 * dashboard "stale N short after partial fill" bug (app/page.js) and the
 * Sept 2 daily-10am-fillin-expansion confirmed-count-only fullness check —
 * same root cause, third file, first time this cron's version of it was
 * actually exercised live (this test had not previously had a partial
 * claim happen before this cron's own tomorrow-session check ran). The
 * standalone waitlist-expiry.js cron (retired, see lib/sub-requests.js)
 * had the exact same bug in its own subsNeeded calculation — the fourth
 * occurrence of this pattern, fixed as part of that retirement rather
 * than separately.
 *
 * Fixed by deriving subsNeeded from totalSignedUp (confirmedCount +
 * tentativeCount) % 4, not tentativeCount alone. The `|| 4` fallback is
 * removed: it existed only to guard against tentativeCount landing on an
 * exact multiple of 4 while still meaning "definitely short," which was a
 * "should not occur" safety net under the old formula. Under the new
 * formula, totalSignedUp % 4 === 0 while tentativeCount > 0 is a real,
 * meaningful state (a claim brought the total to a clean multiple of 4,
 * but Procedure 2 hasn't rebalanced yet to promote the still-tentative
 * players) — the correct answer there is genuinely 0 more players needed,
 * not a forced 4. The email's own "still short" framing continues to
 * reflect the official post-close-short definition (tentativeCount > 0,
 * Phase 2 Section 5.4) regardless of subsNeeded's value.
 *
 * Tables read:  sessions, availability, sub_requests, weeks (via join),
 *               admin_settings
 * Tables written: sub_requests (indirectly, via checkAllExpiredWaitlists —
 *               see the waitlist-expiry note above)
 * Emails sent:  sendEscalationNotice — one per short session (organizer only)
 *
 * References:
 *   Phase 1 Cron Map — Section 4.7
 *   Phase 2 State Machines — Section 5.4 (post-close short definition)
 *   Automation Logic — Section 12.6 (escalation logic)
 *   Phase 3 Cross-Lifecycle — Group 3 (sub request outcomes → availability)
 *   lib/sub-requests.js — checkAllExpiredWaitlists (waitlist-expiry backstop)
 *   Oct 30, 2026 state handoff — split-location day governing rule
 *   lib/cron-log.js, lib/test-guide.js — cron test log (Dec 26, 2026)
 */

import { supabaseAdmin } from '@/lib/supabase-admin'
import { sendEscalationNotice } from '@/lib/email'
import { formatDeadlineTime } from '@/lib/utils'
import { getAdminEmail } from '@/lib/admin-settings'
import { checkAllExpiredWaitlists } from '@/lib/sub-requests'
import { getVenueForEmail } from '@/lib/day-capacity'
import { withCronLog } from '@/lib/cron-log'

async function handleDaily5pmEscalation(request) {
  const startTime = Date.now()
  console.log('[daily-5pm-escalation] Cron fired at', new Date().toISOString())

  // ------------------------------------------------------------------
  // Guard: verify request is from Vercel's cron scheduler.
  // ------------------------------------------------------------------
  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    console.warn('[daily-5pm-escalation] Unauthorised request — missing or invalid CRON_SECRET')
    return new Response('Unauthorised', { status: 401 })
  }

  // ------------------------------------------------------------------
  // Silent waitlist-expiry backstop. Runs first, before any
  // escalation-email logic, so that if it expires and expands a stale
  // waitlist broadcast, the per-session sub-request-status lookup further
  // down in this same run reflects the post-expansion state. Sends no
  // organizer email of its own — see lib/sub-requests.js header.
  // ------------------------------------------------------------------
  let waitlistExpiryOutcomes
  try {
    waitlistExpiryOutcomes = await checkAllExpiredWaitlists()
    console.log(
      '[daily-5pm-escalation] Waitlist-expiry backstop complete:',
      JSON.stringify(waitlistExpiryOutcomes)
    )
  } catch (err) {
    console.error('[daily-5pm-escalation] Waitlist-expiry backstop error:', err)
    waitlistExpiryOutcomes = { expired: 0, alreadyResolved: 0, errors: 1 }
  }

  // ------------------------------------------------------------------
  // Establish tomorrow's date in Mountain Time.
  // All session_date values are stored as 'YYYY-MM-DD' date strings.
  // ------------------------------------------------------------------
  const nowUtc = new Date()

  function toMountainDateStr(date) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Denver',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
  }

  const tomorrowDate = new Date(nowUtc)
  tomorrowDate.setUTCDate(nowUtc.getUTCDate() + 1)
  const tomorrowStr = toMountainDateStr(tomorrowDate)

  console.log('[daily-5pm-escalation] Checking sessions for tomorrow:', tomorrowStr)

  // ------------------------------------------------------------------
  // Fetch the court_assignment_deadline from admin_settings so we can
  // state the 8pm consequence accurately in the escalation email.
  // ------------------------------------------------------------------
  const { data: deadlineSetting } = await supabaseAdmin
    .from('admin_settings')
    .select('value')
    .eq('key', 'court_assignment_deadline')
    .maybeSingle()

  const rawDeadline = deadlineSetting?.value ?? '20:00'
  const deadlineLabel = formatDeadlineTime(rawDeadline)

  console.log(`[daily-5pm-escalation] Court assignment deadline: ${deadlineLabel}`)

  // ------------------------------------------------------------------
  // Query closed, non-cancelled sessions scheduled for tomorrow in a
  // sent week. Join weeks to filter by week status (only sessions in
  // active sent weeks matter). The venue is resolved per session below
  // via getVenueForEmail rather than joined here.
  // ------------------------------------------------------------------
  const { data: tomorrowSessions, error: sessionsError } = await supabaseAdmin
    .from('sessions')
    .select(`
      id,
      session_date,
      start_time,
      courts_available,
      weeks!inner ( status )
    `)
    .eq('session_date', tomorrowStr)
    .eq('status', 'closed')
    .is('cancelled_at', null)
    .eq('weeks.status', 'sent')

  if (sessionsError) {
    console.error('[daily-5pm-escalation] Error querying sessions:', sessionsError.message)
    return new Response(
      JSON.stringify({ status: 'error', message: sessionsError.message }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }

  console.log(`[daily-5pm-escalation] Found ${tomorrowSessions.length} closed session(s) for tomorrow.`)

  const adminEmail = await getAdminEmail()
  if (!adminEmail) {
    console.error('[daily-5pm-escalation] ADMIN_EMAIL not set — cannot send escalation notices')
  }

  let escalationsSent = 0

  for (const session of tomorrowSessions) {
    // ------------------------------------------------------------------
    // Check whether this session is short post-close.
    // Post-close short definition (Phase 2 Section 5.4):
    //   COUNT(availability WHERE court_assignment_status = 'tentative') > 0
    // ------------------------------------------------------------------
    const { data: tentativeRows, error: tentativeError } = await supabaseAdmin
      .from('availability')
      .select('id, cancelled_at')
      .eq('session_id', session.id)
      .eq('court_assignment_status', 'tentative')
      .eq('status', 'tentative') // must still be actively tentative, not cancelled

    if (tentativeError) {
      console.error(
        `[daily-5pm-escalation] Error fetching tentative players for session ${session.id}:`,
        tentativeError.message
      )
      continue
    }

    const tentativeCount = tentativeRows.length

    if (tentativeCount === 0) {
      console.log(`[daily-5pm-escalation] Session ${session.id} is not short — skipping.`)
      continue
    }

    // ------------------------------------------------------------------
    // Session is short. Fetch confirmed count for the roster summary.
    // ------------------------------------------------------------------
    const { count: confirmedCount, error: confirmedError } = await supabaseAdmin
      .from('availability')
      .select('id', { count: 'exact', head: true })
      .eq('session_id', session.id)
      .eq('status', 'confirmed')

    if (confirmedError) {
      console.error(
        `[daily-5pm-escalation] Error fetching confirmed count for session ${session.id}:`,
        confirmedError.message
      )
      continue
    }

    // ------------------------------------------------------------------
    // Number of players needed: players to complete the incomplete
    // court(s).
    //
    // FIX (Sept 3): derived from totalSignedUp (confirmed + tentative)
    // % 4, NOT tentativeCount alone. See file header for full explanation
    // of why the old tentative-only formula breaks once a sub-request
    // claim promotes a respondent straight to 'confirmed' without a full
    // Procedure 2 rebalance. No `|| 4` fallback — totalSignedUp % 4 === 0
    // here is a real, meaningful "0 more needed" state, not a case that
    // should never occur.
    // ------------------------------------------------------------------
    const totalSignedUp = (confirmedCount ?? 0) + tentativeCount
    const subsNeeded = (4 - (totalSignedUp % 4)) % 4

    // ------------------------------------------------------------------
    // Fetch the most recent sub request for this session to report its
    // status to the organizer. If the waitlist-expiry backstop above
    // expired and expanded a stale broadcast for this session, this
    // query will already reflect the fresh all_available/late_cancellation
    // request rather than the closed waitlist one.
    // ------------------------------------------------------------------
    const { data: latestSubRequest } = await supabaseAdmin
      .from('sub_requests')
      .select('id, status, sent_at')
      .eq('session_id', session.id)
      .order('sent_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    const subRequestStatus = latestSubRequest?.status ?? null

    // ------------------------------------------------------------------
    // Fetch the most recent post-close cancellation timestamp for this
    // session. Gives the organizer context on how long ago things went
    // short. Filter to cancelled records only (status = 'cancelled').
    // ------------------------------------------------------------------
    const { data: lastCancellation } = await supabaseAdmin
      .from('availability')
      .select('cancelled_at')
      .eq('session_id', session.id)
      .eq('status', 'cancelled')
      .not('cancelled_at', 'is', null)
      .order('cancelled_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    const lastCancelledAt = lastCancellation?.cancelled_at ?? null

    // ------------------------------------------------------------------
    // Format session details for the email.
    // ------------------------------------------------------------------
    const sessionDate = new Date(session.session_date + 'T12:00:00Z')
    const sessionDateLabel = sessionDate.toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
    })

    const startTimeLabel = session.start_time
      ? new Date(`1970-01-01T${session.start_time}Z`).toLocaleTimeString('en-US', {
          hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC',
        })
      : 'TBD'

    // Oct 30: null on split-location days or lookup error — the notice
    // drops the venue from its session line. No 'TBD' fallback on purpose.
    const { locationName } = await getVenueForEmail(session.id)

    console.log(
      `[daily-5pm-escalation] Session ${session.id} (${sessionDateLabel}) is short: ` +
      `confirmed=${confirmedCount} tentative=${tentativeCount} totalSignedUp=${totalSignedUp} ` +
      `subsNeeded=${subsNeeded} subRequestStatus=${subRequestStatus ?? 'none'}`
    )

    // ------------------------------------------------------------------
    // Send escalation notice to organizer.
    // ------------------------------------------------------------------
    if (adminEmail) {
      const sent = await sendEscalationNotice({
        adminEmail,
        sessionDateLabel,
        locationName,
        startTime: startTimeLabel,
        confirmedCount: confirmedCount ?? 0,
        tentativeCount,
        subsNeeded,
        lastCancelledAt,
        subRequestStatus,
        deadlineLabel,
      })

      if (sent) {
        console.log(
          `[daily-5pm-escalation] Escalation notice sent for session ${session.id}.`
        )
        escalationsSent++
      } else {
        console.error(
          `[daily-5pm-escalation] Failed to send escalation notice for session ${session.id}.`
        )
      }
    }
  }

  const elapsed = Date.now() - startTime
  const outcome = {
    escalationsSent,
    sessionsChecked: tomorrowSessions.length,
    waitlistExpiry: waitlistExpiryOutcomes,
  }
  console.log(`[daily-5pm-escalation] Complete in ${elapsed}ms.`, JSON.stringify(outcome))

  return new Response(
    JSON.stringify({ status: 'ok', outcome, elapsedMs: elapsed }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}

// Wrapped for the cron test log (Dec 26, 2026) -- see file header revision.
export const GET = withCronLog('daily-5pm-escalation', handleDaily5pmEscalation)