// lib/email.js
// Single source of truth for all outbound email in the Tennis Group Manager.
// All sends — player-facing and organizer-facing — must go through this file.
// No email is ever sent from an API route or cron directly.
//
// DEV EMAIL SAFETY:
// If DEV_EMAIL_OVERRIDE is set in the environment, ALL outbound emails
// (both player-facing and organizer-facing) are redirected to that address.
// Set this on the dev branch in Vercel to prevent any email reaching real
// players or the organizer during V2 development and testing.
//
// REVISION (Oct 30, 2026 — split-location day sweep):
// SYMPTOM: many emails named a venue ("at Memorial Park") or printed a
// Location row even on a split-location day, where the venue a player will
// actually play at is not known until court assignment is approved/sent.
// ROOT CAUSE: every function that names a venue assumed locationName was a
// non-empty string. Callers read it straight off the session record, which on
// a split day is an arbitrary per-session guess (greedy fill decides which
// session record a player lands on).
// FIX: callers now pass locationName = null on split days (see
// getVenueForEmail in lib/day-capacity.js). Every function below that names
// a venue now treats null/empty as "venue not decided yet" and omits the
// "at <venue>" wording or the Location row, via two small helpers:
//   atVenue(locationName)        -> " at <venue>" or ""
//   sessionLineVenue(locationName) -> " · <venue>" or ""
// Player-facing functions whose message is mainly about details (confirmed
// reminder, tentative-promoted, court details without a court number) also
// add a sentence saying location and court will follow in a later email.
// Emails sent AFTER assignment (sendCourtAssignmentDetailsFull and similar)
// carry the per-player assigned venue and are unchanged in behavior.
// The governing rule applies to organizer-facing emails too ("neither
// players nor the organizer know which venue..."), so those are null-safe
// as well. Single-session days are unchanged: locationName is still passed
// and the wording is identical to before.
// NOTE: the legacy '?? "TBD"' fallbacks in callers were removed on purpose;
// a null venue must not become the literal text "TBD".
//
// REVISION (Nov 17, 2026 — signup send moved from Friday 9:30am to Wednesday
// 6:00pm so Monday/Tuesday sessions get the same signup window as other days):
// SYMPTOM: organizer emails hardcoded "Friday" ("before Friday's signup send",
// "Signup links go out on Friday", "tomorrow morning", "sent automatically on
// Friday morning"), and the player signup emails said "sign up for tennis this
// week" — which is wrong when the email arrives Wednesday evening, because the
// signup is for the FOLLOWING week.
// FIX: the organizer copy now reads the send day/time from
// lib/signup-schedule.js (SIGNUP_SEND_LABEL, e.g. "Wednesday at 6:00pm"), the
// single code-side source that must match the weekly-signup-send schedule in
// vercel.json. The urgent reminder (sent the morning of the send) says "today
// at 6:00pm" and its subject ends "today" instead of "before tomorrow". The
// player signup emails (sendSignupRequest, sendSignupRequestBatch) now say
// "for the week of <date>" (subject: "Sign up for tennis — week of <date>")
// and the button reads "Choose your days" instead of "Sign up for this week".
//
// PRIOR REVISION (Sept 2026 session — Player page build):
// Added a shared buildFooterHtml() helper and wired an optional
// `playerPageUrl` (pointing at /signup/${token} — the permanent, non-
// rotating "Player page," per organizer decision, state handoff Sept 11
// 2026) into every player-facing send function's footer. No new route was
// built — /signup/[token] itself now does double duty as the year-round
// status/portal destination.
//
// BUG FIX FOUND DURING THAT WORK (separate from the portal-link deferral):
// several player-facing functions receive a `cancelUrl` from their caller
// that was being built as `${baseUrl}/portal/${token}` — not just pointing
// at the deferred (and now permanently-not-built) /portal route, but
// pointing there where a genuine per-session CANCEL action was intended.
// The real cancel route is `/cancel/${token}/${sessionId}` (confirmed
// correct and already in use this way in lib/sub-requests.js). This file
// doesn't construct cancelUrl itself — that happens in each caller — but
// the callers touched that session (daily-8am, daily-8pm-backstop) have
// been fixed accordingly. Any other caller still passing a `/portal/...`
// cancelUrl has the same bug and needs the same fix when next touched.
//
// Renamed `portalUrl` -> `playerPageUrl` on the two functions that already
// had a portal-style footer link (sendSignupRequestBatch,
// sendWaitlistSpotOpenedToConfirmed) for naming consistency with the
// Player page decision. Both callers were available that session and have
// been updated to match.
//
// PRIOR REVISION (Sept 2026 session — contact page security review):
// sendPlayerContactSubmission removed. The contact FORM and its POST
// endpoint (app/api/contact/route.js) were retired: unauthenticated
// free-text submission had no rate limiting (spam vector) and interpolated
// senderName/senderEmail/message directly into the outbound HTML with no
// escaping (HTML/email-injection vector, worst in anonymous mode where
// those fields were fully attacker-controlled). Replaced with a static
// contact-info page — see app/contact/page.js.

import { Resend } from 'resend'
import { SIGNUP_SEND_LABEL, SIGNUP_SEND_TIME_LABEL } from '@/lib/signup-schedule'

const resend = new Resend(process.env.RESEND_API_KEY)

// If DEV_EMAIL_OVERRIDE is set, all emails are redirected to this address.
// This covers both single-recipient sends and batch builds.
const DEV_OVERRIDE = process.env.DEV_EMAIL_OVERRIDE || null

/**
 * Resolves the actual recipient address for a single-recipient send.
 * In dev (DEV_EMAIL_OVERRIDE set), returns the override address.
 * In production, returns the intended address unchanged.
 * @param {string} intendedEmail
 * @returns {string}
 */
function resolveRecipient(intendedEmail) {
  if (DEV_OVERRIDE) {
    return DEV_OVERRIDE
  }
  return intendedEmail
}

/**
 * Oct 30, 2026: " at <venue>" when a venue is known, "" when it is not
 * (split-location day, or lookup error upstream). Safe to drop straight into
 * a sentence: `for <strong>${date}</strong>${atVenue(locationName)}.`
 * @param {string|null|undefined} locationName
 * @returns {string}
 */
function atVenue(locationName) {
  return locationName ? ` at ${locationName}` : ''
}

/**
 * Oct 30, 2026: " · <venue>" for the organizer-facing "date · time · venue"
 * summary lines. "" when the venue is not known yet.
 * @param {string|null|undefined} locationName
 * @returns {string}
 */
function sessionLineVenue(locationName) {
  return locationName ? ` · ${locationName}` : ''
}

/**
 * Oct 30, 2026: the labeled "Location" row used in player detail boxes.
 * Returns '' when no venue is known so the box simply has no Location row.
 * @param {string|null|undefined} locationName
 * @param {string} [marginBottom] - CSS margin-bottom for the row wrapper
 * @returns {string}
 */
function locationRowHtml(locationName, marginBottom = '0') {
  if (!locationName) return ''
  return `
            <div style="margin-bottom: ${marginBottom};">
              <span style="color: #888; font-size: 13px;">Location</span><br/>
              <span style="color: #111; font-weight: 500;">${locationName}</span>
            </div>`
}

/**
 * Shared footer builder for player-facing emails. Composes whichever
 * pieces the caller has available — a per-session cancel action link
 * and/or the permanent Player page bookmark link — into one consistent
 * footer block. Returns an empty string if neither is provided, so it's
 * always safe to call even from functions where a caller hasn't been
 * updated to pass playerPageUrl yet.
 *
 * @param {object} params
 * @param {string} [params.cancelUrl] - per-session cancel action link
 * @param {string} [params.playerPageUrl] - permanent /signup/${token} link
 * @returns {string} HTML block, or '' if nothing to render
 */
function buildFooterHtml({ cancelUrl, playerPageUrl } = {}) {
  if (!cancelUrl && !playerPageUrl) return ''

  const cancelHtml = cancelUrl
    ? `<a href="${cancelUrl}" style="color: #888; font-size: 12px;">Can't make it? Cancel your spot</a>`
    : ''

  const playerPageHtml = playerPageUrl
    ? `
      <p style="color: #aaa; font-size: 12px; margin: ${cancelUrl ? '12px' : '0'} 0 0 0;">
        Your personal tennis page — bookmark it for quick access anytime:<br/>
        <a href="${playerPageUrl}" style="color: #2563eb;">${playerPageUrl}</a>
      </p>`
    : ''

  return `
    <div style="margin-top: 32px; padding-top: 16px; border-top: 1px solid #eee;">
      ${cancelHtml}
      ${playerPageHtml}
    </div>
  `
}

// ---------------------------------------------------------------------------
// EXISTING FUNCTIONS — unchanged from V1 except DEV_OVERRIDE applied,
// an optional playerPageUrl footer wired in, and (Oct 30) null-safe venue.
// ---------------------------------------------------------------------------

/**
 * Single personalised signup link email to one player.
 * NOTE: known caller is app/api/players/[id]/resend-signup/route.js (one-off
 * signup resend) — not confirmed passing playerPageUrl yet as of that
 * revision; file wasn't available. Safe either way — param is
 * optional and no-ops if omitted.
 */
export async function sendSignupRequest({ playerName, playerEmail, signupUrl, weekLabel, playerPageUrl }) {
  const to = resolveRecipient(playerEmail)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Sign up for tennis — week of ${weekLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Hi ${playerName},</h2>
        <p style="color: #444; line-height: 1.6;">
          It's time to sign up for tennis for the week of ${weekLabel}. Tap the button
          below to select the days you want to play.
        </p>
        <div style="margin: 32px 0;">
          <a href="${signupUrl}"
            style="background: #16a34a; color: white; padding: 12px 24px;
            border-radius: 8px; text-decoration: none; font-weight: 500;">
            Choose your days
          </a>
        </div>
        <p style="color: #888; font-size: 13px;">
          Or copy this link into your browser:<br/>
          <a href="${signupUrl}" style="color: #2563eb;">${signupUrl}</a>
        </p>
        ${buildFooterHtml({ playerPageUrl })}
      </div>
    `
  })

  if (error) {
    console.error('sendSignupRequest error:', error)
    return false
  }
  return true
}

/**
 * Single reminder email to one player (legacy V1-style; superseded for
 * batch sends by sendConfirmedReminderBatch() / sendTentativeReminderBatch()).
 * playerPageUrl is optional here since this function is believed to have
 * no remaining active callers — added for consistency, not urgency.
 * Oct 30: `location` may be null/empty — the Location row is then omitted.
 */
export async function sendReminder({ playerName, playerEmail, sessionDate, startTime, location, notes, cancelUrl, playerPageUrl }) {
  const to = resolveRecipient(playerEmail)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Tennis reminder — ${sessionDate}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">See you out there, ${playerName}!</h2>
        <p style="color: #444; line-height: 1.6;">
          Just a reminder that you're signed up for tennis on <strong>${sessionDate}</strong>.
        </p>
        <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 24px 0;">
          <div style="margin-bottom: ${location ? '8px' : '0'};">
            <span style="color: #888; font-size: 13px;">Time</span><br/>
            <span style="color: #111; font-weight: 500;">${startTime}</span>
          </div>
          ${locationRowHtml(location)}
        </div>
        ${notes ? `<p style="color: #444; font-size: 14px;">${notes}</p>` : ''}
        ${buildFooterHtml({ cancelUrl, playerPageUrl })}
      </div>
    `
  })

  if (error) {
    console.error('sendReminder error:', error)
    return false
  }
  return true
}

export async function sendCancellationNotice({ adminEmail, playerName, sessionDate, location }) {
  const rawTo = adminEmail.includes(',')
    ? adminEmail.split(',').map(e => e.trim())
    : adminEmail
  const to = DEV_OVERRIDE ? DEV_OVERRIDE : rawTo

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Cancellation — ${playerName} · ${sessionDate}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Cancellation notice</h2>
        <p style="color: #444; line-height: 1.6;">
          <strong>${playerName}</strong> has cancelled their spot for
          <strong>${sessionDate}</strong>${atVenue(location)}.
        </p>
        <p style="color: #444; line-height: 1.6;">
          You may need to find a replacement or adjust the lineup.
        </p>
      </div>
    `
  })

  if (error) {
    console.error('sendCancellationNotice error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — WEEK CREATION NOTIFICATIONS (used by monday_week_creation cron)
// Organizer-facing — no Player page footer needed.
// ---------------------------------------------------------------------------

export async function sendWeekCreatedNotification({ adminEmail, weekId, weekLabel, approvalUrl }) {
  const to = DEV_OVERRIDE ? DEV_OVERRIDE : adminEmail

  console.log(`sendWeekCreatedNotification: sending to ${to} for week ${weekId}`)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `New week ready for approval — ${weekLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">New week created</h2>
        <p style="color: #444; line-height: 1.6;">
          The week of <strong>${weekLabel}</strong> has been automatically created
          from your default sessions. Please review and approve it before the
          signup links go out on ${SIGNUP_SEND_LABEL}.
        </p>
        <div style="margin: 32px 0;">
          <a href="${approvalUrl}"
            style="background: #16a34a; color: white; padding: 12px 24px;
            border-radius: 8px; text-decoration: none; font-weight: 500;">
            Review and approve
          </a>
        </div>
        <p style="color: #888; font-size: 13px;">
          Or copy this link into your browser:<br/>
          <a href="${approvalUrl}" style="color: #2563eb;">${approvalUrl}</a>
        </p>
      </div>
    `
  })

  if (error) {
    console.error('sendWeekCreatedNotification error:', error)
    return false
  }
  return true
}

export async function sendWeekDumpedNotification({ adminEmail, dumpedWeekLabel }) {
  const to = DEV_OVERRIDE ? DEV_OVERRIDE : adminEmail

  console.log(`sendWeekDumpedNotification: sending to ${to} for dumped week ${dumpedWeekLabel}`)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Prior week auto-deleted — ${dumpedWeekLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Prior week was auto-deleted</h2>
        <p style="color: #444; line-height: 1.6;">
          The week of <strong>${dumpedWeekLabel}</strong> was still waiting for approval
          when this week's auto-creation ran. It has been automatically deleted.
        </p>
        <p style="color: #444; line-height: 1.6;">
          A new week has been created for this cycle and is ready for your review.
        </p>
      </div>
    `
  })

  if (error) {
    console.error('sendWeekDumpedNotification error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — APPROVAL REMINDER NOTIFICATIONS (organizer-facing — no change)
// ---------------------------------------------------------------------------

export async function sendApprovalReminderNotification({ adminEmail, weekLabel, approvalUrl }) {
  const to = DEV_OVERRIDE ? DEV_OVERRIDE : adminEmail

  console.log(`sendApprovalReminderNotification: sending to ${to} for week ${weekLabel}`)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Reminder: week of ${weekLabel} needs your approval`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Approval reminder</h2>
        <p style="color: #444; line-height: 1.6;">
          The week of <strong>${weekLabel}</strong> is still waiting for your approval.
          Signup links go out on ${SIGNUP_SEND_LABEL} — please review and approve before then.
        </p>
        <div style="margin: 32px 0;">
          <a href="${approvalUrl}"
            style="background: #16a34a; color: white; padding: 12px 24px;
            border-radius: 8px; text-decoration: none; font-weight: 500;">
            Review and approve
          </a>
        </div>
        <p style="color: #888; font-size: 13px;">
          Or copy this link into your browser:<br/>
          <a href="${approvalUrl}" style="color: #2563eb;">${approvalUrl}</a>
        </p>
      </div>
    `
  })

  if (error) {
    console.error('sendApprovalReminderNotification error:', error)
    return false
  }
  return true
}

export async function sendUrgentApprovalReminderNotification({ adminEmail, weekLabel, approvalUrl }) {
  const to = DEV_OVERRIDE ? DEV_OVERRIDE : adminEmail

  console.log(`sendUrgentApprovalReminderNotification: sending to ${to} for week ${weekLabel}`)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `URGENT: approve the week of ${weekLabel} today`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #dc2626; margin-bottom: 8px;">Action required today</h2>
        <p style="color: #444; line-height: 1.6;">
          The week of <strong>${weekLabel}</strong> has not been approved yet.
          Signup links go out today at ${SIGNUP_SEND_TIME_LABEL} — if the week is not approved by then,
          the automated send will be skipped and players will not receive their signup links.
        </p>
        <div style="margin: 32px 0;">
          <a href="${approvalUrl}"
            style="background: #dc2626; color: white; padding: 12px 24px;
            border-radius: 8px; text-decoration: none; font-weight: 500;">
            Approve now
          </a>
        </div>
        <p style="color: #888; font-size: 13px;">
          Or copy this link into your browser:<br/>
          <a href="${approvalUrl}" style="color: #2563eb;">${approvalUrl}</a>
        </p>
      </div>
    `
  })

  if (error) {
    console.error('sendUrgentApprovalReminderNotification error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// BATCH HELPER — all multi-recipient sends must use this
// ---------------------------------------------------------------------------

async function sendBatchChunk(emails) {
  const { data, error } = await resend.batch.send(emails)

  if (error) {
    console.error('sendBatchChunk error:', error)
    return { sent: 0, failed: emails.length }
  }

  const sentCount = Array.isArray(data) ? data.length : (data?.data?.length ?? emails.length)
  return { sent: sentCount, failed: emails.length - sentCount }
}

export async function sendEmailBatch(emails) {
  const CHUNK_SIZE = 100

  const resolvedEmails = DEV_OVERRIDE
    ? emails.map(e => ({ ...e, to: DEV_OVERRIDE }))
    : emails

  const results = { sent: 0, failed: 0 }

  for (let i = 0; i < resolvedEmails.length; i += CHUNK_SIZE) {
    const chunk = resolvedEmails.slice(i, i + CHUNK_SIZE)
    const { sent, failed } = await sendBatchChunk(chunk)
    results.sent += sent
    results.failed += failed
  }

  return results
}

/**
 * `portalUrl` was renamed to `playerPageUrl` on the per-player payload
 * shape (Sept 2026), for naming consistency with the Player page decision.
 * Both known callers (friday-signup-send cron, and the refactored
 * /api/send-signup-requests route) were updated to match.
 */
export async function sendSignupRequestBatch(players, weekLabel) {
  const devOverride = process.env.DEV_EMAIL_OVERRIDE || null

  const emails = players.map((player) => ({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: devOverride || player.playerEmail,
    subject: `Sign up for tennis — week of ${weekLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Hi ${player.playerFirstName},</h2>
        <p style="color: #444; line-height: 1.6;">
          It's time to sign up for tennis for the week of ${weekLabel}. Tap the button
          below to choose the days you want to play.
        </p>

        <div style="margin: 32px 0;">
          <a href="${player.signupUrl}"
             style="background: #16a34a; color: white; padding: 12px 24px;
                    border-radius: 8px; text-decoration: none; font-weight: 500;">
            Choose your days
          </a>
        </div>

        <p style="color: #888; font-size: 13px;">
          Or copy this link into your browser:<br/>
          <a href="${player.signupUrl}" style="color: #2563eb;">${player.signupUrl}</a>
        </p>

        ${buildFooterHtml({ playerPageUrl: player.playerPageUrl })}
      </div>
    `,
  }))

  return sendEmailBatch(emails)
}

export async function sendSignupSkippedNotification({ adminEmail, weekLabel, weekId }) {
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL
  const approvalUrl = `${baseUrl}/admin/weeks/${weekId}/approve`

  const devOverride = process.env.DEV_EMAIL_OVERRIDE || null

  const resolvedTo = devOverride
    ? devOverride
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: resolvedTo,
    subject: `Signup send skipped — week of ${weekLabel} still needs approval`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Signup send skipped</h2>

        <p style="color: #444; line-height: 1.6;">
          The automated signup send for the week of <strong>${weekLabel}</strong>
          was skipped because the week hasn't been approved yet.
          <strong>Players have not been notified.</strong>
        </p>

        <p style="color: #444; line-height: 1.6;">
          To approve the week and send signup links now:
        </p>

        <div style="margin: 32px 0;">
          <a href="${approvalUrl}"
             style="background: #dc2626; color: white; padding: 12px 24px;
                    border-radius: 8px; text-decoration: none; font-weight: 500;">
            Approve and send now
          </a>
        </div>

        <p style="color: #888; font-size: 13px;">
          Or copy this link into your browser:<br/>
          <a href="${approvalUrl}" style="color: #2563eb;">${approvalUrl}</a>
        </p>
      </div>
    `,
  })

  if (error) {
    console.error('Signup skipped notification error:', error)
    return false
  }

  return true
}

export async function sendWeekApprovedNotification({ adminEmail, weekLabel, weekId }) {
  const recipient = DEV_OVERRIDE || (adminEmail.includes(',')
    ? adminEmail.split(',').map((e) => e.trim())
    : adminEmail)

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendWeekApprovedNotification redirected to ${DEV_OVERRIDE}`)
  }

  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'https://gtcourts.com'
  const approveUrl = `${baseUrl}/admin/weeks/${weekId}/approve`

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: recipient,
    subject: `Week approved — ${weekLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Week approved</h2>
        <p style="color: #444; line-height: 1.6;">
          The week of <strong>${weekLabel}</strong> has been approved.
          Signup links will be sent automatically on ${SIGNUP_SEND_LABEL}.
        </p>
        <p style="color: #444; line-height: 1.6;">
          You can still edit sessions or send signup links early from the approval page.
        </p>
        <div style="margin: 32px 0;">
          <a href="${approveUrl}"
             style="background: #16a34a; color: white; padding: 12px 24px;
                    border-radius: 8px; text-decoration: none; font-weight: 500;">
            View week
          </a>
        </div>
        <p style="color: #888; font-size: 13px;">
          Or copy this link:<br/>
          <a href="${approveUrl}" style="color: #2563eb;">${approveUrl}</a>
        </p>
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendWeekApprovedNotification error:', error)
    return false
  }

  return true
}

// ---------------------------------------------------------------------------
// V2 — REMINDER EMAILS (used by daily_8am cron, Check B)
// Each player payload carries a playerPageUrl field (set by daily-8am to
// /signup/${token}) in addition to cancelUrl (/cancel/${token}/${sessionId}).
//
// Oct 30, 2026: confirmed payloads may now carry locationName = null (split
// day) plus a deadlineLabel. When there is no venue, the Location row is
// omitted and a sentence says court and location will be sent by 8:00pm
// <deadlineLabel> (Automation Logic 2.1, "Confirmed / Multi-location").
// ---------------------------------------------------------------------------

export async function sendConfirmedReminderBatch(players) {
  const emails = players.map((player) => {
    const rosterHtml = Array.isArray(player.rosterNames) && player.rosterNames.length > 0
      ? `
        <div style="margin: 16px 0;">
          <span style="color: #888; font-size: 13px; display: block; margin-bottom: 6px;">
            Who's playing
          </span>
          <span style="color: #111; font-size: 14px; line-height: 1.6;">
            ${player.rosterNames.join(', ')}
          </span>
        </div>
      `
      : ''

    const hasVenue = Boolean(player.locationName)

    const deferredLocationHtml = hasVenue
      ? ''
      : `
          <p style="color: #444; line-height: 1.6;">
            Your court and location will be sent by <strong>8:00pm${player.deadlineLabel ? ` ${player.deadlineLabel}` : ''}</strong>
            once courts are assigned.
          </p>
        `

    return {
      from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
      to: player.playerEmail,
      subject: `Tennis reminder — ${player.sessionDate}`,
      html: `
        <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #111; margin-bottom: 8px;">See you out there, ${player.playerFirstName}!</h2>
          <p style="color: #444; line-height: 1.6;">
            You're confirmed for tennis on <strong>${player.sessionDate}</strong>.
          </p>
          <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 24px 0;">
            <div style="margin-bottom: ${hasVenue ? '8px' : '0'};">
              <span style="color: #888; font-size: 13px;">Time</span><br/>
              <span style="color: #111; font-weight: 500;">${player.startTime}</span>
            </div>
            ${locationRowHtml(player.locationName)}
          </div>
          ${deferredLocationHtml}
          ${rosterHtml}
          ${player.notes ? `<p style="color: #444; font-size: 14px;">${player.notes}</p>` : ''}
          ${buildFooterHtml({ cancelUrl: player.cancelUrl, playerPageUrl: player.playerPageUrl })}
        </div>
      `,
    }
  })

  return sendEmailBatch(emails)
}

export async function sendTentativeReminderBatch(players) {
  const emails = players.map((player) => ({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: player.playerEmail,
    subject: `Tennis update — ${player.sessionDate}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Hi ${player.playerFirstName},</h2>
        <p style="color: #444; line-height: 1.6;">
          You're tentatively on the roster for tennis on
          <strong>${player.sessionDate}</strong>.
        </p>
        <p style="color: #444; line-height: 1.6;">
          We still need to find one or more players to complete your court.
          We're working on it now and will let you know one way or the other
          by <strong>8:00pm ${player.deadlineLabel}</strong>.
        </p>
        <p style="color: #444; line-height: 1.6;">
          If we can't fill the court, we'll notify you promptly so you can
          make other plans.
        </p>
        ${buildFooterHtml({ cancelUrl: player.cancelUrl, playerPageUrl: player.playerPageUrl })}
      </div>
    `,
  }))

  return sendEmailBatch(emails)
}

// ---------------------------------------------------------------------------
// V2 — POST-CLOSE CANCELLATION ALERT (organizer-facing)
// Oct 30: locationName is accepted for caller compatibility but is not
// rendered in this email's body or subject, so it is already null-safe.
// ---------------------------------------------------------------------------

export async function sendPostCloseCancellationAlert({
  adminEmail,
  cancelledPlayerName,
  cancelledPlayerStatus,
  sessionDateLabel,
  locationName,
  confirmedCount,
  capacity,
  subsNeeded,
  systemAction,
  promotionSummary = null,
  confirmedPlayerNames = [],
  tentativePlayerNames = [],
  deadlineLabel = '8:00pm',
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendPostCloseCancellationAlert redirected to ${DEV_OVERRIDE}`)
  }

  const statusLabel = cancelledPlayerStatus === 'confirmed' ? 'confirmed' : 'tentative'
  const spotLabel = subsNeeded === 1
    ? '1 sub needed'
    : subsNeeded === 0
      ? 'no subs needed'
      : `${subsNeeded} subs needed`

  let contextHtml = ''

  if (cancelledPlayerStatus === 'tentative') {
    const tentativeListText = tentativePlayerNames.length > 0
      ? tentativePlayerNames.join(', ')
      : 'none'
    const tentativeCount = tentativePlayerNames.length
    const subsText = subsNeeded === 1 ? '1 sub' : `${subsNeeded} subs`
    const courtText = tentativeCount === 1
      ? `There is 1 remaining tentative player (${tentativeListText}).`
      : tentativeCount > 1
        ? `There are ${tentativeCount} remaining tentative players (${tentativeListText}).`
        : `There are no remaining tentative players.`

    contextHtml = `
      <p style="color: #444; line-height: 1.6;">
        <strong>${cancelledPlayerName}</strong> was tentatively on the roster prior to
        cancelling — the system was seeking a sub to fill out their court.
        ${courtText}
        The system is seeking ${subsText} to complete the court.
      </p>
    `
  } else if (cancelledPlayerStatus === 'confirmed' && promotionSummary) {
    const tentativeListText = tentativePlayerNames.length > 0
      ? tentativePlayerNames.join(', ')
      : 'none'
    const tentativeCount = tentativePlayerNames.length
    const subsText = subsNeeded === 1 ? '1 sub' : `${subsNeeded} subs`
    const remainingTentativeText = tentativeCount === 1
      ? `There is 1 remaining tentative player (${tentativeListText}).`
      : tentativeCount > 1
        ? `There are ${tentativeCount} remaining tentative players (${tentativeListText}).`
        : ''

    contextHtml = `
      <p style="color: #444; line-height: 1.6;">
        <strong>${cancelledPlayerName}</strong> cancelled their confirmed spot.
        ${promotionSummary}
        ${remainingTentativeText}
        ${subsNeeded > 0 ? `The system is seeking ${subsText} to complete the court.` : ''}
      </p>
    `
  } else if (cancelledPlayerStatus === 'confirmed' && subsNeeded > 0) {
    const subsText = subsNeeded === 1 ? '1 sub' : `${subsNeeded} subs`
    contextHtml = `
      <p style="color: #444; line-height: 1.6;">
        <strong>${cancelledPlayerName}</strong> cancelled their confirmed spot.
        The system is seeking ${subsText} to complete the court.
      </p>
    `
  } else if (subsNeeded === 0) {
    contextHtml = `
      <p style="color: #444; line-height: 1.6;">
        <strong>${cancelledPlayerName}</strong> cancelled, but the remaining players
        fill the courts perfectly. No replacement is needed.
      </p>
    `
  }

  const confirmedListHtml = confirmedPlayerNames.length > 0
    ? `
      <div style="margin-bottom: 12px;">
        <span style="color: #888; font-size: 13px;">Confirmed players (${confirmedPlayerNames.length})</span><br/>
        <span style="color: #111;">${confirmedPlayerNames.join(', ')}</span>
      </div>
    `
    : `
      <div style="margin-bottom: 12px;">
        <span style="color: #888; font-size: 13px;">Confirmed players</span><br/>
        <span style="color: #111;">None</span>
      </div>
    `

  const deadlineWarningHtml = subsNeeded > 0 && tentativePlayerNames.length > 0
    ? `
      <p style="color: #444; line-height: 1.6; font-size: 14px;">
        If the court cannot be filled by ${deadlineLabel},
        <strong>${tentativePlayerNames.join(', ')}</strong>
        will be notified that ${tentativePlayerNames.length === 1 ? 'they have been' : 'they have been'}
        removed from the ${sessionDateLabel} roster.
      </p>
    `
    : ''

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Cancellation — ${cancelledPlayerName} (${statusLabel}) · ${sessionDateLabel} · ${spotLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Cancellation — ${sessionDateLabel}</h2>

        ${contextHtml}

        ${promotionSummary && cancelledPlayerStatus === 'confirmed' ? `
        <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <p style="color: #166534; margin: 0; font-size: 14px;">
            ${promotionSummary}
          </p>
        </div>` : ''}

        <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 16px 0;">
          ${confirmedListHtml}
        </div>

        ${deadlineWarningHtml}
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendPostCloseCancellationAlert error:', error)
    return false
  }
  return true
}

/**
 * playerPageUrl is rendered via the shared footer helper alongside
 * cancelUrl (Sept 2026). cancelUrl was already correct at both known call
 * sites in lib/sub-requests.js (/cancel/${token}/${sessionId}).
 *
 * Oct 30, 2026: locationName may be null (split-location day). The Location
 * row is then omitted and the closing sentence says court and location will
 * be sent together by 8:00pm the evening before.
 */
export async function sendTentativePromotedToConfirmed({
  playerFirstName,
  playerEmail,
  sessionDateLabel,
  locationName,
  startTime,
  cancelUrl,
  playerPageUrl,
}) {
  const to = DEV_OVERRIDE ?? playerEmail

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendTentativePromotedToConfirmed redirected to ${DEV_OVERRIDE}`)
  }

  const startTimeLabel = startTime
    ? new Date(`1970-01-01T${startTime}Z`).toLocaleTimeString('en-US', {
        hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC',
      })
    : 'TBD'

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `You're confirmed — ${sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Good news — you're confirmed!</h2>

        <p style="color: #444; line-height: 1.6;">
          Hi ${playerFirstName}, a player has been found and you've been moved from
          the tentative list to the confirmed roster for
          <strong>${sessionDateLabel}</strong>.
        </p>

        <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px; padding: 16px; margin: 24px 0;">
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Date</span><br/>
            <span style="color: #111; font-weight: 500;">${sessionDateLabel}</span>
          </div>
          <div style="margin-bottom: ${locationName ? '8px' : '0'};">
            <span style="color: #888; font-size: 13px;">Time</span><br/>
            <span style="color: #111; font-weight: 500;">${startTimeLabel}</span>
          </div>
          ${locationRowHtml(locationName)}
        </div>

        <p style="color: #444; line-height: 1.6;">
          ${locationName
            ? 'Court assignment details will be sent by 8:00pm the evening before the session.'
            : 'Your court and location will be sent by 8:00pm the evening before the session, once courts are assigned.'}
        </p>

        ${buildFooterHtml({ cancelUrl, playerPageUrl })}
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendTentativePromotedToConfirmed error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — ESCALATION NOTICE (organizer-facing)
// Oct 30: locationName may be null — the venue is dropped from the session
// summary line on split days.
// ---------------------------------------------------------------------------

export async function sendEscalationNotice({
  adminEmail,
  sessionDateLabel,
  locationName,
  startTime,
  confirmedCount,
  tentativeCount,
  subsNeeded,
  lastCancelledAt,
  subRequestStatus,
  deadlineLabel,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendEscalationNotice redirected to ${DEV_OVERRIDE}`)
  }

  let timeSinceCancelHtml = ''
  if (lastCancelledAt) {
    const msSinceCancel = Date.now() - new Date(lastCancelledAt).getTime()
    const hoursSince = Math.floor(msSinceCancel / (1000 * 60 * 60))
    const minsSince = Math.floor((msSinceCancel % (1000 * 60 * 60)) / (1000 * 60))
    const timeSinceLabel = hoursSince > 0
      ? `${hoursSince}h ${minsSince}m ago`
      : `${minsSince}m ago`
    timeSinceCancelHtml = `
      <div style="margin-bottom: 8px;">
        <span style="color: #888; font-size: 13px;">Last cancellation</span><br/>
        <span style="color: #111; font-weight: 500;">${timeSinceLabel}</span>
      </div>
    `
  }

  let subRequestHtml = ''
  if (subRequestStatus === 'active') {
    subRequestHtml = `
      <div style="margin-bottom: 8px;">
        <span style="color: #888; font-size: 13px;">Sub request</span><br/>
        <span style="color: #111; font-weight: 500;">Active — broadcast sent, awaiting responses</span>
      </div>
    `
  } else if (subRequestStatus === 'closed') {
    subRequestHtml = `
      <div style="margin-bottom: 8px;">
        <span style="color: #888; font-size: 13px;">Sub request</span><br/>
        <span style="color: #111; font-weight: 500;">Closed — no active broadcast</span>
      </div>
    `
  } else {
    subRequestHtml = `
      <div style="margin-bottom: 8px;">
        <span style="color: #888; font-size: 13px;">Sub request</span><br/>
        <span style="color: #111; font-weight: 500;">None sent</span>
      </div>
    `
  }

  const subsLabel = subsNeeded === 1 ? '1 player needed' : `${subsNeeded} players needed`

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Escalation — ${sessionDateLabel} still short · ${subsLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #b45309; margin-bottom: 8px;">Session still short — ${sessionDateLabel}</h2>

        <p style="color: #444; line-height: 1.6;">
          It's 5:00pm and <strong>${sessionDateLabel}</strong> is still short.
          The automated broadcast window closes at 6:00pm.
          Consider beginning manual outreach now.
        </p>

        <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 24px 0;">
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Session</span><br/>
            <span style="color: #111; font-weight: 500;">${sessionDateLabel} · ${startTime}${sessionLineVenue(locationName)}</span>
          </div>
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Roster</span><br/>
            <span style="color: #111; font-weight: 500;">${confirmedCount} confirmed · ${tentativeCount} tentative · ${subsLabel}</span>
          </div>
          ${timeSinceCancelHtml}
          ${subRequestHtml}
        </div>

        <p style="color: #444; line-height: 1.6; font-size: 14px;">
          If the session is still short at ${deadlineLabel}, the incomplete court
          will be auto-cancelled and affected players notified immediately.
        </p>
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendEscalationNotice error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — COURT ASSIGNMENT REVIEW (organizer-facing)
// Oct 30: locationName may be null — dropped from the session summary line.
// ---------------------------------------------------------------------------

export async function sendCourtAssignmentReview({
  adminEmail,
  sessionDateLabel,
  locationName,
  startTime,
  confirmedCount,
  tentativeCount,
  subsNeeded,
  deadlineLabel,
  tentativePlayerNames,
  courtSummaryLines = [],
  reviewUrl,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendCourtAssignmentReview redirected to ${DEV_OVERRIDE}`)
  }

  const isShortSession = tentativeCount > 0 || subsNeeded > 0

  const subsLabel = subsNeeded === 1 ? '1 player still needed' : `${subsNeeded} players still needed`

  const addPlayersPhrase = subsNeeded === 1 ? 'a player' : `${subsNeeded} players`

  const subject = isShortSession
    ? `Court assignment — ${sessionDateLabel} · ${subsLabel} · action by ${deadlineLabel}`
    : `Court assignment ready — ${sessionDateLabel} · All courts full`

  const bodyParagraph = isShortSession
    ? `<strong>${sessionDateLabel}</strong> is still short at 6:00pm. 
       The automated broadcast window is now closed. 
       You have until <strong>${deadlineLabel}</strong> to add ${addPlayersPhrase} manually 
       before the incomplete court is auto-cancelled.`
    : `<strong>${sessionDateLabel}</strong> is fully arranged and balanced! 
       All confirmed players have been assigned to complete courts. 
       Please review the arrangements below before approving and notifying the players.`

  const atRiskHtml = isShortSession && tentativePlayerNames.length > 0
    ? `
      <p style="color: #444; line-height: 1.6; font-size: 14px;">
        If the court cannot be filled by ${deadlineLabel},
        <strong>${tentativePlayerNames.join(', ')}</strong>
        will be notified that ${tentativePlayerNames.length === 1 ? 'their spot has been cancelled' : 'their spots have been cancelled'}.
      </p>
    `
    : ''

  const warningBannerHtml = isShortSession
    ? `
      <div style="background: #fef2f2; border: 1px solid #fca5a5; border-radius: 8px; padding: 16px; margin: 16px 0;">
        <p style="color: #991b1b; font-size: 14px; margin: 0;">
          <strong>Auto-cancel at ${deadlineLabel}:</strong> If you have not manually added ${addPlayersPhrase}
          by ${deadlineLabel}, the system will automatically cancel the incomplete court and
          notify affected players immediately.
        </p>
      </div>
    `
    : ''

  const courtSummaryHtml = courtSummaryLines.length > 0
    ? `
      <div style="margin: 16px 0;">
        <span style="color: #888; font-size: 13px; display: block; margin-bottom: 8px;">
          Recommended court arrangements
        </span>
        ${courtSummaryLines.map((line) => `
          <div style="padding: 8px 12px; background: #f9fafb; border-radius: 6px; margin-bottom: 6px; font-size: 14px; color: #111;">
            ${line}
          </div>
        `).join('')}
      </div>
    `
    : ''

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Court assignment — ${sessionDateLabel}</h2>

        <p style="color: #444; line-height: 1.6;">
          ${bodyParagraph}
        </p>

        <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 24px 0;">
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Session</span><br/>
            <span style="color: #111; font-weight: 500;">${sessionDateLabel} · ${startTime}${sessionLineVenue(locationName)}</span>
          </div>
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Roster</span><br/>
            <span style="color: #111; font-weight: 500;">${confirmedCount} confirmed · ${tentativeCount} tentative · ${isShortSession ? subsLabel : '0 players still needed'}</span>
          </div>
        </div>

        ${courtSummaryHtml}

        <div style="margin: 24px 0;">
  <a href="${reviewUrl}"
     style="background: #1e3a5f; color: white; padding: 12px 24px;
            border-radius: 8px; text-decoration: none; font-weight: 500;
            display: inline-block;">
    Review and approve
  </a>
</div>

        ${atRiskHtml}

        ${warningBannerHtml}
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendCourtAssignmentReview error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — COURT ASSIGNMENT DETAILS (used by daily_8pm_backstop cron)
// playerPageUrl added (Sept 2026); cancelUrl fixed at the caller (was
// pointing at /portal/${token}) to /cancel/${token}/${sessionId}.
//
// Oct 30, 2026: this is the "session details only, no court number" email
// the backstop sends when court_number is NULL. On a split day the venue may
// still be unknown, so player.locationName may be null — the Location row is
// then omitted and a line says the court (and location) will be posted at the
// courts / sent separately.
// ---------------------------------------------------------------------------

export async function sendCourtAssignmentDetails(players) {
  const emails = players.map((player) => ({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: player.playerEmail,
    subject: `You're confirmed — ${player.sessionDate}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">You're confirmed — ${player.sessionDate}</h2>

        <p style="color: #444; line-height: 1.6;">
          Hi ${player.playerFirstName}, here are your session details for tomorrow.
        </p>

        <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px; padding: 16px; margin: 24px 0;">
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Date</span><br/>
            <span style="color: #111; font-weight: 500;">${player.sessionDate}</span>
          </div>
          <div style="margin-bottom: ${player.locationName ? '8px' : '0'};">
            <span style="color: #888; font-size: 13px;">Time</span><br/>
            <span style="color: #111; font-weight: 500;">${player.startTime}</span>
          </div>
          ${locationRowHtml(player.locationName)}
        </div>

        ${player.locationName ? '' : `<p style="color: #444; line-height: 1.6;">
          Your location will be confirmed in a separate message.
        </p>`}

        ${player.notes ? `<p style="color: #444; font-size: 14px;">${player.notes}</p>` : ''}

        ${buildFooterHtml({ cancelUrl: player.cancelUrl, playerPageUrl: player.playerPageUrl })}
      </div>
    `,
  }))

  return sendEmailBatch(emails)
}

/**
 * playerPageUrl added per player (Sept 2026). No cancelUrl bug here —
 * this email means the session already didn't fill and the
 * player is out; a cancel action wouldn't make sense. playerPageUrl gives
 * them something useful to check for the next open week.
 */
export async function sendCourtCancellationNotice(players) {
  const emails = players.map((player) => ({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: player.playerEmail,
    subject: `You are not playing ${player.sessionDate}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">You are not playing ${player.sessionDate}</h2>

        <p style="color: #444; line-height: 1.6;">
          Hi ${player.playerFirstName}, unfortunately we were not able to find enough
          players to complete your court for <strong>${player.sessionDate}</strong>.
          Enjoy the day off and we'll look forward to seeing you next time.
        </p>

        ${buildFooterHtml({ playerPageUrl: player.playerPageUrl })}
      </div>
    `,
  }))

  return sendEmailBatch(emails)
}

/**
 * Organizer-facing. Oct 30: locationName may be null — "at <venue>" is
 * dropped from the sentence.
 */
export async function sendBackstopCancellationAlert({
  adminEmail,
  sessionDateLabel,
  locationName,
  cancelledCourtPlayerCount,
  confirmedCount,
  cancelledPlayerNames,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendBackstopCancellationAlert redirected to ${DEV_OVERRIDE}`)
  }

  const droppedLabel = cancelledCourtPlayerCount === 1
    ? '1 player was not able to play'
    : `${cancelledCourtPlayerCount} players were not able to play`

  const confirmedLabel = confirmedCount === 1 ? '1 player' : `${confirmedCount} players`

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `8pm auto-cancel — ${sessionDateLabel} · ${droppedLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">8pm backstop — ${sessionDateLabel}</h2>

        <p style="color: #444; line-height: 1.6;">
          The incomplete court for <strong>${sessionDateLabel}</strong>${atVenue(locationName)}
          could not be filled in time. The following
          ${cancelledCourtPlayerCount === 1 ? 'player has' : 'players have'}
          been notified that they are not playing and are not expected to attend:
        </p>

        <div style="background: #fef2f2; border: 1px solid #fca5a5; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <span style="color: #991b1b; font-weight: 500;">${cancelledPlayerNames.join(', ')}</span>
        </div>

        <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <div>
            <span style="color: #888; font-size: 13px;">Remaining confirmed players</span><br/>
            <span style="color: #111; font-weight: 500;">${confirmedLabel}</span>
          </div>
        </div>

        <p style="color: #444; line-height: 1.6; font-size: 14px;">
          The ${confirmedLabel} on complete courts have been sent session details
          (time and location).
        </p>
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendBackstopCancellationAlert error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — COURT ASSIGNMENT DETAILS WITH COURT NUMBER
// (used by approval route and daily_8pm_backstop when court numbers are set)
// playerPageUrl added (Sept 2026); cancelUrl fixed at the caller (was
// /portal/${token}).
// Oct 30: POST-ASSIGNMENT email — player.locationName is the player's own
// assigned venue from court_assignments, so it is always shown. Unchanged.
// ---------------------------------------------------------------------------

export async function sendCourtAssignmentDetailsFull(players) {
  const emails = players.map((player) => ({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: player.playerEmail,
    subject: `Court assignment — ${player.sessionDate}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">You're on Court ${player.courtNumber}</h2>

        <p style="color: #444; line-height: 1.6;">
          Hi ${player.playerFirstName}, here are your details for tomorrow.
        </p>

        <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px; padding: 16px; margin: 24px 0;">
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Date</span><br/>
            <span style="color: #111; font-weight: 500;">${player.sessionDate}</span>
          </div>
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Time</span><br/>
            <span style="color: #111; font-weight: 500;">${player.startTime}</span>
          </div>
          <div style="margin-bottom: 8px;">
            <span style="color: #888; font-size: 13px;">Location</span><br/>
            <span style="color: #111; font-weight: 500;">${player.locationName}</span>
          </div>
          <div>
            <span style="color: #888; font-size: 13px;">Court</span><br/>
            <span style="color: #111; font-weight: 500; font-size: 18px;">Court ${player.courtNumber}</span>
          </div>
        </div>

        ${player.rotationLabel ? `
        <p style="color: #444; font-size: 14px; line-height: 1.6;">
          ${player.rotationLabel}
        </p>` : ''}

        ${player.courtNote ? `
        <div style="background: #fffbeb; border: 1px solid #fcd34d; border-radius: 8px; padding: 12px 16px; margin: 16px 0;">
          <p style="color: #92400e; font-size: 14px; margin: 0;">
            Note: ${player.courtNote}
          </p>
        </div>` : ''}

        ${player.notes ? `<p style="color: #444; font-size: 14px;">${player.notes}</p>` : ''}

        ${buildFooterHtml({ cancelUrl: player.cancelUrl, playerPageUrl: player.playerPageUrl })}
      </div>
    `,
  }))

  return sendEmailBatch(emails)
}

// ---------------------------------------------------------------------------
// V2 — PRE-CLOSE WAITLIST PROMOTION (used by lib/waitlist-promotion.js)
// param renamed portalUrl -> playerPageUrl (Sept 2026); footer uses the
// shared, standardized copy.
// REVISION (Oct 30, 2026): locationName may be null on a split-location day
// (venue not decided until court assignment) — both functions below omit the
// "at <venue>" wording in that case. See lib/day-capacity.js getVenueForEmail.
// ---------------------------------------------------------------------------

export async function sendWaitlistSpotOpenedToConfirmed({
  playerFirstName,
  playerEmail,
  sessionDateLabel,
  locationName,
  playerPageUrl,
}) {
  const to = resolveRecipient(playerEmail)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Good news — you're in! ${sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Good news, ${playerFirstName}!</h2>
        <p style="color: #444; line-height: 1.6;">
          A spot opened up for <strong>${sessionDateLabel}</strong>${atVenue(locationName)},
          and you've been moved from the waitlist to the confirmed roster.
        </p>
        ${locationName ? '' : `<p style="color: #444; line-height: 1.6;">
          Your court and location will be confirmed in a later email once courts are assigned.
        </p>`}
        <p style="color: #444; line-height: 1.6;">
          You're all set — no action needed. We'll see you there!
        </p>
        ${buildFooterHtml({ playerPageUrl })}
      </div>
    `
  })

  if (error) {
    console.error('[email] sendWaitlistSpotOpenedToConfirmed error:', error)
    return false
  }
  return true
}

export async function sendWaitlistPromotionNotice({
  adminEmail,
  cancelledPlayerName,
  promotedPlayerName,
  sessionDateLabel,
  locationName,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Waitlist promotion — ${sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Automatic waitlist promotion</h2>
        <p style="color: #444; line-height: 1.6;">
          <strong>${cancelledPlayerName}</strong> cancelled their spot for
          <strong>${sessionDateLabel}</strong>${atVenue(locationName)}.
        </p>
        <p style="color: #444; line-height: 1.6;">
          <strong>${promotedPlayerName}</strong> was automatically promoted from
          the waitlist to fill the open spot. The session remains full — no
          action needed on your part.
        </p>
        ${locationName ? '' : `<p style="color: #444; line-height: 1.6;">
          This day has more than one location, so players are assigned to a
          location during court assignment. No location has been decided yet.
        </p>`}
      </div>
    `
  })

  if (error) {
    console.error('[email] sendWaitlistPromotionNotice error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — LATE-ARRIVAL WAITLIST NOTICE (used by app/api/subs/respond/route.js,
// SUCCESS_WAITLISTED path only)
// playerPageUrl param added (Sept 2026). Caller needs updating to pass it
// (safe either way, param no-ops if omitted).
// Oct 30: locationName may be null — the sentence omits "at <venue>".
// ---------------------------------------------------------------------------

export async function sendAddedToWaitlistNotice({
  playerFirstName,
  playerEmail,
  sessionDateLabel,
  locationName,
  playerPageUrl,
}) {
  const to = resolveRecipient(playerEmail)

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `You're on the waitlist — ${sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Thanks, ${playerFirstName}!</h2>
        <p style="color: #444; line-height: 1.6;">
          You're on the waitlist for <strong>${sessionDateLabel}</strong>${atVenue(locationName)}.
          We'll reach out right away if a spot opens up.
        </p>
        <p style="color: #444; line-height: 1.6;">
          No action needed for now — just keep an eye on your email.
        </p>
        ${buildFooterHtml({ playerPageUrl })}
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendAddedToWaitlistNotice error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — ADMIN ADD RACE ALERT (organizer-facing)
// Oct 30: locationName may be null — "at <venue>" is dropped.
// ---------------------------------------------------------------------------

export async function sendAdminAddRaceAlert({
  adminEmail,
  addedPlayerName,
  sessionDateLabel,
  locationName,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Heads up — ${addedPlayerName} went to waitlist, not the roster`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Added to waitlist, not the roster</h2>
        <p style="color: #444; line-height: 1.6;">
          You added <strong>${addedPlayerName}</strong> to
          <strong>${sessionDateLabel}</strong>${atVenue(locationName)}, but the open spot
          had already been filled by the time the add went through.
        </p>
        <p style="color: #444; line-height: 1.6;">
          ${addedPlayerName} has been placed at the bottom of the waitlist instead.
          You'll want to contact them directly to explain the situation.
        </p>
      </div>
    `
  })

  if (error) {
    console.error('[email] sendAdminAddRaceAlert error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — SUB REQUEST BROADCAST (real player-facing send — used by
// lib/sub-requests.js and daily-8am Step 5.5)
// playerPageUrl is built inline here from each recipient's signupToken
// (already present, since it's used to build respondUrl) — no caller
// changes needed for that.
//
// Oct 30, 2026: locationName may be null (split-location day). The subject
// becomes "Open spot — <date>" and the body omits "at <venue>".
// ---------------------------------------------------------------------------

export async function sendSubRequestBroadcast(recipients, {
  sessionDateLabel,
  locationName,
  deadlineLabel,
  subRequestId,
}) {
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL

  const emails = recipients.map((player) => {
    const respondUrl =
      `${baseUrl}/subs/respond?token=${encodeURIComponent(player.signupToken)}&sub_id=${subRequestId}`
    const playerPageUrl = player.signupToken
      ? `${baseUrl}/signup/${player.signupToken}`
      : undefined

    return {
      from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
      to: player.email,
      subject: `Open spot — ${sessionDateLabel}${atVenue(locationName)}`,
      html: `
        <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #111; margin-bottom: 8px;">Hi ${player.firstName},</h2>
          <p style="color: #444; line-height: 1.6;">
            A spot has opened up for <strong>${sessionDateLabel}</strong>${atVenue(locationName)}.
            Want it?
          </p>
          <div style="margin: 32px 0;">
            <a href="${respondUrl}"
               style="background: #16a34a; color: white; padding: 12px 24px;
                      border-radius: 8px; text-decoration: none; font-weight: 500;">
              Respond now
            </a>
          </div>
          <p style="color: #888; font-size: 13px;">
            Or copy this link into your browser:<br/>
            <a href="${respondUrl}" style="color: #2563eb;">${respondUrl}</a>
          </p>
          <p style="color: #444; font-size: 14px; margin-top: 24px;">
            Please respond by <strong>${deadlineLabel}</strong> — after that, this
            request closes and the spot may go to someone else.
          </p>
          ${buildFooterHtml({ playerPageUrl })}
        </div>
      `,
    }
  })

  return sendEmailBatch(emails)
}

// ---------------------------------------------------------------------------
// V2 — SUB REQUEST RESOLVED NOTICE (organizer-facing)
// Oct 30: locationName may be null — "at <venue>" is dropped.
// ---------------------------------------------------------------------------

export async function sendSubRequestResolvedNotice({
  adminEmail,
  sessionDateLabel,
  locationName,
  filledByPlayerName,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `Court filled — ${sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Court filled — ${sessionDateLabel}</h2>
        <p style="color: #444; line-height: 1.6;">
          <strong>${filledByPlayerName}</strong> confirmed the last open spot for
          <strong>${sessionDateLabel}</strong>${atVenue(locationName)}. The court is now
          complete — no further action needed.
        </p>
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendSubRequestResolvedNotice error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — ORGANIZER-ADDED PLAYER REMOVAL ALERT (organizer-facing)
// Oct 30: locationName may be null — "at <venue>" is dropped.
// ---------------------------------------------------------------------------

export async function sendOrganiserAddedPlayerRemovedAlert({
  adminEmail,
  playerName,
  sessionDateLabel,
  locationName,
}) {
  const to = DEV_OVERRIDE
    ? DEV_OVERRIDE
    : adminEmail.includes(',')
      ? adminEmail.split(',').map((e) => e.trim())
      : adminEmail

  if (DEV_OVERRIDE) {
    console.log(`[email] DEV_EMAIL_OVERRIDE active — sendOrganiserAddedPlayerRemovedAlert redirected to ${DEV_OVERRIDE}`)
  }

  const { error } = await resend.emails.send({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to,
    subject: `${playerName} removed themselves — ${sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">A player you added has backed out</h2>
        <p style="color: #444; line-height: 1.6;">
          <strong>${playerName}</strong> has removed themselves from
          <strong>${sessionDateLabel}</strong>${atVenue(locationName)}. You had personally
          added this player to the session, so we wanted to flag it directly rather
          than let it pass as routine roster churn.
        </p>
        <p style="color: #444; line-height: 1.6;">
          The session is still open for signups, so no other action has been taken
          automatically — this is just a heads-up in case you want to follow up with
          them or recruit a replacement.
        </p>
      </div>
    `,
  })

  if (error) {
    console.error('[email] sendOrganiserAddedPlayerRemovedAlert error:', error)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// V2 — SESSION CANCELLATION NOTICE (used by
// app/api/sessions/[sessionId]/cancel/route.js)
// playerPageUrl added per player (Sept 2026). Caller needs to add
// signup_token to its player select and pass playerPageUrl (safe either way,
// param no-ops if omitted).
// Oct 30: player.locationName may be null — "at <venue>" is dropped.
// OPEN DESIGN QUESTION (handoff Section 4): on a split day, which venue does
// a cancelled session's roster belong to, and who gets the notice? This
// function is only made null-safe here; the caller's behavior is unchanged.
// ---------------------------------------------------------------------------

export async function sendSessionCancellationNotice(players) {
  const emails = players.map((player) => ({
    from: 'Treviso - Memorial Park <noreply@gtcourts.com>',
    to: player.playerEmail,
    subject: `Session cancelled — ${player.sessionDateLabel}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
        <h2 style="color: #111; margin-bottom: 8px;">Your session has been cancelled</h2>

        <p style="color: #444; line-height: 1.6;">
          Hi ${player.playerFirstName}, unfortunately your tennis session on
          <strong>${player.sessionDateLabel}</strong>${atVenue(player.locationName)} has been cancelled.
        </p>

        ${player.cancellationNote ? `
        <div style="background: #fef2f2; border: 1px solid #fca5a5; border-radius: 8px; padding: 16px; margin: 16px 0;">
          <p style="color: #991b1b; font-size: 14px; margin: 0;">
            <strong>Reason:</strong> ${player.cancellationNote}
          </p>
        </div>` : ''}

        <p style="color: #444; line-height: 1.6;">
          We're sorry for any inconvenience — we'll see you at the next session.
        </p>

        ${buildFooterHtml({ playerPageUrl: player.playerPageUrl })}
      </div>
    `,
  }))

  return sendEmailBatch(emails)
}