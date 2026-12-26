// lib/test-guide.js
//
// Per-cron testing guidance for the cron test log (Dec 26, 2026).
// Consumed by lib/cron-log.js (withCronLog wrapper) and by the
// /admin/test-log page.
//
// WHAT A GUIDE IS
//   A guide has three functions:
//
//     expect({ now })
//       READ-ONLY snapshot of what the cron should do if it ran now. Runs
//       BEFORE the cron (the wrapper calls it first) and again on the page
//       for the "what would happen right now" panel. Returns plain JSON:
//       { summary: string[], ...data the verify step needs }.
//
//     verify({ startedAt, expected, outcome })
//       Runs AFTER the cron. Returns an array of
//       { name, status: 'pass'|'warn'|'fail', detail } checks.
//
//     nextSteps({ expected, outcome })
//       Returns [{ cron, when, expect }] describing what to run next and
//       what it should do given the state this run left behind.
//
//     describe({ expected, outcome, checks })
//       PURE (no database access). Turns a stored run into plain English:
//       { headline, attempted: string[], did: string[] }. The page calls it
//       at render time from the stored expected/outcome/checks columns, so
//       it needs no extra column and also improves rows logged earlier.
//
// INDEPENDENCE RULE (the whole point of verification)
//   Verify checks are written from the SPEC and the database state, never
//   by importing the cron's own logic. If a check reused the cron's code, a
//   bug in that code would pass its own test. Where a rule is intentionally
//   duplicated here (for example, "reminders fire two days prior"), it is a
//   named constant below so that a change to the spec forces a change here.
//
// PRIVACY
//   Everything returned from these functions is stored in the cron_run_log
//   jsonb columns. IDs, dates and counts only. Never player names, emails,
//   phone numbers or signup tokens.
//
// PHASE 2 PROGRESS (guides written so far)
//   daily-8am, daily-10am-fillin-expansion, daily-5pm-escalation.
//   Every other cron is still logged (outcome, timing, status) once its
//   route is wrapped, with verdict 'n/a' and a one-line description. Guides
//   for the rest arrive route by route.
//
// REFERENCES
//   Phase 1 Cron Map 4.5 (Check B, Check C); Phase 2 Section 4.4 (Procedure 1)
//   and 3.2 (week close); Automation Logic Section 2 (reminder timing, as
//   revised Nov 17, 2026: two days prior for every day).

import { supabaseAdmin } from '@/lib/supabase-admin'
import { toMountainDateStr } from '@/lib/week-dates'
import { addDaysStr, mountainWallToDate } from '@/lib/cron-schedule'

// Spec rule (Automation Logic Section 2): the reminder fires this many days
// before the session. Deliberately a separate constant from daily-8am's own
// REMINDER_DAYS_PRIOR so that drift between the two shows up as a failed check.
const REMINDER_DAYS_PRIOR_SPEC = 2

// ---------------------------------------------------------------------------
// One-line descriptions shown for every cron (guided or not).
// ---------------------------------------------------------------------------
export const CRON_DESCRIPTIONS = {
  'monday-week-creation':
    'Creates the following week as pending_approval from default_sessions (first deleting any stale pending week) and emails the organizer a link to approve it.',
  'approval-reminder':
    'If the upcoming week is still pending_approval, emails the organizer a standard reminder. Otherwise does nothing.',
  'urgent-approval-reminder':
    'If the upcoming week is still pending_approval, emails the organizer an urgent reminder. Otherwise does nothing.',
  'weekly-signup-send':
    'Approved week: emails signup links to all active players and sets the week to sent. Still pending: skips the send and emails the organizer. Already sent: does nothing.',
  'daily-8am':
    'Sends tiered reminders for sessions dated two days from today (Procedure 1 decides confirmed vs tentative), closes those sessions, fires the First Call broadcast for any that closed short, then closes weeks whose sessions have all started.',
  'daily-10am-fillin-expansion':
    'Expands today\'s First Call broadcasts to all available players for sessions that are still short. Does nothing for sessions that have since filled.',
  'waitlist-checkpoint':
    'Silent sweep (runs four times a day): closes waitlist sub requests whose 2-hour window has elapsed and widens the broadcast to all available players. Sends no organizer email.',
  'daily-5pm-escalation':
    'Read-only: emails the organizer an escalation notice for each closed, still-short session dated tomorrow.',
  'daily-6pm-court-assignment':
    'Runs Procedure 2 (final court assignment) for tomorrow\'s sessions that are short or lack court letters, closes active sub requests, and emails the organizer a review with the 8pm warning.',
  'daily-8pm-backstop':
    'For tomorrow\'s sessions the organizer has not approved: sends court details to confirmed players, auto-cancels incomplete courts, notifies affected players and the organizer.',
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const chk = (name, status, detail) => ({ name, status, detail })

// "Mon, Dec 28" from 'YYYY-MM-DD'
function dateLabel(dateStr) {
  return new Date(dateStr + 'T12:00:00Z').toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

async function countAvailability(sessionId, status) {
  const { count, error } = await supabaseAdmin
    .from('availability')
    .select('id', { count: 'exact', head: true })
    .eq('session_id', sessionId)
    .eq('status', status)
  if (error) throw new Error(`availability count failed for session ${sessionId}: ${error.message}`)
  return count ?? 0
}

// Overall verdict from a checks array: any fail -> fail, else any warn -> warn.
export function computeVerdict(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return 'n/a'
  if (checks.some((c) => c.status === 'fail')) return 'fail'
  if (checks.some((c) => c.status === 'warn')) return 'warn'
  return 'pass'
}

// ---------------------------------------------------------------------------
// daily-8am guide
// ---------------------------------------------------------------------------

async function expectDaily8am({ now }) {
  const today = toMountainDateStr(now)
  const targetDate = addDaysStr(today, REMINDER_DAYS_PRIOR_SPEC)

  // Open, un-reminded, non-cancelled sessions in weeks that have been sent.
  const { data: openSessions, error: sessionsError } = await supabaseAdmin
    .from('sessions')
    .select('id, session_date, weeks!inner ( status )')
    .eq('status', 'open')
    .is('reminder_sent_at', null)
    .is('cancelled_at', null)
    .eq('weeks.status', 'sent')
  if (sessionsError) throw new Error(`sessions query failed: ${sessionsError.message}`)

  const due = openSessions.filter((s) => s.session_date === targetDate)
  const notDue = openSessions.filter((s) => s.session_date !== targetDate)

  // Sessions dated for today's reminder that are NOT open any more (reminded
  // earlier, or cancelled). Context only: explains "nothing due" when you
  // re-run the cron the same day.
  const { data: alreadyHandledRows, error: handledError } = await supabaseAdmin
    .from('sessions')
    .select('id, status, weeks!inner ( status )')
    .eq('session_date', targetDate)
    .neq('status', 'open')
    .eq('weeks.status', 'sent')
  if (handledError) throw new Error(`already-handled query failed: ${handledError.message}`)
  const alreadyHandled = (alreadyHandledRows ?? []).map((s) => ({ id: s.id, status: s.status }))

  // Procedure 1 rule: players fill complete courts of 4; the remainder are tentative.
  const dueSessions = await Promise.all(
    due.map(async (s) => {
      const signups = await countAvailability(s.id, 'confirmed')
      const expectedTentative = signups % 4
      return {
        id: s.id,
        sessionDate: s.session_date,
        label: dateLabel(s.session_date),
        signups,
        expectedConfirmed: signups - expectedTentative,
        expectedTentative,
        expectsSubRequest: expectedTentative > 0,
      }
    })
  )

  // Earliest upcoming reminder date among sessions that are not due today.
  const futureReminderDates = notDue
    .map((s) => addDaysStr(s.session_date, -REMINDER_DAYS_PRIOR_SPEC))
    .filter((d) => d > today)
    .sort()
  const nextReminderDate = futureReminderDates[0] ?? null

  // Check C expectation, using a CORRECT Mountain-time conversion (daily-8am's
  // own Check C parses start_time as UTC; see its header, "KNOWN ISSUE").
  const { data: sentWeeks, error: weeksError } = await supabaseAdmin
    .from('weeks')
    .select('id, week_start_date, sessions ( id, session_date, start_time )')
    .eq('status', 'sent')
  if (weeksError) throw new Error(`weeks query failed: ${weeksError.message}`)

  const weeks = (sentWeeks ?? []).map((w) => {
    const sessions = w.sessions ?? []
    const allStarted =
      sessions.length > 0 &&
      sessions.every(
        (s) =>
          s.session_date &&
          s.start_time &&
          mountainWallToDate(s.session_date, s.start_time).getTime() < now.getTime()
      )
    return {
      id: w.id,
      weekStartDate: w.week_start_date,
      label: dateLabel(w.week_start_date),
      sessionCount: sessions.length,
      expectedToClose: allStarted,
    }
  })

  // Human-readable summary for the page and the log.
  const summary = []
  if (dueSessions.length === 0) {
    summary.push(
      `No sessions are due a reminder today (looking for sessions dated ${dateLabel(targetDate)}). Check B should do nothing.`
    )
  }
  for (const s of dueSessions) {
    if (s.signups === 0) {
      summary.push(
        `Session ${s.id} (${s.label}): 0 signups. Should close with no reminders and no sub request.`
      )
    } else if (s.expectedTentative === 0) {
      summary.push(
        `Session ${s.id} (${s.label}): ${s.signups} signed up, exactly full. Expect ${s.expectedConfirmed} confirmed reminders, no tentative, no First Call broadcast.`
      )
    } else {
      summary.push(
        `Session ${s.id} (${s.label}): ${s.signups} signed up, short. Expect ${s.expectedConfirmed} confirmed + ${s.expectedTentative} tentative reminders and one new first_call sub request.`
      )
    }
  }
  for (const h of alreadyHandled) {
    summary.push(
      h.status === 'cancelled'
        ? `Session ${h.id} (${dateLabel(targetDate)}) is cancelled, so it is skipped.`
        : `Session ${h.id} (${dateLabel(targetDate)}) was already reminded earlier and is ${h.status}, so it is skipped.`
    )
  }
  if (nextReminderDate) {
    summary.push(`Next reminder date after today: ${dateLabel(nextReminderDate)}.`)
  }
  for (const w of weeks) {
    summary.push(
      w.expectedToClose
        ? `Check C: week of ${w.label} (week ${w.id}) has had all ${w.sessionCount} session(s) start, so it should close.`
        : `Check C: week of ${w.label} (week ${w.id}) still has a session that has not started, so it should stay sent.`
    )
  }
  if (weeks.length === 0) summary.push('Check C: no weeks are in sent status, so nothing should close.')

  return {
    today,
    targetDate,
    dueSessions,
    alreadyHandled,
    notDueSessionIds: notDue.map((s) => s.id),
    nextReminderDate,
    weeks,
    summary,
  }
}

async function verifyDaily8am({ startedAt, expected, outcome }) {
  const checks = []
  const startedIso = startedAt.toISOString()
  const checkB = outcome?.outcomes?.checkB
  const checkC = outcome?.outcomes?.checkC

  // -- Did each check run without error? ------------------------------------
  checks.push(
    checkB === 'error'
      ? chk('Check B (reminders) ran without error', 'fail', 'Check B returned "error". Look for [daily-8am] Check B lines in the Vercel logs.')
      : chk('Check B (reminders) ran without error', 'pass', 'No error reported.')
  )
  checks.push(
    checkC === 'error'
      ? chk('Check C (week close) ran without error', 'fail', 'Check C returned "error". Look for [daily-8am] Check C lines in the Vercel logs.')
      : chk('Check C (week close) ran without error', 'pass', 'No error reported.')
  )

  // -- Per due session ---------------------------------------------------------
  let expConfirmedTotal = 0
  let expTentativeTotal = 0

  for (const s of expected.dueSessions) {
    const who = `Session ${s.id} (${s.label})`
    expConfirmedTotal += s.expectedConfirmed
    expTentativeTotal += s.expectedTentative

    // 1. Closed with reminder_sent_at set.
    const { data: sessionRow } = await supabaseAdmin
      .from('sessions')
      .select('status, reminder_sent_at')
      .eq('id', s.id)
      .maybeSingle()
    const closed = sessionRow?.status === 'closed' && !!sessionRow?.reminder_sent_at
    checks.push(
      closed
        ? chk(`${who}: closed`, 'pass', 'status is closed and reminder_sent_at is set.')
        : chk(`${who}: closed`, 'fail', `Expected closed with reminder_sent_at set; found status=${sessionRow?.status ?? 'missing'}, reminder_sent_at=${sessionRow?.reminder_sent_at ? 'set' : 'null'}.`)
    )

    // 2. Procedure 1 split, only meaningful when someone had signed up.
    if (s.signups > 0) {
      const { data: rows } = await supabaseAdmin
        .from('availability')
        .select('status, court_assignment_status')
        .eq('session_id', s.id)
        .in('status', ['confirmed', 'tentative'])
      const confirmed = (rows ?? []).filter((r) => r.status === 'confirmed').length
      const tentative = (rows ?? []).filter((r) => r.status === 'tentative').length

      if (confirmed + tentative !== s.signups) {
        checks.push(chk(`${who}: nobody lost`, 'fail', `Had ${s.signups} confirmed signups before the run; now ${confirmed} confirmed + ${tentative} tentative = ${confirmed + tentative}.`))
      } else if (confirmed % 4 !== 0) {
        checks.push(chk(`${who}: confirmed fills whole courts`, 'fail', `${confirmed} confirmed is not a multiple of 4.`))
      } else if (confirmed !== s.expectedConfirmed || tentative !== s.expectedTentative) {
        checks.push(chk(`${who}: Procedure 1 split`, 'warn', `Expected ${s.expectedConfirmed} confirmed + ${s.expectedTentative} tentative; got ${confirmed} + ${tentative}. Totals add up and courts are whole, but more players than the remainder were made tentative.`))
      } else {
        checks.push(chk(`${who}: Procedure 1 split`, 'pass', `${confirmed} confirmed + ${tentative} tentative, as expected.`))
      }

      // 3. court_assignment_status must mirror status.
      const mismatched = (rows ?? []).filter((r) => r.court_assignment_status !== r.status).length
      checks.push(
        mismatched === 0
          ? chk(`${who}: court_assignment_status matches`, 'pass', 'Every confirmed/tentative row has a matching court_assignment_status.')
          : chk(`${who}: court_assignment_status matches`, 'fail', `${mismatched} row(s) have a court_assignment_status that differs from status.`)
      )
    }

    // 4. Sub request created if and only if the session closed short.
    const { data: subRows } = await supabaseAdmin
      .from('sub_requests')
      .select('id, request_type, status')
      .eq('session_id', s.id)
      .gte('sent_at', startedIso)
    const newSubs = subRows ?? []

    if (!s.expectsSubRequest) {
      checks.push(
        newSubs.length === 0
          ? chk(`${who}: no sub request`, 'pass', 'Session closed full (or empty); no sub request was created.')
          : chk(`${who}: no sub request`, 'fail', `${newSubs.length} sub request(s) were created for a session that should not need one.`)
      )
    } else if (newSubs.length !== 1) {
      checks.push(chk(`${who}: first_call sub request`, 'fail', `Expected exactly 1 new sub request; found ${newSubs.length}.`))
    } else {
      const sub = newSubs[0]
      if (sub.request_type !== 'first_call' || sub.status !== 'active') {
        checks.push(chk(`${who}: first_call sub request`, 'fail', `Found request_type=${sub.request_type}, status=${sub.status}; expected first_call / active.`))
      } else {
        const { count } = await supabaseAdmin
          .from('sub_request_recipients')
          .select('id', { count: 'exact', head: true })
          .eq('sub_request_id', sub.id)
        checks.push(
          (count ?? 0) > 0
            ? chk(`${who}: first_call sub request`, 'pass', `Created (id ${sub.id}) with ${count} recipient(s).`)
            : chk(`${who}: first_call sub request`, 'warn', `Created (id ${sub.id}) but with 0 recipients: no eligible First Call players, so no broadcast email was sent. Expected if your test data has none.`)
        )
      }
    }
  }

  // -- Totals against what the cron reported ---------------------------------
  if (checkB && checkB !== 'error') {
    const due = expected.dueSessions.length
    if (due === 0) {
      checks.push(
        checkB.sessionsReminded === 0 && checkB.subRequestsFired === 0
          ? chk('Nothing due, nothing done', 'pass', 'No sessions were reminded and no sub requests fired.')
          : chk('Nothing due, nothing done', 'fail', `No sessions were due, but the cron reports sessionsReminded=${checkB.sessionsReminded}, subRequestsFired=${checkB.subRequestsFired}.`)
      )
    } else {
      checks.push(
        checkB.sessionsReminded === due
          ? chk('Sessions reminded', 'pass', `${due} session(s) reminded, as expected.`)
          : chk('Sessions reminded', 'fail', `Expected ${due}; the cron reports ${checkB.sessionsReminded}.`)
      )
      const emailNote = ' "Sent" means Resend accepted the email, not that it was delivered; confirm delivery in the Resend dashboard.'
      checks.push(
        checkB.confirmedRemindersSent === expConfirmedTotal
          ? chk('Confirmed reminders sent', 'pass', `${expConfirmedTotal} accepted by Resend.${emailNote}`)
          : chk('Confirmed reminders sent', 'warn', `Expected ${expConfirmedTotal}; Resend accepted ${checkB.confirmedRemindersSent}.${emailNote}`)
      )
      checks.push(
        checkB.tentativeRemindersSent === expTentativeTotal
          ? chk('Tentative reminders sent', 'pass', `${expTentativeTotal} accepted by Resend.${emailNote}`)
          : chk('Tentative reminders sent', 'warn', `Expected ${expTentativeTotal}; Resend accepted ${checkB.tentativeRemindersSent}.${emailNote}`)
      )
    }
  }

  // -- Sessions that were not due must be untouched ------------------------
  if (expected.notDueSessionIds.length > 0) {
    const { data: others } = await supabaseAdmin
      .from('sessions')
      .select('id, status')
      .in('id', expected.notDueSessionIds)
    const changed = (others ?? []).filter((r) => r.status !== 'open')
    checks.push(
      changed.length === 0
        ? chk('Sessions not due were left alone', 'pass', `${expected.notDueSessionIds.length} other open session(s) are still open.`)
        : chk('Sessions not due were left alone', 'fail', `Session(s) ${changed.map((r) => r.id).join(', ')} are no longer open but were not due a reminder today.`)
    )
  }

  // -- Check C: week close against a correct Mountain-time expectation -------
  for (const w of expected.weeks) {
    const { data: weekRow } = await supabaseAdmin
      .from('weeks')
      .select('status')
      .eq('id', w.id)
      .maybeSingle()
    const closedNow = weekRow?.status === 'closed'
    const name = `Week ${w.id} (${w.label}) close`
    if (closedNow && !w.expectedToClose) {
      checks.push(chk(name, 'fail', 'Closed while a session has not yet started (correct Mountain time). This is the known Check C bug: start_time is parsed as UTC, so a week can close early on Saturday morning.'))
    } else if (!closedNow && w.expectedToClose) {
      checks.push(chk(name, 'fail', 'All sessions had started but the week was not closed.'))
    } else {
      checks.push(chk(name, 'pass', closedNow ? 'Closed after all sessions started.' : 'Left in sent: a session has not started yet.'))
    }
  }

  return checks
}

function nextStepsDaily8am({ expected }) {
  const steps = []
  const due = expected?.dueSessions ?? []
  const shortOnes = due.filter((s) => s.expectsSubRequest)

  if (shortOnes.length > 0) {
    steps.push({
      cron: 'daily-10am-fillin-expansion',
      when: 'Today (10:00 AM Mountain when scheduled; run it manually any time after this).',
      expect: `For ${shortOnes.map((s) => `session ${s.id} (${s.label})`).join(', ')}: if still short, a new all_available sub request is created and the broadcast widens beyond First Call players. If a session has since filled, it does nothing.`,
    })
  }

  for (const s of due) {
    const dayPrior = addDaysStr(s.sessionDate, -1)
    steps.push({
      cron: 'daily-5pm-escalation, then daily-6pm-court-assignment, then daily-8pm-backstop',
      when: `${dateLabel(dayPrior)} (the day before session ${s.id}, ${s.label}), in that order.`,
      expect:
        s.signups === 0
          ? 'Session closed empty; none of the three should find anything to do for it.'
          : s.expectsSubRequest
            ? '5pm: escalation notice to the organizer while still short. 6pm: Procedure 2 runs, sub requests close, organizer gets the review email with the 8pm warning. 8pm: court details go to confirmed players and incomplete courts are auto-cancelled with notices to tentative players.'
            : '5pm: nothing (not short). 6pm: Procedure 2 assigns court letters and the organizer gets a review email. 8pm: court details are sent to confirmed players if the organizer has not approved first.',
    })
  }

  if (due.length === 0 && expected?.nextReminderDate) {
    steps.push({
      cron: 'daily-8am',
      when: `${dateLabel(expected.nextReminderDate)}.`,
      expect: 'Next date a session is due its two-day-prior reminder.',
    })
  }

  return steps
}

function describeDaily8am({ expected, outcome, checks }) {
  const checkB = outcome?.outcomes?.checkB
  const checkC = outcome?.outcomes?.checkC
  const due = expected?.dueSessions ?? []
  const checkList = Array.isArray(checks) ? checks : []

  // What it set out to do: the expectation snapshot is already plain English.
  const attempted = Array.isArray(expected?.summary) ? expected.summary : []

  // What it actually did.
  const did = []

  if (checkB === 'error') {
    did.push('Reminders: this part of the cron hit an error and did not finish. Look for lines starting "[daily-8am] Check B" in the Vercel logs.')
  } else if (checkB && typeof checkB === 'object') {
    if (checkB.sessionsReminded === 0) {
      did.push(
        due.length === 0
          ? 'Reminders: none were due today, so no session was closed and no email was sent.'
          : 'Reminders: no session was reminded, even though one was due. See the checks below.'
      )
    } else {
      did.push(
        `Reminders: closed ${checkB.sessionsReminded} session(s) to new signups. Resend accepted ` +
        `${checkB.confirmedRemindersSent} confirmed and ${checkB.tentativeRemindersSent} tentative reminder email(s).`
      )
      did.push(
        checkB.subRequestsFired > 0
          ? `First Call: created ${checkB.subRequestsFired} sub request(s) for sessions that closed short.`
          : 'First Call: no sub request was needed (every session closed full).'
      )
    }
  }

  if (checkC === 'error') {
    did.push('Week close: this part of the cron hit an error and did not finish. Look for lines starting "[daily-8am] Check C" in the Vercel logs.')
  } else if (checkC && typeof checkC === 'object') {
    did.push(
      checkC.weeksClosed === 0
        ? 'Week close: no weeks were closed.'
        : `Week close: closed ${checkC.weeksClosed} week(s).`
    )
    for (const w of expected?.weeks ?? []) {
      const c = checkList.find((x) => x.name.startsWith(`Week ${w.id} (`))
      if (c) did.push(`Week of ${w.label} (week ${w.id}): ${c.detail}`)
    }
  }

  if (checkList.length > 0) {
    const passed = checkList.filter((c) => c.status === 'pass').length
    const warned = checkList.filter((c) => c.status === 'warn').length
    const failed = checkList.filter((c) => c.status === 'fail').length
    did.push(`Verification: ${passed} check(s) passed, ${warned} warning(s), ${failed} failed.`)
  }

  // One-line headline.
  let headline
  if (checkB === 'error' || checkC === 'error') {
    headline = 'The cron reported an error. See below.'
  } else if (!checkB || typeof checkB !== 'object') {
    headline = 'The cron ran, but its result could not be summarized.'
  } else if (checkB.sessionsReminded === 0 && due.length === 0) {
    headline = 'Nothing was due today, so nothing was sent.'
    if (checkC && typeof checkC === 'object' && checkC.weeksClosed > 0) {
      headline += ` Closed ${checkC.weeksClosed} finished week(s).`
    }
  } else {
    headline =
      `Reminded ${checkB.sessionsReminded} session(s): ${checkB.confirmedRemindersSent} confirmed and ` +
      `${checkB.tentativeRemindersSent} tentative reminder(s) sent` +
      (checkB.subRequestsFired > 0 ? `, ${checkB.subRequestsFired} fill-in request(s) started.` : '.')
  }

  return { headline, attempted, did }
}

// ---------------------------------------------------------------------------
// Shared helpers for the 10am and 5pm guides
// ---------------------------------------------------------------------------

// Real Mountain-time midnight at the start of the given Mountain date, as an
// ISO string. (daily-10am's own "today" boundary is UTC midnight of the
// Mountain date string; the guide deliberately uses the correct instant.)
function mountainDayStartIso(todayStr) {
  return mountainWallToDate(todayStr, '00:00').toISOString()
}

// confirmed / tentative / total signed-up counts for one session.
async function signedUpCounts(sessionId) {
  const { data, error } = await supabaseAdmin
    .from('availability')
    .select('status')
    .eq('session_id', sessionId)
    .in('status', ['confirmed', 'tentative'])
  if (error) throw new Error(`availability query failed for session ${sessionId}: ${error.message}`)
  const rows = data ?? []
  const confirmed = rows.filter((r) => r.status === 'confirmed').length
  return { confirmed, tentative: rows.length - confirmed, total: rows.length }
}

// Spec rule (Automation Logic Section 12.4): a waitlist broadcast has a
// 2-hour response window. Separate from lib/sub-requests.js on purpose.
const WAITLIST_WINDOW_HOURS_SPEC = 2

// ---------------------------------------------------------------------------
// daily-10am-fillin-expansion guide
// ---------------------------------------------------------------------------

async function expect10am({ now }) {
  const today = toMountainDateStr(now)
  const dayStartIso = mountainDayStartIso(today)

  // Same population the cron works from: active first_call requests sent today.
  const { data: reqs, error } = await supabaseAdmin
    .from('sub_requests')
    .select('id, session_id, sessions ( id, session_date, cancelled_at )')
    .eq('request_type', 'first_call')
    .eq('status', 'active')
    .gte('sent_at', dayStartIso)
  if (error) throw new Error(`sub_requests query failed: ${error.message}`)

  const requests = await Promise.all(
    (reqs ?? []).map(async (r) => {
      const s = r.sessions
      if (!s || s.cancelled_at) {
        return { subRequestId: r.id, sessionId: r.session_id, cancelled: true, short: false }
      }
      const counts = await signedUpCounts(s.id)
      const { count: expandedToday } = await supabaseAdmin
        .from('sub_requests')
        .select('id', { count: 'exact', head: true })
        .eq('session_id', s.id)
        .eq('request_type', 'all_available')
        .gte('sent_at', dayStartIso)
      return {
        subRequestId: r.id,
        sessionId: s.id,
        sessionDate: s.session_date,
        label: dateLabel(s.session_date),
        cancelled: false,
        ...counts,
        // Post-close short rule used by the cron: signed-up total is not a
        // multiple of 4 (Phase 2 Section 5.4, Sept 1 fix).
        short: counts.total % 4 !== 0,
        expandedToday: expandedToday ?? 0,
      }
    })
  )

  const summary = []
  if (requests.length === 0) {
    summary.push('No active first_call broadcasts were sent today, so there is nothing to expand. The cron should do nothing.')
  }
  for (const r of requests) {
    if (r.cancelled) {
      summary.push(`First Call request ${r.subRequestId}: its session is cancelled or missing, so it is skipped.`)
    } else if (r.short) {
      let line = `Session ${r.sessionId} (${r.label}): ${r.total} signed up (${r.confirmed} confirmed + ${r.tentative} tentative), still short. Expect a new all_available sub request and a broadcast to all available players.`
      if (r.expandedToday > 0) {
        line += ' Note: an all_available request already exists for this session today, so running now sends a SECOND broadcast. This cron never closes the first_call request it expands, so manual re-runs duplicate.'
      }
      summary.push(line)
    } else {
      summary.push(`Session ${r.sessionId} (${r.label}): ${r.total} signed up, now full. Expect no expansion.`)
    }
  }

  return { today, dayStartIso, requests, summary }
}

async function verify10am({ startedAt, expected, outcome }) {
  const checks = []
  const startedIso = startedAt.toISOString()
  const o = outcome?.outcomes
  if (!o) {
    return [chk('Cron reported a result', 'fail', 'The response had no "outcomes" object.')]
  }

  const live = expected.requests.filter((r) => !r.cancelled)
  const expShort = live.filter((r) => r.short).length
  const expFull = live.length - expShort
  const expNoFill = expected.requests.length === 0 ? 1 : 0

  checks.push(
    o.expansionsSent === expShort
      ? chk('Expansions sent', 'pass', `${expShort} expansion(s), as expected.`)
      : chk('Expansions sent', 'fail', `Expected ${expShort}; the cron reports ${o.expansionsSent}.`)
  )
  checks.push(
    o.sessionsAlreadyFull === expFull
      ? chk('Sessions already full', 'pass', `${expFull} session(s) needed no expansion, as expected.`)
      : chk('Sessions already full', 'fail', `Expected ${expFull}; the cron reports ${o.sessionsAlreadyFull}.`)
  )
  checks.push(
    o.noFillInThisMorning === expNoFill
      ? chk('"No fill-in this morning" flag', 'pass', expNoFill ? 'Correctly reported nothing to expand.' : 'Correctly left unset.')
      : chk('"No fill-in this morning" flag', 'fail', `Expected ${expNoFill}; the cron reports ${o.noFillInThisMorning}.`)
  )

  // Per session (one session can have several first_call requests).
  const bySession = new Map()
  for (const r of live) {
    const entry = bySession.get(r.sessionId) ?? { ...r, shortRequests: 0 }
    if (r.short) entry.shortRequests += 1
    bySession.set(r.sessionId, entry)
  }

  for (const [sessionId, s] of bySession) {
    const who = `Session ${sessionId} (${s.label}): expansion`
    const { data: newRows } = await supabaseAdmin
      .from('sub_requests')
      .select('id, status')
      .eq('session_id', sessionId)
      .eq('request_type', 'all_available')
      .gte('sent_at', startedIso)
    const rows = newRows ?? []

    if (s.shortRequests === 0) {
      checks.push(
        rows.length === 0
          ? chk(who, 'pass', 'Session is full; no all_available request was created.')
          : chk(who, 'fail', `Session is full but ${rows.length} all_available request(s) were created.`)
      )
      continue
    }

    if (rows.length !== s.shortRequests) {
      checks.push(chk(who, 'fail', `Expected ${s.shortRequests} new all_available request(s); found ${rows.length}.`))
      continue
    }
    if (rows.some((r) => r.status !== 'active')) {
      checks.push(chk(who, 'fail', 'A new all_available request is not in active status.'))
      continue
    }

    if (s.expandedToday > 0) {
      checks.push(chk(`${who} (duplicate)`, 'warn', 'An all_available request already existed today, so this run sent a second broadcast to the pool. Expected only when the cron is re-run by hand.'))
    }

    // Recipients and the hard exclusions.
    const { data: recips } = await supabaseAdmin
      .from('sub_request_recipients')
      .select('player_id')
      .in('sub_request_id', rows.map((r) => r.id))
    const playerIds = [...new Set((recips ?? []).map((r) => r.player_id))]

    if (playerIds.length === 0) {
      checks.push(chk(who, 'warn', 'Request created but with 0 recipients: no eligible players, so no broadcast email was sent. Expected if your test data has no matching players.'))
      continue
    }

    const { data: daySessions } = await supabaseAdmin
      .from('sessions')
      .select('id')
      .eq('session_date', s.sessionDate)
      .is('cancelled_at', null)
    const dayIds = (daySessions ?? []).map((x) => x.id)

    const { data: conflicts } = await supabaseAdmin
      .from('availability')
      .select('player_id')
      .in('session_id', dayIds.length > 0 ? dayIds : [sessionId])
      .in('status', ['confirmed', 'tentative', 'declined'])
      .in('player_id', playerIds)

    const { data: playerRows } = await supabaseAdmin
      .from('players')
      .select('id, unavailable_days')
      .in('id', playerIds)
    const weekday = new Date(s.sessionDate + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
    const unavailable = (playerRows ?? []).filter((p) =>
      (p.unavailable_days ?? []).some((d) => d === weekday || d === weekday.slice(0, 3))
    ).length

    if ((conflicts ?? []).length > 0) {
      checks.push(chk(who, 'fail', `${conflicts.length} recipient(s) are already signed up for, or declined, a session on the same day.`))
    } else if (unavailable > 0) {
      checks.push(chk(who, 'fail', `${unavailable} recipient(s) have ${weekday} in their Unavailable Days, a hard constraint.`))
    } else {
      checks.push(chk(who, 'pass', `Created ${rows.length} all_available request(s) with ${playerIds.length} recipient(s). None are already signed up or declined that day, and none are unavailable on ${weekday}.`))
    }
  }

  return checks
}

function describe10am({ expected, outcome, checks }) {
  const o = outcome?.outcomes
  const checkList = Array.isArray(checks) ? checks : []
  const attempted = Array.isArray(expected?.summary) ? expected.summary : []
  const did = []

  if (!o) {
    return {
      headline: 'The cron ran, but its result could not be summarized.',
      attempted,
      did: ['The response had no "outcomes" object. See the raw response.'],
    }
  }

  if (o.noFillInThisMorning === 1) {
    did.push('No first_call broadcast had been sent today, so nothing was expanded.')
  } else {
    did.push(`Expansions: created ${o.expansionsSent} all_available request(s) for sessions that were still short.`)
    did.push(`Already full: ${o.sessionsAlreadyFull} session(s) needed no expansion.`)
  }
  for (const c of checkList.filter((x) => x.name.startsWith('Session ') && x.name.includes('expansion'))) {
    did.push(`${c.name.replace(': expansion', '')}: ${c.detail}`)
  }
  if (checkList.length > 0) {
    const passed = checkList.filter((c) => c.status === 'pass').length
    const warned = checkList.filter((c) => c.status === 'warn').length
    const failed = checkList.filter((c) => c.status === 'fail').length
    did.push(`Verification: ${passed} check(s) passed, ${warned} warning(s), ${failed} failed.`)
  }

  const headline =
    o.noFillInThisMorning === 1
      ? 'No First Call broadcast went out today, so nothing was expanded.'
      : o.expansionsSent > 0
        ? `Widened the fill-in request to all available players for ${o.expansionsSent} short session(s).`
        : 'Every session with a First Call broadcast is now full, so nothing was expanded.'
  return { headline, attempted, did }
}

function nextSteps10am({ expected, outcome }) {
  const steps = []
  const expanded = (expected?.requests ?? []).filter((r) => !r.cancelled && r.short)
  for (const r of expanded) {
    steps.push({
      cron: 'daily-5pm-escalation',
      when: `${dateLabel(addDaysStr(r.sessionDate, -1))} (the day before session ${r.sessionId}, ${r.label}).`,
      expect: 'If the session is still short, the organizer gets an escalation notice. The cron also runs the silent waitlist sweep first.',
    })
  }
  if (expanded.length === 0) {
    steps.push({
      cron: 'daily-5pm-escalation',
      when: 'On the day before the next session.',
      expect: 'Nothing to escalate unless a closed session dated tomorrow is still short.',
    })
  }
  return steps
}

// ---------------------------------------------------------------------------
// daily-5pm-escalation guide
// ---------------------------------------------------------------------------

async function expect5pm({ now }) {
  const today = toMountainDateStr(now)
  const tomorrow = addDaysStr(today, 1)

  const { data: tomorrowSessions, error } = await supabaseAdmin
    .from('sessions')
    .select('id, session_date, weeks!inner ( status )')
    .eq('session_date', tomorrow)
    .eq('status', 'closed')
    .is('cancelled_at', null)
    .eq('weeks.status', 'sent')
  if (error) throw new Error(`sessions query failed: ${error.message}`)

  const sessions = await Promise.all(
    (tomorrowSessions ?? []).map(async (s) => {
      // Post-close short rule (Phase 2 Section 5.4): any row whose
      // court_assignment_status is 'tentative'.
      const { data: tentRows } = await supabaseAdmin
        .from('availability')
        .select('id, status')
        .eq('session_id', s.id)
        .eq('court_assignment_status', 'tentative')
      const { count: confirmed } = await supabaseAdmin
        .from('availability')
        .select('id', { count: 'exact', head: true })
        .eq('session_id', s.id)
        .eq('status', 'confirmed')
      const tentative = (tentRows ?? []).length
      const inconsistent = (tentRows ?? []).filter((r) => r.status !== 'tentative').length
      const total = (confirmed ?? 0) + tentative
      return {
        id: s.id,
        label: dateLabel(s.session_date),
        confirmed: confirmed ?? 0,
        tentative,
        inconsistent,
        short: tentative > 0,
        subsNeeded: (4 - (total % 4)) % 4,
      }
    })
  )

  // Silent waitlist sweep that runs first: active waitlist broadcasts older
  // than the 2-hour window should be closed and widened.
  const cutoffIso = new Date(now.getTime() - WAITLIST_WINDOW_HOURS_SPEC * 3600 * 1000).toISOString()
  const { data: waitlistRows } = await supabaseAdmin
    .from('sub_requests')
    .select('id, sent_at')
    .eq('request_type', 'waitlist')
    .eq('status', 'active')
  const activeWaitlist = (waitlistRows ?? []).length
  const overdueWaitlist = (waitlistRows ?? []).filter((r) => r.sent_at < cutoffIso).length

  const summary = []
  if (sessions.length === 0) {
    summary.push(`No closed sessions are dated tomorrow (${dateLabel(tomorrow)}), so no escalation notice should be sent.`)
  }
  for (const s of sessions) {
    summary.push(
      s.short
        ? `Session ${s.id} (${s.label}): short, ${s.confirmed} confirmed + ${s.tentative} tentative, needs ${s.subsNeeded} more. Expect one escalation notice to the organizer.`
        : `Session ${s.id} (${s.label}): not short. Expect no notice.`
    )
  }
  summary.push(
    activeWaitlist === 0
      ? 'Waitlist sweep: no active waitlist broadcasts.'
      : `Waitlist sweep: ${activeWaitlist} active waitlist broadcast(s); ${overdueWaitlist} older than ${WAITLIST_WINDOW_HOURS_SPEC} hours and due to be closed and widened to all available players.`
  )
  summary.push('This cron sends a new notice every time it runs, so a manual re-run emails the organizer again.')

  return { today, tomorrow, sessions, activeWaitlist, overdueWaitlist, summary }
}

async function verify5pm({ startedAt, expected, outcome }) {
  const checks = []
  const o = outcome?.outcome // note: singular, unlike the other crons
  if (!o) {
    return [chk('Cron reported a result', 'fail', 'The response had no "outcome" object.')]
  }

  const shortSessions = expected.sessions.filter((s) => s.short)

  checks.push(
    o.sessionsChecked === expected.sessions.length
      ? chk('Sessions checked', 'pass', `${expected.sessions.length} closed session(s) dated tomorrow.`)
      : chk('Sessions checked', 'fail', `Expected ${expected.sessions.length}; the cron reports ${o.sessionsChecked}.`)
  )

  if (o.escalationsSent === shortSessions.length) {
    checks.push(chk('Escalation notices sent', 'pass', `${shortSessions.length} notice(s), one per short session. "Sent" means Resend accepted it; confirm delivery in the Resend dashboard.`))
  } else if (o.escalationsSent < shortSessions.length) {
    checks.push(chk('Escalation notices sent', 'warn', `${shortSessions.length} session(s) are short but only ${o.escalationsSent} notice(s) were accepted. Check that the organizer email setting is filled in and look at the Resend dashboard.`))
  } else {
    checks.push(chk('Escalation notices sent', 'fail', `${o.escalationsSent} notice(s) sent for ${shortSessions.length} short session(s).`))
  }

  const inconsistent = expected.sessions.reduce((n, s) => n + s.inconsistent, 0)
  checks.push(
    inconsistent === 0
      ? chk('Tentative rows are consistent', 'pass', 'Every row with court_assignment_status tentative also has status tentative.')
      : chk('Tentative rows are consistent', 'fail', `${inconsistent} row(s) have court_assignment_status tentative but a different status. The cron ignores these, so it can under-count short sessions.`)
  )

  // Waitlist sweep.
  const sweep = o.waitlistExpiry ?? {}
  checks.push(
    (sweep.errors ?? 0) === 0
      ? chk('Waitlist sweep ran without error', 'pass', `Expired ${sweep.expired ?? 0}, already resolved ${sweep.alreadyResolved ?? 0}.`)
      : chk('Waitlist sweep ran without error', 'fail', `The sweep reported ${sweep.errors} error(s). Look for "Waitlist-expiry backstop" in the Vercel logs.`)
  )

  const cutoffIso = new Date(startedAt.getTime() - WAITLIST_WINDOW_HOURS_SPEC * 3600 * 1000).toISOString()
  const { count: stillOverdue } = await supabaseAdmin
    .from('sub_requests')
    .select('id', { count: 'exact', head: true })
    .eq('request_type', 'waitlist')
    .eq('status', 'active')
    .lt('sent_at', cutoffIso)
  checks.push(
    (stillOverdue ?? 0) === 0
      ? chk('No overdue waitlist broadcast remains', 'pass', `No active waitlist broadcast is older than ${WAITLIST_WINDOW_HOURS_SPEC} hours.`)
      : chk('No overdue waitlist broadcast remains', 'fail', `${stillOverdue} active waitlist broadcast(s) are older than ${WAITLIST_WINDOW_HOURS_SPEC} hours after the sweep.`)
  )

  // Otherwise read-only: no new sub requests unless the sweep expanded one.
  const { count: newSubs } = await supabaseAdmin
    .from('sub_requests')
    .select('id', { count: 'exact', head: true })
    .gte('sent_at', startedAt.toISOString())
  if ((sweep.expired ?? 0) === 0) {
    checks.push(
      (newSubs ?? 0) === 0
        ? chk('No unexpected writes', 'pass', 'The sweep expired nothing and no sub request was created.')
        : chk('No unexpected writes', 'fail', `${newSubs} sub request(s) were created although this cron should only write when the waitlist sweep expires one.`)
    )
  } else {
    checks.push(chk('Sweep expansions', 'pass', `${sweep.expired} waitlist broadcast(s) expired; ${newSubs ?? 0} new sub request(s) created.`))
  }

  return checks
}

function describe5pm({ expected, outcome, checks }) {
  const o = outcome?.outcome
  const checkList = Array.isArray(checks) ? checks : []
  const attempted = Array.isArray(expected?.summary) ? expected.summary : []

  if (!o) {
    return {
      headline: 'The cron ran, but its result could not be summarized.',
      attempted,
      did: ['The response had no "outcome" object. See the raw response.'],
    }
  }

  const did = []
  did.push(
    o.sessionsChecked === 0
      ? 'Sessions: none were closed and dated tomorrow, so there was nothing to check.'
      : `Sessions: checked ${o.sessionsChecked} closed session(s) dated tomorrow.`
  )
  did.push(
    o.escalationsSent === 0
      ? 'Escalation: no notice was sent to the organizer.'
      : `Escalation: sent ${o.escalationsSent} notice(s) to the organizer.`
  )
  const sweep = o.waitlistExpiry ?? {}
  did.push(
    (sweep.errors ?? 0) > 0
      ? `Waitlist sweep: hit ${sweep.errors} error(s).`
      : `Waitlist sweep: expired ${sweep.expired ?? 0} broadcast(s), ${sweep.alreadyResolved ?? 0} already resolved.`
  )
  if (checkList.length > 0) {
    const passed = checkList.filter((c) => c.status === 'pass').length
    const warned = checkList.filter((c) => c.status === 'warn').length
    const failed = checkList.filter((c) => c.status === 'fail').length
    did.push(`Verification: ${passed} check(s) passed, ${warned} warning(s), ${failed} failed.`)
  }

  const headline =
    o.escalationsSent > 0
      ? `Emailed the organizer ${o.escalationsSent} escalation notice(s) for short session(s) tomorrow.`
      : o.sessionsChecked === 0
        ? 'No session is closed and dated tomorrow, so nothing was escalated.'
        : 'No session dated tomorrow is short, so nothing was escalated.'
  return { headline, attempted, did }
}

function nextSteps5pm({ expected }) {
  const sessions = expected?.sessions ?? []
  const shortOnes = sessions.filter((s) => s.short)
  return [
    {
      cron: 'daily-6pm-court-assignment',
      when: 'Tonight at 6:00 PM Mountain (run it manually any time after this).',
      expect:
        shortOnes.length > 0
          ? `For ${shortOnes.map((s) => `session ${s.id} (${s.label})`).join(', ')}: Procedure 2 runs, active sub requests close, and the organizer gets a court-assignment review email with the 8pm auto-cancel warning.`
          : sessions.length > 0
            ? 'No session is short. Procedure 2 still assigns court letters to sessions that lack them, and the organizer gets a review email.'
            : 'Nothing to do unless a session dated tomorrow exists.',
    },
  ]
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const GUIDES = {
  'daily-10am-fillin-expansion': {
    expect: expect10am,
    verify: verify10am,
    nextSteps: nextSteps10am,
    describe: describe10am,
  },
  'daily-5pm-escalation': {
    expect: expect5pm,
    verify: verify5pm,
    nextSteps: nextSteps5pm,
    describe: describe5pm,
  },
  'daily-8am': {
    expect: expectDaily8am,
    verify: verifyDaily8am,
    nextSteps: nextStepsDaily8am,
    describe: describeDaily8am,
  },
}

/** The guide for a cron, or null if none has been written yet (phase 1). */
export function getGuide(cronName) {
  return GUIDES[cronName] ?? null
}