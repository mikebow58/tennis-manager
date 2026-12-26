// lib/cron-log.js
//
// withCronLog(cronName, handler) -- records every authorized cron invocation
// in public.cron_run_log for the /admin/test-log page (Dec 26, 2026).
//
// USAGE (in a cron route.js)
//
//   async function handleDaily8am(request) { ...existing body, unchanged... }
//   export const GET = withCronLog('daily-8am', handleDaily8am)
//
// WHAT IT DOES, IN ORDER
//   1. Checks the CRON_SECRET bearer header itself. An unauthorized call is
//      passed straight to the handler (which returns its own 401) and is
//      never logged, so scanners cannot fill the table.
//   2. If a guide exists for this cron (lib/test-guide.js), takes the
//      read-only "expected" snapshot BEFORE the handler runs.
//   3. Runs the real handler, untouched.
//   4. Reads a CLONE of the response so the original goes back to the caller
//      exactly as the handler produced it.
//   5. If the handler finished within the time budget, runs the guide's
//      independent verification and computes next steps.
//   6. Inserts one cron_run_log row.
//
// SAFETY RULES (a log must never break a cron)
//   - Every logging step is inside try/catch. A failure becomes a console
//     warning, and the handler's response is returned regardless.
//   - If the handler itself throws, the failure is logged (verdict 'error')
//     and the same error is rethrown, so Vercel sees exactly what it saw
//     before this wrapper existed.
//   - VERIFY_TIME_BUDGET_MS: on the Hobby tier a function is cut off at
//     10 seconds, and the heaviest cron peaked near 6 seconds in the Sept
//     2026 load test. If the handler alone used more than the budget, the
//     verification step is skipped and noted in guide_note instead of
//     risking the run. The "expected" snapshot (taken before the handler)
//     is still stored.
//
// PRIVACY
//   Only counts, ids, dates and short check text are stored. See
//   lib/test-guide.js and the migration header.

import { supabaseAdmin } from '@/lib/supabase-admin'
import { getGuide, computeVerdict } from '@/lib/test-guide'

const VERIFY_TIME_BUDGET_MS = 7000

export function withCronLog(cronName, handler) {
  return async function loggedHandler(request) {
    // 1. Unauthorized calls: let the handler reject them; log nothing.
    const authHeader = request.headers.get('authorization')
    if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
      return handler(request)
    }

    const startedAt = new Date()
    const t0 = Date.now()
    const trigger = (request.headers.get('user-agent') ?? '').toLowerCase().includes('vercel-cron')
      ? 'vercel-cron'
      : 'manual'

    const guide = getGuide(cronName)
    let expected = null
    const guideNotes = []

    // 2. Expected snapshot, before anything changes.
    if (guide) {
      try {
        expected = await guide.expect({ now: startedAt })
      } catch (err) {
        console.warn(`[cron-log] ${cronName}: expect() failed:`, err)
        guideNotes.push(`expected snapshot failed: ${err.message}`)
      }
    }

    // 3. The real handler.
    let response = null
    let thrown = null
    try {
      response = await handler(request)
    } catch (err) {
      thrown = err
    }

    const handlerMs = Date.now() - t0

    // 4. Read what the cron reported, from a clone.
    let outcome = null
    let httpStatus = null
    if (response) {
      httpStatus = response.status
      try {
        const text = await response.clone().text()
        try {
          outcome = JSON.parse(text)
        } catch {
          outcome = { raw: text.slice(0, 500) }
        }
      } catch (err) {
        guideNotes.push(`could not read response body: ${err.message}`)
      }
    } else if (thrown) {
      outcome = { thrown: String(thrown?.message ?? thrown).slice(0, 500) }
    }

    // 5. Verification and next steps.
    let checks = null
    let nextSteps = null
    const handlerOk = !thrown && httpStatus >= 200 && httpStatus < 300

    if (guide && expected && handlerOk) {
      if (handlerMs > VERIFY_TIME_BUDGET_MS) {
        guideNotes.push(
          `verification skipped: the cron itself used ${handlerMs}ms (budget ${VERIFY_TIME_BUDGET_MS}ms)`
        )
      } else {
        try {
          checks = await guide.verify({ startedAt, expected, outcome })
        } catch (err) {
          console.warn(`[cron-log] ${cronName}: verify() failed:`, err)
          guideNotes.push(`verification failed to run: ${err.message}`)
        }
      }
      try {
        nextSteps = guide.nextSteps({ expected, outcome })
      } catch (err) {
        guideNotes.push(`next steps failed: ${err.message}`)
      }
    }

    let verdict = 'n/a'
    if (!handlerOk) verdict = 'error'
    else if (checks) verdict = computeVerdict(checks)

    // 6. Write the row. Never allowed to throw.
    try {
      const { error } = await supabaseAdmin.from('cron_run_log').insert({
        cron_name: cronName,
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
        elapsed_ms: Date.now() - t0,
        http_status: httpStatus,
        outcome,
        expected,
        checks,
        verdict,
        guide_note: guideNotes.length > 0 ? guideNotes.join('; ').slice(0, 1000) : null,
        next_steps: nextSteps,
        trigger,
      })
      if (error) console.warn(`[cron-log] ${cronName}: insert failed:`, error.message)
    } catch (err) {
      console.warn(`[cron-log] ${cronName}: insert threw:`, err)
    }

    // Behave exactly as the bare handler would have.
    if (thrown) throw thrown
    return response
  }
}