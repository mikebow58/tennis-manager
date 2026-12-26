'use client'

// SignOutButton.js -- admin navigation bar (despite the name) plus sign-out.
//
// REVISION (Dec 26, 2026 -- cron test log):
//   Added a "Test log" link to /admin/test-log, the cron test log page. It
//   sits after Settings. The page itself shows the guidance panels only when
//   TGM_TEST_MODE is 'true' in the environment; the run history is always
//   visible to a logged-in organizer. Remove the link here when testing is
//   finished if you do not want it in the production nav.
//   Nothing else in this file changed. /admin/test-log is an admin route, so
//   it needs no entry in the public-route allowlist below or in
//   lib/supabase-middleware.js.

import { createBrowserClient } from '@supabase/ssr'
import { useRouter, usePathname } from 'next/navigation'

export default function SignOutButton() {
  const router = useRouter()
  const pathname = usePathname()

  // Public (player-facing) route prefixes — admin nav must never render here.
  // BUG FIX (Aug 30, 2026 session): '/subs' was missing, so the confirm/
  // decline page (/subs/respond) was rendering the admin nav bar to
  // players. Add any new player-facing route prefix here AND to
  // isPublicRoute in lib/supabase-middleware.js — two separate allowlists,
  // both must be updated together.
  // UPDATED (Sept 2026 — Player page decision): no separate /portal route
  // is being built. The player's permanent status page lives at
  // /signup/[token], already covered by the '/signup' prefix below — no
  // new entry needed here.
  const isPublicRoute =
    pathname.startsWith('/signup') ||
    pathname.startsWith('/cancel') ||
    pathname.startsWith('/subs') ||
    pathname.startsWith('/contact') ||
    pathname.startsWith('/login')

  if (isPublicRoute) return null

  const supabase = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY
  )

  async function handleSignOut() {
    await supabase.auth.signOut()
    router.push('/login')
    router.refresh()
  }

  return (
    <nav className="border-b border-gray-200 px-4 md:px-8 py-3 flex items-center justify-between">
      <div className="flex items-center gap-4 md:gap-8">
        <span className="font-semibold text-gray-900 text-sm md:text-base">TRC</span>
        <a href="/" className="text-sm text-gray-600 hover:text-gray-900">Dashboard</a>
        <a href="/players" className="text-sm text-gray-600 hover:text-gray-900">Players</a>
        <a href="/weeks" className="text-sm text-gray-600 hover:text-gray-900">Weeks</a>
        <a href="/admin/settings" className="text-sm text-gray-600 hover:text-gray-900">Settings</a>
        <a href="/admin/test-log" className="text-sm text-gray-600 hover:text-gray-900">Test log</a>
      </div>
      <button
        onClick={handleSignOut}
        className="text-sm text-gray-500 hover:text-gray-900"
      >
        Sign out
      </button>
    </nav>
  )
}