-- 0009_company_playbooks.sql
--
-- One row per company: the settings its admin wrote for the company-playbook
-- skill.
--
--   sales_target    the monthly revenue the company plans for
--   product_terms   how the company sells: discounts, minimums, payment terms
--   signoff_steps   who must approve an order before it counts as placed
--
-- This is company data, so it gets the same forced row-level security as every
-- other business table. It is stored as plain data and never as instructions:
-- the skill renders it inside a quoted block, and the tool that writes it puts
-- length limits on every field.
--
-- A company with no row is not an error. It has no playbook yet, and the skill
-- says which settings are missing.

create table if not exists public.company_playbooks (
  org_id text primary key,
  sales_target numeric(14, 2) not null default 0
    check (sales_target >= 0),
  -- The tool is the first guard; these checks are the database's copy of the
  -- same limits, so a script cannot write what the tool would refuse.
  product_terms text not null default ''
    check (length(product_terms) <= 600),
  signoff_steps text not null default ''
    check (length(signoff_steps) <= 600),
  updated_at timestamptz not null default now()
);

alter table public.company_playbooks enable row level security;
alter table public.company_playbooks force row level security;

drop policy if exists tenant_isolation on public.company_playbooks;
create policy tenant_isolation on public.company_playbooks
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The connector role gets this table and nothing more.
grant select, insert, update, delete
  on public.company_playbooks
  to app_connector;

revoke truncate on public.company_playbooks from app_connector;

-- Prove the guard is on before this file is recorded as applied, the same way
-- 0006 and 0007 do it.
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
     and c.relname = 'company_playbooks'
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;

  raise notice 'row-level security forced on company_playbooks';
end
$$;
