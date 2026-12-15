-- 0010_order_imports.sql
--
-- Tracks bulk order imports started by a tool call. The CSV rows are processed
-- in the background by a queue consumer; this table records progress so the
-- model can poll get_import_status.
--
-- A row is "done" when its order was written (or it was recorded as failed).
-- The import is "finished" when done_rows + failed_rows >= total_rows.

create table if not exists public.order_imports (
  org_id text not null,
  import_id text not null,
  requested_by text not null,
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  total_rows integer not null default 0 check (total_rows >= 0),
  done_rows integer not null default 0 check (done_rows >= 0),
  failed_rows integer not null default 0 check (failed_rows >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, import_id)
);

create table if not exists public.order_import_rows (
  org_id text not null,
  import_id text not null,
  row_number integer not null check (row_number >= 1),
  status text not null check (status in ('done', 'failed')),
  order_id text,
  error text,
  created_at timestamptz not null default now(),
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id)
    references public.order_imports (org_id, import_id)
    on delete cascade
);

alter table public.order_imports enable row level security;
alter table public.order_imports force row level security;
drop policy if exists tenant_isolation on public.order_imports;
create policy tenant_isolation on public.order_imports
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.order_import_rows enable row level security;
alter table public.order_import_rows force row level security;
drop policy if exists tenant_isolation on public.order_import_rows;
create policy tenant_isolation on public.order_import_rows
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert, update, delete on public.order_imports to app_connector;
grant select, insert, update, delete on public.order_import_rows to app_connector;
revoke truncate on public.order_imports from app_connector;
revoke truncate on public.order_import_rows from app_connector;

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
     and c.relname in ('order_imports', 'order_import_rows')
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;
end
$$;
