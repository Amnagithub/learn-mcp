-- 0006_row_level_security.sql
--
-- The database's own guard, behind the tool code.
--
-- Every tool already passes the company from the verified token as `$1`. This
-- migration makes that the second line of defence rather than the only one: if
-- a query ever forgets its company filter, Postgres still hides the rows.
--
-- Two settings matter:
--   * ENABLE ROW LEVEL SECURITY makes the policies apply to ordinary roles.
--   * FORCE ROW LEVEL SECURITY makes them apply to the table's owner too. That
--     is the one people forget: the owner is exactly the role the migration and
--     seed scripts connect as, and without FORCE they would see everything.
--
-- The policy is written for ALL roles, not just app_connector, so there is no
-- role left that reads business rows without the check. The consequence is
-- deliberate: a script now has to set the company before it touches these
-- tables, as `forTenant()` does. A connection that sets nothing sees nothing.
--
-- `current_setting('app.tenant_id', true)` returns null when nothing has been
-- set, and `org_id = null` is never true, so every read comes back empty and
-- every write is refused. The guard fails closed.
--
-- USING      — which rows a SELECT, UPDATE or DELETE may see.
-- WITH CHECK — which rows an INSERT or UPDATE may write.
-- Both are needed: a policy with only USING refuses nothing on the way in.

alter table public.customers   enable row level security;
alter table public.categories  enable row level security;
alter table public.products    enable row level security;
alter table public.orders      enable row level security;
alter table public.order_items enable row level security;

alter table public.customers   force row level security;
alter table public.categories  force row level security;
alter table public.products    force row level security;
alter table public.orders      force row level security;
alter table public.order_items force row level security;

drop policy if exists tenant_isolation on public.customers;
create policy tenant_isolation on public.customers
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on public.categories;
create policy tenant_isolation on public.categories
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on public.products;
create policy tenant_isolation on public.products
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on public.orders;
create policy tenant_isolation on public.orders
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on public.order_items;
create policy tenant_isolation on public.order_items
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Prove the guard is on before this file is recorded as applied: a table added
-- later without a policy would otherwise be a silent hole.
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
     and c.relname in ('customers', 'categories', 'products', 'orders', 'order_items')
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;

  raise notice 'row-level security forced on the five business tables';
end
$$;
