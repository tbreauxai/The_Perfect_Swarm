-- Needs approval before it is applied. The learning loop writes a row here only
-- when a graded feedback update fails, then drains due rows on the next run.
create table if not exists public.swarm_feedback_outbox (
  id uuid primary key default gen_random_uuid(),
  app_id text not null,
  workflow_id text not null,
  payload jsonb not null,
  attempts integer not null default 0,
  next_retry_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now()
);

create index if not exists swarm_feedback_outbox_due_idx
  on public.swarm_feedback_outbox (next_retry_at);

alter table public.swarm_feedback_outbox enable row level security;

revoke all on table public.swarm_feedback_outbox from anon, authenticated;
grant all on table public.swarm_feedback_outbox to service_role;

notify pgrst, 'reload schema';
