'use client'

// app/players/[id]/page.js
//
// Organiser-facing player edit page. Also see app/api/players/[id]/route.js
// for the PATCH handler this form submits to, and
// app/api/players/[id]/resend-signup/route.js for the new resend action.
//
// BUG FIX (prior revision): the form previously sent `mobile` and `player_type`
// fields, neither of which exists as a column on the V2 `players` table — every
// save was silently failing against the database (PostgREST rejects unknown
// columns). Fixed by renaming to `mobile_number` and dropping `player_type`
// entirely (it was already slated for removal per the Project Summary TODO list).
//
// PRIOR REVISION: three fields that previously had no admin UI at all, despite
// already existing in the schema and being actively read by lib/targeting.js:
//   - unavailable_days       (text[])  — hard constraint, excludes player from
//                                        fill-in/sub broadcasts on those days
//   - match_type_preferences (text[])  — soft preference, used to prioritise
//                                        First Call broadcasts by match type
//   - first_call             (boolean) — flags player as amenable to fill-in asks
//
// REVISION (Dec 27, 2026 — match type value format):
//   SYMPTOM: First Call players were excluded from every First Call pool
//   after being saved through this page, and a player edited here showed
//   "doubles" in the database while the other 165+ players showed "Doubles".
//   ROOT CAUSE: this page's header comment claimed match_type_preferences are
//   stored lowercase and underscored ('doubles', 'mixed_doubles', 'singles',
//   'singles_emergency') and "must match lib/targeting.js exactly". That was
//   wrong. The values already stored for the player base — and specified in
//   the Project Summary schema and in lib/targeting.js's own comment ("title-
//   case with spaces") — are the display labels: 'Doubles', 'Mixed Doubles',
//   'Singles', 'Singles (emergency only)'. Saving here therefore wrote a
//   format the rest of the system does not use.
//   FIX: MATCH_TYPE_OPTIONS values are now the title-case labels. On load,
//   any legacy lowercase value is converted to its label
//   (LEGACY_MATCH_TYPE_VALUES) so a stale lowercase entry cannot ride along
//   hidden in the array on the next save. Existing lowercase rows in the
//   database should also be normalised once with SQL (see the Dec 27 handoff).
//   unavailable_days is unaffected: its full capitalised weekday names
//   ('Monday' ... 'Saturday') were already correct.
//
// Stored value formats:
//   unavailable_days values:       'Monday' | 'Tuesday' | 'Wednesday' | 'Thursday'
//                                   | 'Friday' | 'Saturday'
//     (full capitalised weekday name — matches the output of
//      Date.prototype.toLocaleDateString(..., { weekday: 'long' }) used in
//      lib/targeting.js's getDayOfWeekLabel(). No Sunday option since no
//      Sunday sessions exist.)
//   match_type_preferences values: 'Doubles' | 'Mixed Doubles' | 'Singles'
//                                   | 'Singles (emergency only)'
//     (title-case display labels; lib/targeting.js maps a session's
//      match_type — 'doubles' | 'mixed_doubles' | 'singles' — to these
//      labels when checking compatibility. 'Singles (emergency only)' is
//      informational: no session has an emergency-singles match type. This
//      is intentional — confirmed with the organiser: a player willing to sub
//      emergency singles is assumed fine being asked for doubles too.)
//   An empty array means "no preference" and is treated as compatible with
//   every match type.
//
// THIS REVISION'S PRIOR ADDITION (post-beta item #8 — "One-off signup email
// resend"): added a "Resend signup link" action, organiser-facing only — this
// resends the current week's signup link to THIS player, e.g. when they report
// not having received the weekly email. Enabled state is driven by
// canResendSignup, returned by GET /api/players/[id] (true only when the
// player is active AND a week is currently in 'sent' status). The button
// shows a specific reason when disabled rather than just greying out
// silently. The actual send re-checks both conditions live server-side —
// this flag is advisory for the UI only.

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import Select from '@/app/components/Select'
import { getSkillOptions } from '@/lib/utils'

// Days a session can actually run on — Monday through Saturday only.
const UNAVAILABLE_DAY_OPTIONS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
]

// Match type preference checkboxes. `value` is the exact string stored in
// match_type_preferences — the title-case label used by the rest of the
// player data and by lib/targeting.js (see the Dec 27, 2026 revision above).
const MATCH_TYPE_OPTIONS = [
  { value: 'Doubles', label: 'Doubles' },
  { value: 'Mixed Doubles', label: 'Mixed Doubles' },
  { value: 'Singles', label: 'Singles' },
  { value: 'Singles (emergency only)', label: 'Singles (emergency only)' },
]

// Legacy lowercase values this page used to write (Dec 27, 2026 revision).
// Converted to the stored labels when a player is loaded.
const LEGACY_MATCH_TYPE_VALUES = {
  doubles: 'Doubles',
  mixed_doubles: 'Mixed Doubles',
  singles: 'Singles',
  singles_emergency: 'Singles (emergency only)',
}

// Converts any legacy lowercase entries to their labels and removes
// duplicates, preserving order.
function normalizeMatchTypePreferences(values) {
  const converted = (values ?? []).map((v) => LEGACY_MATCH_TYPE_VALUES[v] ?? v)
  return [...new Set(converted)]
}

export default function EditPlayerPage({ params: paramsPromise }) {
  const params = React.use(paramsPromise)
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState({
    first_name: '',
    last_name: '',
    mobile_number: '',
    email: '',
    gender: '',
    skill_self: '',
    skill_admin: '',
    active: true,
    notes: '',
    first_call: false,
    unavailable_days: [],
    match_type_preferences: [],
  })

  // Resend signup link — post-beta item #8.
  const [canResendSignup, setCanResendSignup] = useState(false)
  const [resending, setResending] = useState(false)
  const [resendStatus, setResendStatus] = useState(null) // 'success' | 'error' | null
  const [resendMessage, setResendMessage] = useState('')

  useEffect(() => {
    async function loadPlayer() {
      const res = await fetch(`/api/players/${params.id}`)
      if (!res.ok) return
      const data = await res.json()
      setForm({
        first_name: data.first_name || '',
        last_name: data.last_name || '',
        mobile_number: data.mobile_number || '',
        email: data.email || '',
        gender: data.gender || '',
        skill_self: data.skill_self ?? '',
        skill_admin: data.skill_admin ?? '',
        active: data.active ?? true,
        notes: data.notes || '',
        first_call: data.first_call ?? false,
        // Default to empty arrays rather than null — keeps the checkbox
        // logic below simple (no null-checks needed at render time).
        unavailable_days: data.unavailable_days ?? [],
        // Dec 27, 2026: legacy lowercase values are converted to labels.
        match_type_preferences: normalizeMatchTypePreferences(data.match_type_preferences),
      })
      setCanResendSignup(data.canResendSignup ?? false)
      setLoading(false)
    }
    loadPlayer()
  }, [params.id])

  // Handles all simple (non-array) fields — text inputs, selects, and the
  // single active/first_call checkboxes.
  function handleChange(e) {
    const { name, value, type, checked } = e.target
    setForm((prev) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }))
  }

  // Toggles a single day in unavailable_days. Adds if absent, removes if present —
  // standard checkbox-group-as-array pattern.
  function toggleUnavailableDay(day) {
    setForm((prev) => {
      const current = prev.unavailable_days
      const next = current.includes(day)
        ? current.filter((d) => d !== day)
        : [...current, day]
      return { ...prev, unavailable_days: next }
    })
  }

  // Same pattern for match_type_preferences.
  function toggleMatchTypePreference(value) {
    setForm((prev) => {
      const current = prev.match_type_preferences
      const next = current.includes(value)
        ? current.filter((v) => v !== value)
        : [...current, value]
      return { ...prev, match_type_preferences: next }
    })
  }

  async function handleSubmit(e) {
    e.preventDefault()
    setSaving(true)

    const cleaned = {
      ...form,
      skill_self: form.skill_self === '' ? null : Number(form.skill_self),
      skill_admin: form.skill_admin === '' ? null : Number(form.skill_admin),
    }

    const res = await fetch(`/api/players/${params.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cleaned),
    })

    if (!res.ok) {
      alert('Error saving player.')
      setSaving(false)
      return
    }

    router.push('/players')
  }

  async function handleDelete() {
    const confirmed = window.confirm(
      `Are you sure you want to delete ${form.first_name} ${form.last_name}? This cannot be undone.`
    )
    if (!confirmed) return

    const res = await fetch(`/api/players/${params.id}`, { method: 'DELETE' })

    if (!res.ok) {
      alert('Error deleting player.')
      return
    }

    router.push('/players')
  }

  // Resend signup link — post-beta item #8. Single-recipient send via the
  // new POST /api/players/[id]/resend-signup endpoint, which re-verifies
  // both preconditions (active player, sent week exists) live rather than
  // trusting canResendSignup.
  async function handleResendSignup() {
    setResending(true)
    setResendStatus(null)
    try {
      const res = await fetch(`/api/players/${params.id}/resend-signup`, {
        method: 'POST',
      })
      const data = await res.json()

      if (!res.ok) {
        setResendStatus('error')
        setResendMessage(data?.error || 'Could not resend — try again.')
      } else {
        setResendStatus('success')
        setResendMessage(`Sent — week of ${data.weekLabel}.`)
      }
    } catch (err) {
      console.error('[players/[id]] handleResendSignup error:', err)
      setResendStatus('error')
      setResendMessage('Could not resend — try again.')
    } finally {
      setResending(false)
      // Clear the status indicator after a moment, same pattern used on
      // the admin settings page's save confirmations.
      setTimeout(() => setResendStatus(null), 4000)
    }
  }

  // Disabled reason shown next to the button — canResendSignup alone
  // doesn't distinguish *why* it's false, but form.active (already loaded
  // for the form itself) lets us give a specific, useful reason instead of
  // a generic greyed-out button.
  const resendDisabledReason = !form.active
    ? 'This player is inactive.'
    : 'No signup window is currently open.'

  if (loading) {
    return (
      <div className="min-h-screen bg-[#f1efe9] flex items-center justify-center text-gray-500 text-sm">
        Loading...
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-[#f1efe9]">
      <div className="bg-[#0f172a] px-4 md:px-8 py-5">
        <div className="max-w-2xl mx-auto flex justify-between items-center">
          <div>
            <h1 className="text-xl font-semibold text-white">Edit player</h1>
            <p className="text-xs text-slate-300 mt-0.5">
              {form.first_name} {form.last_name}
            </p>
          </div>
          <a href="/players" className="text-xs text-slate-300 hover:text-white">
            Cancel
          </a>
        </div>
      </div>

      <div className="px-4 md:px-8 py-6 max-w-2xl mx-auto">
        <div className="bg-white border border-gray-200 rounded-xl p-6">

          {/* ---------------------------------------------------------- */}
          {/* Resend signup link — post-beta item #8                     */}
          {/* ---------------------------------------------------------- */}
          <div className="border-b border-gray-100 pb-4 mb-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-medium text-gray-800">Resend signup link</div>
                <p className="text-xs text-gray-500 mt-0.5">
                  {canResendSignup
                    ? "Sends this week's personalised signup link again — useful if they say they never got it."
                    : resendDisabledReason}
                </p>
              </div>
              <button
                type="button"
                onClick={handleResendSignup}
                disabled={!canResendSignup || resending}
                className="bg-slate-700 text-white px-4 py-2 rounded-lg hover:bg-slate-800 text-sm font-medium disabled:opacity-40 disabled:hover:bg-slate-700 whitespace-nowrap"
              >
                {resending ? 'Sending...' : 'Resend'}
              </button>
            </div>
            {resendStatus === 'success' && (
              <p className="text-xs text-green-700 mt-2">{resendMessage}</p>
            )}
            {resendStatus === 'error' && (
              <p className="text-xs text-red-600 mt-2">{resendMessage}</p>
            )}
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm text-gray-600 mb-1">First name</label>
                <input
                  name="first_name"
                  value={form.first_name}
                  onChange={handleChange}
                  required
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-sm text-gray-600 mb-1">Last name</label>
                <input
                  name="last_name"
                  value={form.last_name}
                  onChange={handleChange}
                  required
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm text-gray-600 mb-1">Mobile</label>
              <input
                name="mobile_number"
                value={form.mobile_number}
                onChange={handleChange}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-sm text-gray-600 mb-1">Email</label>
              <input
                name="email"
                value={form.email}
                onChange={handleChange}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm text-gray-600 mb-1">Gender</label>
                <Select
                  name="gender"
                  value={form.gender}
                  onChange={handleChange}
                  placeholder="Select..."
                  options={[
                    { value: 'M', label: 'Male' },
                    { value: 'F', label: 'Female' },
                    { value: 'Other', label: 'Other' },
                  ]}
                />
              </div>
              <div>
                <label className="block text-sm text-gray-600 mb-1">Skill (self-reported)</label>
                <input
                  name="skill_self"
                  value={form.skill_self}
                  onChange={handleChange}
                  type="number"
                  min="1"
                  max="7"
                  step="0.5"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm text-gray-600 mb-1">Skill (admin rating)</label>
              <Select
                name="skill_admin"
                value={String(form.skill_admin)}
                onChange={handleChange}
                placeholder="Select rating..."
                options={getSkillOptions()}
              />
            </div>

            {/* ---------------------------------------------------------- */}
            {/* First Call flag                                            */}
            {/* ---------------------------------------------------------- */}
            <div className="border-t border-gray-100 pt-4">
              <label className="flex items-center gap-2 text-sm text-gray-700 font-medium">
                <input
                  type="checkbox"
                  name="first_call"
                  checked={form.first_call}
                  onChange={handleChange}
                />
                First Call
              </label>
              <p className="text-xs text-gray-500 mt-1">
                Contacted first for fill-in and sub requests when a session needs players.
              </p>
            </div>

            {/* ---------------------------------------------------------- */}
            {/* Unavailable Days — hard constraint                         */}
            {/* ---------------------------------------------------------- */}
            <div className="border-t border-gray-100 pt-4">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Unavailable days
              </label>
              <p className="text-xs text-gray-500 mb-2">
                This player is never contacted for fill-in or sub requests on these days,
                regardless of urgency.
              </p>
              <div className="grid grid-cols-3 gap-2">
                {UNAVAILABLE_DAY_OPTIONS.map((day) => (
                  <label key={day} className="flex items-center gap-1.5 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={form.unavailable_days.includes(day)}
                      onChange={() => toggleUnavailableDay(day)}
                    />
                    {day}
                  </label>
                ))}
              </div>
            </div>

            {/* ---------------------------------------------------------- */}
            {/* Match Type Preferences — soft preference                   */}
            {/* ---------------------------------------------------------- */}
            <div className="border-t border-gray-100 pt-4">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Match type preferences
              </label>
              <p className="text-xs text-gray-500 mb-2">
                Used to prioritise First Call broadcasts. Leave all unchecked to be treated
                as compatible with every match type.
              </p>
              <div className="grid grid-cols-2 gap-2">
                {MATCH_TYPE_OPTIONS.map((opt) => (
                  <label key={opt.value} className="flex items-center gap-1.5 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={form.match_type_preferences.includes(opt.value)}
                      onChange={() => toggleMatchTypePreference(opt.value)}
                    />
                    {opt.label}
                  </label>
                ))}
              </div>
            </div>

            <div className="border-t border-gray-100 pt-4">
              <label className="flex items-center gap-2 text-sm text-gray-600">
                <input
                  type="checkbox"
                  name="active"
                  checked={form.active}
                  onChange={handleChange}
                />
                Active player
              </label>
            </div>
            <div>
              <label className="block text-sm text-gray-600 mb-1">Notes</label>
              <textarea
                name="notes"
                value={form.notes}
                onChange={handleChange}
                rows={3}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div className="flex justify-between items-center pt-2">
              <button
                type="submit"
                disabled={saving}
                className="bg-blue-600 text-white px-6 py-2.5 rounded-lg hover:bg-blue-700 disabled:opacity-50 text-sm font-medium"
              >
                {saving ? 'Saving...' : 'Save changes'}
              </button>
              <button
                type="button"
                onClick={handleDelete}
                className="text-red-500 text-sm hover:text-red-700"
              >
                Delete player
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}