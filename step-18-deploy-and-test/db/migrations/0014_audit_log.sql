-- 0014_audit_log.sql
--
-- Who called which tool, when, and how it ended. One row per audited call.
--
-- It never holds arguments or results: a customer's phone number or a token
-- would end up here forever. `detail` is a short machine word (an error's name),
-- so a failure can be grouped without copying its message, which might quote a
-- connection string.
--
-- Append-only: insert and select are granted, update and delete are not.

create table if not exists public.audit_log (
  org_id text not null,
  id bigint generated always as identity,
  user_id text not null,
  tool text not null,
  outcome text not null check (outcome in ('ok', 'error', 'threw')),
  duration_ms integer not null check (duration_ms >= 0),
  detail text,
  created_at timestamptz not null default now(),
  primary key (org_id, id)
);

create index if not exists audit_log_recent
  on public.audit_log (org_id, created_at desc);

alter table public.audit_log enable row level security;
alter table public.audit_log force row level security;
drop policy if exists tenant_isolation on public.audit_log;
create policy tenant_isolation on public.audit_log
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert on public.audit_log to app_connector;
revoke truncate on public.audit_log from app_connector;

do $$
begin
  if not exists (
    select 1 from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname = 'audit_log'
       and c.relrowsecurity
       and c.relforcerowsecurity
  ) then
    raise exception 'row-level security is not forced on: audit_log';
  end if;
end
$$;
