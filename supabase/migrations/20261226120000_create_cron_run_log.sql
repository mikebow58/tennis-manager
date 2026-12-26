-- =============================================================================
-- 20261226120000_create_cron_run_log.sql
--
-- PURPOSE
--   Creates public.cron_run_log: one row per authorized cron invocation,
--   written by the withCronLog() wrapper (lib/cron-log.js) and read by the
--   admin page /admin/test-log.
--
--   Each row records what the cron was expected to do (a read-only snapshot
--   taken BEFORE the cron ran), what it actually returned, the results of
--   independent verification checks run AFTER it, an overall verdict, and
--   guidance on which cron to run next.
--
-- WHAT IS STORED
--   IDs, counts, status values and short human-readable check text only.
--   Never store player email addresses, phone numbers or signup tokens in
--   any jsonb column. (lib/cron-log.js and lib/test-guide.js must follow this.)
--
-- RUN ORDER
--   Apply on the DEV Supabase project via the SQL editor AFTER the code that
--   references the table is deployed (the wrapper tolerates a missing table
--   and logs a console warning instead of failing the cron, but there is no
--   point deploying the page before the table exists).
--   Not intended for production until the testing phase is over and we decide
--   whether to keep the log there.
--
-- CONVENTIONS FOLLOWED
--   - Explicit grants on a new table (Supabase Data API change, 2026):
--     service_role and authenticated only. anon gets nothing.
--   - RLS enabled; authenticated (organizer) has full access, matching the
--     project's RLS Access Model. service_role bypasses RLS.
--   - Identity primary key (bigint). Identity columns do not need separate
--     sequence grants for inserts, unlike serial/bigserial.
-- =============================================================================

create table if not exists public.cron_run_log (
  id            bigint generated always as identity primary key,

  -- Folder name under app/api/cron/, e.g. 'daily-8am'.
  cron_name     text        not null,

  started_at    timestamptz not null,
  finished_at   timestamptz,
  elapsed_ms    integer,

  -- HTTP status the cron handler returned (200 normally).
  http_status   integer,

  -- The JSON the cron itself returned (its own "outcomes" summary).
  outcome       jsonb,

  -- Read-only snapshot taken before the run: what the cron should do now.
  expected      jsonb,

  -- Array of { name, status: 'pass'|'warn'|'fail'|'skipped', detail } objects
  -- from the independent post-run verification.
  checks        jsonb,

  -- Overall result. 'error' = handler threw or returned non-2xx.
  -- 'n/a' = no guide is defined for this cron yet (phase 1 rollout).
  verdict       text        not null default 'n/a'
                check (verdict in ('pass', 'warn', 'fail', 'error', 'n/a')),

  -- Why guide logic was skipped, if it was (time budget, guide error, etc.).
  guide_note    text,

  -- Array of { cron, when, expect } objects: which cron to run next and what
  -- it should do given the state this run left behind.
  next_steps    jsonb,

  -- 'vercel-cron' when Vercel's scheduler called it, 'manual' for curl runs.
  trigger       text,

  created_at    timestamptz not null default now()
);

create index if not exists cron_run_log_started_at_idx
  on public.cron_run_log (started_at desc);

create index if not exists cron_run_log_name_started_idx
  on public.cron_run_log (cron_name, started_at desc);

-- 1. Grants (anon intentionally gets none)
grant select, insert, update, delete on public.cron_run_log to service_role;
grant select, insert, update, delete on public.cron_run_log to authenticated;

-- 2. Row level security
alter table public.cron_run_log enable row level security;

-- 3. Policy: the logged-in organizer can do everything; service_role bypasses RLS.
drop policy if exists "cron_run_log authenticated full access" on public.cron_run_log;
create policy "cron_run_log authenticated full access"
  on public.cron_run_log
  for all
  to authenticated
  using (true)
  with check (true);