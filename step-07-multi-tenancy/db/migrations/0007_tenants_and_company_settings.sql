-- 0007_tenants_and_company_settings.sql
--
-- Two things that belong to a company but are not sales rows:
--
--   tenants           which database a company's queries go to, and its tier
--   company_settings  the currency, fiscal year and sales threshold for reports
--
-- Both carry `org_id` and get the same row-level security as the five business
-- tables, because "not a sales row" is not a reason to let one company read
-- another's. The policies use the one setting `forTenant()` sets, so a
-- connection that has not chosen a company sees nothing.
--
-- `tenants` is the record; the Worker reads a cache of it from KV, written by
-- `npm run sync-tenants`. A missing cache entry means "shared", which fails
-- closed: a dedicated company's rows are not in the shared database, so a wrong
-- answer is empty, never someone else's.

create table if not exists public.tenants (
  org_id text primary key,
  -- Shared tables with row-level security, or a database of the company's own.
  tier text not null default 'shared'
    check (tier in ('shared', 'dedicated')),
  -- The Hyperdrive binding in cloudflare.config.ts that holds this company's
  -- database. No connection string is stored: the binding is the only way in.
  database_binding text not null default 'HYPERDRIVE'
    check (database_binding ~ '^[A-Z][A-Z0-9_]*$'),
  created_at timestamptz not null default now()
);

create table if not exists public.company_settings (
  org_id text primary key,
  -- ISO 4217, three capital letters. The check is the database's copy of the
  -- rule the tool also applies, so a script cannot write a value the tool would
  -- refuse.
  currency text not null default 'PKR'
    check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month int not null default 7
    check (fiscal_year_start_month between 1 and 12),
  sales_threshold numeric(14, 2) not null default 0
    check (sales_threshold >= 0),
  updated_at timestamptz not null default now()
);

alter table public.tenants          enable row level security;
alter table public.company_settings enable row level security;

alter table public.tenants          force row level security;
alter table public.company_settings force row level security;

drop policy if exists tenant_isolation on public.tenants;
create policy tenant_isolation on public.tenants
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on public.company_settings;
create policy tenant_isolation on public.company_settings
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The connector role gets the two new tables and nothing more.
grant select, insert, update, delete
  on public.tenants, public.company_settings
  to app_connector;

revoke truncate on public.tenants, public.company_settings from app_connector;

-- Give the demo company its registry row, so a freshly migrated branch answers
-- the tier question for the only company the seed copies data into. The
-- transaction-local setting is the same one `forTenant()` uses; without it the
-- forced policy would refuse this insert, which is the guard working.
select set_config('app.tenant_id', 'demo-stockroom', true);

insert into public.tenants (org_id, tier, database_binding)
values ('demo-stockroom', 'shared', 'HYPERDRIVE')
on conflict (org_id) do nothing;

-- Prove the guard is on before this file is recorded as applied, the same way
-- 0006 does for the business tables.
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
     and c.relname in ('tenants', 'company_settings')
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;

  raise notice 'row-level security forced on tenants and company_settings';
end
$$;
