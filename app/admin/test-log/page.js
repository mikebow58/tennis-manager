/**
 * /admin/test-log
 *
 * Cron test log (Dec 26, 2026). Shows, for the testing phase:
 *   1. RUN NEXT (only when TGM_TEST_MODE = 'true'): the next scheduled runs
 *      in Mountain time (read from vercel.json, so they cannot drift from the
 *      real schedule), the manual command for each, and for guided crons what
 *      the cron would do if run right now.
 *   2. RECENT RUNS: the last 25 logged runs, newest first. Each expands to
 *      show what was expected before the run, what the cron actually
 *      returned, the independent verification checks, and what to run next.
 *
 * Runs are written by withCronLog() (lib/cron-log.js). Guides live in
 * lib/test-guide.js; only daily-8am has one in phase 1, so other crons show
 * their outcome and timing with an "n/a" verdict.
 *
 * REVISION (Dec 26, 2026 -- plain-English runs):
 *   Each run used to be a collapsed row that needed expanding, and then
 *   showed raw JSON. Each run is now a card with a one-line headline, then
 *   "What it set out to do", "What it actually did" and the checks, visible
 *   without expanding for the three most recent runs (older runs collapse).
 *   The raw JSON is kept in a nested "Raw response" disclosure. The wording
 *   comes from the guide's pure describe() function (lib/test-guide.js),
 *   computed at render time from the stored expected/outcome/checks, so
 *   runs logged before this change also benefit. Crons without a guide yet
 *   fall back to their one-line description plus the HTTP status and timing.
 *   TGM_TEST_MODE is now compared case-insensitively ("True" works).
 *
 * REVISION (Dec 27, 2026): every cron now has a guide, so the "Run next"
 *   live expectations are collapsed (one line each, click to expand), and a
 *   run with verdict "error" gets an explicit headline.
 *
 * Auth: same pattern as the approve page -- createClient() from
 * supabase-server.js to require the organizer's session, then supabaseAdmin
 * for the queries.
 *
 * Why the schedule times can look "off": vercel.json is written in UTC for
 * MDT. This page formats each run in Mountain time as it actually falls, so
 * in winter (MST) daily-8am shows 7:00 AM. That is the known DST drift, made
 * visible on purpose.
 *
 * Tables read: cron_run_log (and, through guides, sessions/availability/weeks)
 */

import { createClient } from '@/lib/supabase-server'
import { redirect } from 'next/navigation'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { getGuide, CRON_DESCRIPTIONS } from '@/lib/test-guide'
import { getUpcomingRuns, formatMountain } from '@/lib/cron-schedule'
import vercelConfig from '../../../vercel.json'

export const dynamic = 'force-dynamic'

const VERDICT_STYLES = {
  pass: 'bg-green-100 text-green-800',
  warn: 'bg-amber-100 text-amber-800',
  fail: 'bg-red-100 text-red-800',
  error: 'bg-red-100 text-red-800',
  'n/a': 'bg-gray-100 text-gray-600',
}

const CHECK_STYLES = {
  pass: 'text-green-700',
  warn: 'text-amber-700',
  fail: 'text-red-700',
  skipped: 'text-gray-500',
}

const CHECK_MARKS = { pass: '✓', warn: '!', fail: '✗', skipped: '–' }

function Pill({ verdict }) {
  return (
    <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${VERDICT_STYLES[verdict] ?? VERDICT_STYLES['n/a']}`}>
      {verdict}
    </span>
  )
}

export default async function TestLogPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const testMode = (process.env.TGM_TEST_MODE ?? '').trim().toLowerCase() === 'true'
  const now = new Date()

  // ── Recent runs ──────────────────────────────────────────────────────────
  const { data: runs, error: runsError } = await supabaseAdmin
    .from('cron_run_log')
    .select('*')
    .order('started_at', { ascending: false })
    .limit(25)

  // ── Run-next panel data (test mode only) ─────────────────────────────────
  let upcoming = []
  let liveExpectations = []
  if (testMode) {
    upcoming = getUpcomingRuns(vercelConfig.crons, now, 8)

    const guided = Object.keys(CRON_DESCRIPTIONS).filter((name) => getGuide(name))
    liveExpectations = await Promise.all(
      guided.map(async (name) => {
        try {
          const expected = await getGuide(name).expect({ now })
          return { name, summary: expected.summary ?? [], error: null }
        } catch (err) {
          return { name, summary: [], error: err.message }
        }
      })
    )
  }

  return (
    <div className="min-h-screen bg-[#f1efe9]">

      {/* ── Header ── */}
      <div className="bg-[#0f172a] px-4 md:px-8 py-5">
        <div className="max-w-3xl mx-auto">
          <a href="/" className="text-xs text-slate-400 hover:text-slate-200 mb-2 inline-block">
            ← Dashboard
          </a>
          <h1 className="text-xl font-semibold text-white">Cron test log</h1>
          <p className="text-xs text-slate-300 mt-0.5">
            What each cron was supposed to do, what it did, and what to run next.
          </p>
        </div>
      </div>

      <div className="px-4 md:px-8 py-6 max-w-3xl mx-auto space-y-6">

        {/* ── Run next ── */}
        {testMode ? (
          <section className="bg-white rounded-xl border border-gray-200 p-4 space-y-4">
            <h2 className="text-sm font-semibold text-gray-900">Run next</h2>

            {liveExpectations.map((g) => (
              <details key={g.name} className="text-sm">
                <summary className="cursor-pointer text-gray-900">
                  If you run{' '}
                  <code className="bg-gray-100 px-1.5 py-0.5 rounded text-xs">cron {g.name}</code>{' '}
                  right now
                </summary>
                {g.error ? (
                  <p className="text-red-700 text-xs mt-1">Could not compute: {g.error}</p>
                ) : (
                  <ul className="list-disc ml-5 mt-1 space-y-1 text-gray-700">
                    {g.summary.map((line, i) => <li key={i}>{line}</li>)}
                  </ul>
                )}
              </details>
            ))}

            <div>
              <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                Scheduled next (Mountain time)
              </p>
              <ul className="space-y-2">
                {upcoming.map((run, i) => (
                  <li key={i} className="text-sm">
                    <span className="text-gray-900">{formatMountain(run.at)}</span>
                    {' · '}
                    <code className="bg-gray-100 px-1.5 py-0.5 rounded text-xs">{run.name}</code>
                    <span className="block text-xs text-gray-500 mt-0.5">
                      {CRON_DESCRIPTIONS[run.name] ?? ''}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-gray-500 mt-2">
                Scheduled runs only fire on the production deployment. In dev, run them yourself with the command shown.
              </p>
            </div>
          </section>
        ) : (
          <p className="text-xs text-gray-500">
            The run-next guidance is hidden because TGM_TEST_MODE is not set to true in this environment.
          </p>
        )}

        {/* ── Recent runs ── */}
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-900">Recent runs</h2>

          {runsError && (
            <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl px-4 py-3 text-sm">
              Could not read cron_run_log: {runsError.message}. If the table does not exist yet, apply
              migration 20261226120000_create_cron_run_log.sql on the dev database.
            </div>
          )}

          {!runsError && (runs ?? []).length === 0 && (
            <p className="text-sm text-gray-500">
              No runs logged yet. Run a wrapped cron (daily-8am) and refresh this page.
            </p>
          )}

          {(runs ?? []).map((run, index) => {
            const checks = Array.isArray(run.checks) ? run.checks : []
            const nextSteps = Array.isArray(run.next_steps) ? run.next_steps : []

            // Plain-English report: from the guide if there is one, else a
            // generic fallback built from what the wrapper recorded.
            const guide = getGuide(run.cron_name)
            let report = null
            try {
              report = guide?.describe
                ? guide.describe({ expected: run.expected, outcome: run.outcome, checks })
                : null
            } catch {
              report = null
            }
            if (!report) {
              report = {
                headline:
                  run.verdict === 'error'
                    ? 'The cron reported an error. See the raw response below.'
                    : 'The cron ran. A detailed guide for this cron has not been written yet.',
                attempted: [CRON_DESCRIPTIONS[run.cron_name] ?? 'No description for this cron yet.'],
                did: [
                  `Returned HTTP ${run.http_status ?? '?'} in ${run.elapsed_ms ?? '?'} ms. Its own result is in the raw response below.`,
                ],
              }
            }

            // An errored run (non-2xx response or a thrown error) has no
            // verification, so say so plainly instead of the guide's generic
            // "could not be summarized" line.
            if (run.verdict === 'error') {
              report = {
                ...report,
                headline: `The cron returned an error (HTTP ${run.http_status ?? '?'}). See the raw response and the Vercel logs.`,
              }
            }

            return (
              <details
                key={run.id}
                open={index < 3}
                className="bg-white rounded-xl border border-gray-200"
              >
                <summary className="px-4 py-3 cursor-pointer space-y-1">
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Pill verdict={run.verdict} />
                    <span className="font-medium text-sm text-gray-900">{run.cron_name}</span>
                    <span className="text-xs text-gray-500">
                      {formatMountain(new Date(run.started_at))}
                      {' · '}
                      {run.elapsed_ms != null ? `${run.elapsed_ms} ms` : ''}
                      {' · '}
                      {run.trigger ?? ''}
                    </span>
                  </span>
                  <span className="block text-sm text-gray-700">{report.headline}</span>
                </summary>

                <div className="px-4 pb-4 space-y-4 text-sm border-t border-gray-100 pt-3">

                  {run.guide_note && (
                    <p className="text-xs text-amber-800 bg-amber-50 rounded-lg px-3 py-2">
                      {run.guide_note}
                    </p>
                  )}

                  <div>
                    <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                      What it set out to do
                    </p>
                    <ul className="list-disc ml-5 space-y-1 text-gray-700">
                      {report.attempted.map((line, i) => <li key={i}>{line}</li>)}
                    </ul>
                  </div>

                  <div>
                    <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                      What it actually did
                    </p>
                    <ul className="list-disc ml-5 space-y-1 text-gray-700">
                      {report.did.map((line, i) => <li key={i}>{line}</li>)}
                    </ul>
                  </div>

                  {checks.length > 0 && (
                    <div>
                      <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                        Checks
                      </p>
                      <ul className="space-y-1.5">
                        {checks.map((c, i) => (
                          <li key={i} className="flex gap-2">
                            <span className={`font-mono ${CHECK_STYLES[c.status] ?? ''}`}>
                              {CHECK_MARKS[c.status] ?? '?'}
                            </span>
                            <span>
                              <span className="text-gray-900">{c.name}</span>
                              <span className="block text-xs text-gray-600">{c.detail}</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {nextSteps.length > 0 && (
                    <div>
                      <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                        Next
                      </p>
                      <ul className="space-y-2">
                        {nextSteps.map((n, i) => (
                          <li key={i}>
                            <code className="bg-gray-100 px-1.5 py-0.5 rounded text-xs">{n.cron}</code>
                            <span className="block text-xs text-gray-500 mt-0.5">{n.when}</span>
                            <span className="block text-gray-700">{n.expect}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <details>
                    <summary className="text-xs text-gray-500 cursor-pointer">Raw response</summary>
                    <pre className="bg-gray-50 rounded-lg p-3 text-xs overflow-x-auto mt-2">
                      {JSON.stringify(run.outcome, null, 2)}
                    </pre>
                  </details>
                </div>
              </details>
            )
          })}
        </section>
      </div>
    </div>
  )
}