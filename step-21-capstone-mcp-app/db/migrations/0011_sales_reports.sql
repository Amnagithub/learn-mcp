-- 0011_sales_reports.sql
--
-- One row per sales-report Workflow run. The Workflow writes progress here so
-- the model can check a run with get_report_status, and so an approval that
-- arrives days later has a durable place to land.
--
-- The row is keyed by (org_id, run_id), which is what makes the Workflow's
-- "save the report" step idempotent: a retried step upserts the same row
-- instead of writing a second partial report.

create table if not exists public.sales_reports (
  org_id text not null,
  run_id text not null,
  year integer not null check (year between 2000 and 2100),
  status text not null default 'queued'
    check (status in (
      'queued', 'reading', 'awaiting_approval', 'approved',
      'published', 'refused', 'expired', 'failed'
    )),
  current_step text not null default 'queued',
  requested_by text not null,
  approved_by text,
  summary jsonb,
  total_orders integer not null default 0 check (total_orders >= 0),
  total_units integer not null default 0 check (total_units >= 0),
  total_revenue numeric(14, 2) not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  primary key (org_id, run_id)
);

alter table public.sales_reports enable row level security;
alter table public.sales_reports force row level security;
drop policy if exists tenant_isolation on public.sales_reports;
create policy tenant_isolation on public.sales_reports
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- No delete: a finished report is part of the company's record.
grant select, insert, update on public.sales_reports to app_connector;
revoke truncate on public.sales_reports from app_connector;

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
     and c.relname in ('sales_reports')
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;
end
$$;
