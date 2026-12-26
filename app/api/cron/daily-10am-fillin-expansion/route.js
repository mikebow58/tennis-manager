/**
 * daily-10am-fillin-expansion — Vercel Cron Job
 *
 * Scheduled: derived from daily_8am base time + 2 hours.
 * Default: 10:00 MDT (16:00 UTC, "0 16 * * *" in vercel.json).
 * Applies to any session that received a first_call broadcast this
 * morning, regardless of day of week (see fix note below).
 *
 * Fires 2 hours after daily-8am's Check B Step 5.5. If a first_call
 * sub request was sent this morning and the session is still short,
 * expands the broadcast to all available players at the required
 * skill level.
 *
 * If the all-available pool (match-type-compatible) is empty, expands
 * further to include players regardless of match type preference.
 *
 * REVISION (Dec 26, 2026 -- cron test log):
 *   CHANGE: the handler is now wrapped with withCronLog() (lib/cron-log.js),
 *   which records every authorized run in public.cron_run_log for the
 *   /admin/test-log page. The body of the handler is UNCHANGED. Only the
 *   function name and the export changed: `export async function GET` became
 *   `async function handleDaily10amExpansion` plus `export const GET =
 *   withCronLog('daily-10am-fillin-expansion', handleDaily10amExpansion)`.
 *   The wrapper never alters the response, never logs unauthorized calls,
 *   and cannot make this cron fail if logging fails.
 *   TESTING NOTE (found while writing the guide, NOT changed): this cron
 *   never closes the first_call request it expands, so running it twice in
 *   one day creates a second all_available request and sends a second
 *   broadcast to the pool. Once a day in production that cannot happen; a
 *   manual re-run during testing will duplicate. The guide in
 *   lib/test-guide.js warns about it before you run.
 *
 * REVISION (Oct 30, 2026 — split-location day sweep):
 *   1. VENUE WORDING. SYMPTOM: the expansion broadcast named the session's
 *      venue (falling back to the literal text "TBD") even on a split-
 *      location day, where nobody knows which venue a player will be at
 *      until court assignment is approved/sent. ROOT CAUSE: venue was read
 *      straight off the session record (session.locations.name), a
 *      per-session guess made before assignment. FIX: venue now comes from
 *      getVenueForEmail(session.id) (lib/day-capacity.js), which returns
 *      null on split days and on any query error; sendSubRequestBroadcast
 *      omits the "at <venue>" wording when null. The `locations ( name )`
 *      join is dropped and the '?? "TBD"' fallback is removed on purpose.
 *   2. CROSS-GENDER SKILL. The roster select used to compute the targeting
 *      skill range did not include `gender`, so resolveSkill() could not
 *      apply the fixed cross-gender comparison adjustment (see
 *      lib/court-balancing.js) here, unlike every other caller. `gender`
 *      is now selected.
 *   The same-day sibling exclusion for the pool itself lives in
 *   lib/targeting.js (buildTargetingPool).
 *
 * FIX (Aug 25 session): previously filtered candidate sub_requests to
 * sessions.session_date = tomorrow. That assumption held when the only
 * source of first_call requests was the old daily-8am Check A, which
 * only ever (attempted to) fire for Wed–Sat sessions dated tomorrow.
 * Check A has since been retired — first_call requests now fire from
 * daily-8am Check B Step 5.5 for every day of week, at reminder-send
 * time. For Mon/Tue, reminder fires 1 day prior, so session_date really
 * is tomorrow. For Wed–Sat, reminder fires 2 days prior, so session_date
 * is the day AFTER tomorrow relative to this cron's run time. The old
 * filter silently excluded every Wed–Sat expansion check.
 *
 * The session_date filter was never doing necessary scoping work in the
 * first place — request_type = 'first_call' AND status = 'active' AND
 * DATE(sent_at) = today already uniquely identifies "broadcasts fired by
 * this morning's daily-8am run," independent of which day the underlying
 * session falls on. That filter alone is sufficient and is now the only
 * scoping applied. session_date is still read (needed per-session for
 * skill-exclusion day labels and email date labels) but no longer used
 * as a query filter.
 *
 * FIX (Sept 1 session — found live during the two-week cron load test):
 * Step 2's fullness check queried only status = 'confirmed' availability
 * rows and tested confirmedCount % 4 !== 0. That is the PRE-CLOSE short
 * definition (Phase 2 Section 5.4) and is wrong here — this cron only
 * ever runs post-close (after Procedure 1 has already split the roster
 * into confirmed/tentative). The correct post-close short check is
 * COUNT(availability WHERE court_assignment_status = 'tentative') > 0,
 * i.e. whether any tentative players remain — equivalently, whether
 * confirmed + tentative together fail to divide evenly into courts of 4.
 * The old check produced a false "session is full" whenever confirmedCount
 * alone happened to be a clean multiple of 4, silently ignoring any
 * leftover tentative players. This is exactly the shape Procedure 1
 * produces whenever the pre-close signup count wasn't itself a multiple
 * of 4 — a common case, not an edge case. Confirmed live: session 70
 * (21 signups → 20 confirmed + 1 tentative) was incorrectly reported as
 * "already full" and received no all-available expansion.
 *
 * Fixed by querying availability WHERE status IN ('confirmed','tentative')
 * — i.e. all signed-up players, matching Automation Logic Section 10
 * Step 4's "roster average of signed-up players" — and checking
 * totalSignedUp % 4 !== 0. This also fixes the roster-skill average used
 * to compute the targeting skill range, which previously excluded
 * tentative players' skill levels entirely.
 *
 * Decision tree (Phase 1 Section 4.6, as amended by the fixes above):
 *   1. Query sub_requests WHERE request_type = 'first_call'
 *      AND status = 'active' AND DATE(sent_at) = today.
 *   2. If 0 rows: no fill-in sent this morning — exit.
 *   3. For each: fetch confirmed + tentative availability. Check if
 *      totalSignedUp % 4 = 0 (session is now full).
 *   4. If full: no action.
 *   5. If still short: build all-available targeting pool (using this
 *      session's own day-of-week label, not a global "tomorrow"),
 *      insert sub_requests record (request_type = 'all_available'),
 *      insert sub_request_recipients rows, send real player broadcast
 *      with confirm/decline link (sendSubRequestBroadcast).
 *
 * References:
 *   Phase 1 Section 4.6 — daily_10am_fillin_expansion
 *   Phase 2 Section 5.4 — Pre-Close vs Post-Close Short
 *   Automation Logic Section 6.1, Section 10 Step 4
 *   See daily-8am/route.js header comment for the full Check A retirement
 *   explanation and the known-gap note that led to the first fix above.
 *   Oct 30, 2026 state handoff — split-location day governing rule
 *   lib/cron-log.js, lib/test-guide.js — cron test log (Dec 26, 2026)
 */

import { supabaseAdmin } from '@/lib/supabase-admin'
import { sendSubRequestBroadcast } from '@/lib/email'
import { resolveSkill } from '@/lib/court-balancing'
import { buildTargetingPool } from '@/lib/targeting'
import { computeBroadcastDeadlineLabel } from '@/lib/sub-requests'
import { getVenueForEmail } from '@/lib/day-capacity'
import { withCronLog } from '@/lib/cron-log'

async function handleDaily10amExpansion(request) {
  const startTime = Date.now()
  console.log('[daily-10am-fillin-expansion] Cron fired at', new Date().toISOString())

  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    console.warn('[daily-10am-fillin-expansion] Unauthorised request')
    return new Response('Unauthorised', { status: 401 })
  }

  const nowUtc = new Date()

  function toMountainDateStr(date) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Denver',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
  }

  const todayStr = toMountainDateStr(nowUtc)

  console.log('[daily-10am-fillin-expansion] Today (MT):', todayStr)

  const outcomes = { expansionsSent: 0, sessionsAlreadyFull: 0, noFillInThisMorning: 0 }

  try {
    // ------------------------------------------------------------------
    // Step 1: Find first_call sub requests sent today, for ANY session
    // day. No session_date filter — see file header for why that filter
    // was removed. DATE(sent_at) = today (scoped via gte todayStart) is
    // the only scoping needed: it identifies exactly the broadcasts this
    // morning's daily-8am Check B Step 5.5 fired, regardless of whether
    // the underlying session is tomorrow (Mon/Tue) or the day after
    // tomorrow (Wed–Sat).
    // ------------------------------------------------------------------
    const todayStart = new Date(todayStr + 'T00:00:00Z').toISOString()

    const { data: firstCallRequests, error: fetchError } = await supabaseAdmin
      .from('sub_requests')
      .select(`
        id,
        session_id,
        sessions (
          id,
          session_date,
          start_time,
          courts_available,
          match_type,
          status,
          cancelled_at
        )
      `)
      .eq('request_type', 'first_call')
      .eq('status', 'active')
      .gte('sent_at', todayStart)

    if (fetchError) {
      console.error('[daily-10am-fillin-expansion] Error fetching first_call requests:', fetchError.message)
      return new Response(JSON.stringify({ status: 'error' }), { status: 500 })
    }

    const relevantRequests = firstCallRequests ?? []

    console.log(
      `[daily-10am-fillin-expansion] Found ${relevantRequests.length} first_call ` +
      `request(s) sent today, across all session days.`
    )

    if (relevantRequests.length === 0) {
      console.log('[daily-10am-fillin-expansion] No fill-in sent this morning — nothing to expand.')
      outcomes.noFillInThisMorning = 1
    }

    for (const request of relevantRequests) {
      const session = request.sessions
      if (!session || session.cancelled_at) {
        console.log(
          `[daily-10am-fillin-expansion] sub_request ${request.id} — session cancelled or missing. Skipping.`
        )
        continue
      }

      // ----------------------------------------------------------------
      // Per-session day label — derived from this session's own
      // session_date, not a single global "tomorrow." Required for both
      // the skill/day-exclusion targeting check and the email date label,
      // since a single cron run may now process a mix of Mon/Tue sessions
      // (dated tomorrow) and Wed–Sat sessions (dated the day after
      // tomorrow) in the same pass.
      // ----------------------------------------------------------------
      const sessionDateObj = new Date(session.session_date + 'T12:00:00Z')
      const sessionDayLabel = sessionDateObj.toLocaleDateString('en-US', {
        weekday: 'long',
        timeZone: 'UTC',
      })
      const sessionDateLabelForEmail = sessionDateObj.toLocaleDateString('en-US', {
        weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
      })

      // ----------------------------------------------------------------
      // Step 2: Check if session is now full.
      //
      // FIX (Sept 1): fetch confirmed AND tentative availability, not
      // confirmed only. Post-close fullness must account for tentative
      // players still sitting on an incomplete court (Phase 2 Section
      // 5.4) — confirmedCount alone can be a clean multiple of 4 while
      // tentative players remain unfilled, which was silently treated
      // as "full" under the old confirmed-only check.
      //
      // Oct 30: gender added to the players select so resolveSkill() can
      // apply the cross-gender comparison adjustment (see file header).
      // ----------------------------------------------------------------
      const { data: signedUpAvail, error: signedUpError } = await supabaseAdmin
        .from('availability')
        .select('player_id, status, players ( skill_admin, skill_self, gender )')
        .eq('session_id', session.id)
        .in('status', ['confirmed', 'tentative'])

      if (signedUpError) {
        console.error(
          `[daily-10am-fillin-expansion] Error fetching availability for session ${session.id}:`,
          signedUpError.message
        )
        continue
      }

      const confirmedAvail = signedUpAvail.filter((a) => a.status === 'confirmed')
      const tentativeAvail = signedUpAvail.filter((a) => a.status === 'tentative')
      const totalSignedUp = signedUpAvail.length
      const isShort = totalSignedUp % 4 !== 0

      console.log(
        `[daily-10am-fillin-expansion] Session ${session.id} (${session.session_date}) — ` +
        `confirmedCount=${confirmedAvail.length} tentativeCount=${tentativeAvail.length} ` +
        `totalSignedUp=${totalSignedUp} isShort=${isShort}`
      )

      if (!isShort) {
        console.log(
          `[daily-10am-fillin-expansion] Session ${session.id} is now full — no expansion needed.`
        )
        outcomes.sessionsAlreadyFull++
        continue
      }

      // ----------------------------------------------------------------
      // Step 3: Build all-available targeting pool.
      //
      // FIX (Sept 1): roster skill average is now computed from all
      // signed-up players (confirmed + tentative), matching Automation
      // Logic Section 10 Step 4 ("roster average of signed-up players"),
      // not confirmed players only.
      // ----------------------------------------------------------------
      const rosterSkills = signedUpAvail.map((a) => resolveSkill(a.players))
      const sessionMatchType = session.match_type ?? 'doubles'

      // Oct 30: null on split-location days or lookup error — the
      // broadcast then omits the venue. No 'TBD' fallback on purpose.
      const { locationName } = await getVenueForEmail(session.id)

      const { allAvailablePool, allAvailableExpandedPool } = await buildTargetingPool({
        sessionId: session.id,
        sessionDayLabel,
        sessionMatchType,
        rosterSkills,
      })

      // Use expanded pool as fallback if all-available pool is empty.
      const targetPool = allAvailablePool.length > 0 ? allAvailablePool : allAvailableExpandedPool
      const poolType = allAvailablePool.length > 0 ? 'all_available' : 'all_available_expanded'

      console.log(
        `[daily-10am-fillin-expansion] Session ${session.id} — ` +
        `targetPool=${targetPool.length} (${poolType})`
      )

      // ----------------------------------------------------------------
      // Step 4: Insert sub_requests record.
      // ----------------------------------------------------------------
      const { data: subRequest, error: subInsertError } = await supabaseAdmin
        .from('sub_requests')
        .insert({
          session_id: session.id,
          sent_at: new Date().toISOString(),
          request_type: 'all_available',
          status: 'active',
        })
        .select('id')
        .single()

      if (subInsertError || !subRequest) {
        console.error(
          `[daily-10am-fillin-expansion] Failed to insert sub_requests for session ${session.id}:`,
          subInsertError?.message
        )
        continue
      }

      console.log(
        `[daily-10am-fillin-expansion] sub_requests record created id=${subRequest.id}`
      )

      // ----------------------------------------------------------------
      // Step 5: Insert sub_request_recipients rows.
      // ----------------------------------------------------------------
      if (targetPool.length > 0) {
        const recipientRows = targetPool.map((player) => ({
          sub_request_id: subRequest.id,
          player_id: player.playerId,
          sent_at: new Date().toISOString(),
          response: 'no_response',
        }))

        const { error: recipientsError } = await supabaseAdmin
          .from('sub_request_recipients')
          .insert(recipientRows)

        if (recipientsError) {
          console.error(
            `[daily-10am-fillin-expansion] Error inserting recipients for session ${session.id}:`,
            recipientsError.message
          )
        } else {
          console.log(
            `[daily-10am-fillin-expansion] ${recipientRows.length} sub_request_recipients inserted.`
          )
        }
      } else {
        console.log(
          `[daily-10am-fillin-expansion] Session ${session.id} — no eligible players in pool.`
        )
      }

      // ----------------------------------------------------------------
      // Step 6: Send real player broadcast with confirm/decline link.
      // ----------------------------------------------------------------
      if (targetPool.length > 0) {
        const broadcastDeadlineLabel = await computeBroadcastDeadlineLabel(session.session_date)

        await sendSubRequestBroadcast(targetPool, {
          sessionDateLabel: sessionDateLabelForEmail,
          locationName,
          deadlineLabel: broadcastDeadlineLabel,
          subRequestId: subRequest.id,
        }).catch((err) =>
          console.error(
            `[daily-10am-fillin-expansion] Broadcast send failed for session ${session.id}:`, err
          )
        )
      } else {
        console.log(
          `[daily-10am-fillin-expansion] Session ${session.id} — no eligible players in expanded pool, no broadcast email sent.`
        )
      }

      outcomes.expansionsSent++
    }
  } catch (err) {
    console.error('[daily-10am-fillin-expansion] Unexpected error:', err)
    return new Response(JSON.stringify({ status: 'error' }), { status: 500 })
  }

  const elapsed = Date.now() - startTime
  console.log(
    `[daily-10am-fillin-expansion] Complete in ${elapsed}ms.`,
    JSON.stringify(outcomes)
  )

  return new Response(
    JSON.stringify({ status: 'ok', outcomes, elapsedMs: elapsed }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}

// Wrapped for the cron test log (Dec 26, 2026) -- see file header revision.
export const GET = withCronLog('daily-10am-fillin-expansion', handleDaily10amExpansion)