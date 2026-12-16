-- 0013_events.sql
--
-- Step 15's two event tables.
--
--   event_outbox  written in the same transaction as the change that caused
--                 the event (an order, a crossed threshold). A row here means
--                 "this happened and was committed"; the queue publisher marks
--                 it published after delivery. Because the insert shares the
--                 transaction, a rolled-back order leaves no event, and a
--                 failed queue send leaves the row for a retry.
--
--   server_events the delivered log, one row per event, read by events/poll
--                 and by the list_recent_events fallback. `seq` is the
--                 opaque cursor's position, and (org_id, event_id) is unique,
--                 so a duplicate delivery is dropped by the insert itself.

create table if not exists public.event_outbox (
  org_id text not null,
  event_id text not null,
  name text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  primary key (org_id, event_id)
);

create index if not exists event_outbox_unpublished
  on public.event_outbox (org_id, created_at)
  where published_at is null;

alter table public.event_outbox enable row level security;
alter table public.event_outbox force row level security;
drop policy if exists tenant_isolation on public.event_outbox;
create policy tenant_isolation on public.event_outbox
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The publisher updates published_at and attempts; nothing deletes an event.
grant select, insert, update on public.event_outbox to app_connector;
revoke truncate on public.event_outbox from app_connector;

create table if not exists public.server_events (
  org_id text not null,
  seq bigint generated always as identity,
  event_id text not null,
  name text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  primary key (org_id, seq),
  unique (org_id, event_id)
);

-- The poll query is (company, name, seq > cursor) ordered by seq.
create index if not exists server_events_poll
  on public.server_events (org_id, name, seq);

alter table public.server_events enable row level security;
alter table public.server_events force row level security;
drop policy if exists tenant_isolation on public.server_events;
create policy tenant_isolation on public.server_events
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Append-only: the log is a record, so no update or delete is granted.
grant select, insert on public.server_events to app_connector;
revoke truncate on public.server_events from app_connector;

do $$
declare
  missing text;
begin
  select string_agg(c.relname, ', ' order by c.relname)
    into missing
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
     and c.relkind = 'r'
     and c.relname in ('event_outbox', 'server_events')
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;
end
$$;
