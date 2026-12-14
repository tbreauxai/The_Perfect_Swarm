-- Per-app profile store for The_Perfect_Swarm.
-- NOT APPLIED. Review and approve before running this migration.
--
-- One row per app id. The row body is the validated AppProfile object.
-- Only the service role reads or writes this table; no anon/authenticated policy.
create table if not exists public.swarm_app_profiles (
  app_id text primary key,
  profile jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.swarm_app_profiles enable row level security;

comment on table public.swarm_app_profiles is
  'Saved per-app swarm profiles. Service-role access only; one row per app.';

notify pgrst, 'reload schema';
