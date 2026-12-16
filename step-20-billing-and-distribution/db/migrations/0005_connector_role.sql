-- 0005_connector_role.sql
--
-- Who the Worker connects as.
--
-- Until now the server used the owner role, the same one that runs migrations.
-- That role can change the schema and, because Neon's owner roles carry
-- BYPASSRLS, it can also ignore every row-level security policy. A bug in the
-- server would therefore have the power to undo its own guard.
--
-- `app_connector` can read and write business rows and nothing else: no schema
-- changes, no TRUNCATE (row-level security does not apply to TRUNCATE), and
-- NOBYPASSRLS, so the policies in 0006 apply to it like any other role.
--
-- The role is created here rather than in the Neon console on purpose. A role
-- made in the console or through Neon's API joins `neon_superuser`, which has
-- BYPASSRLS: it would silently skip every policy.
--
-- No password is set here. A password in a committed migration would be a
-- credential in git; the owner sets it in the console when the Hyperdrive
-- config is created, and only the Hyperdrive request ever carries it.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_connector') then
    create role app_connector
      login
      nosuperuser
      nocreatedb
      nocreaterole
      noreplication
      nobypassrls;
    raise notice 'created role app_connector';
  else
    -- SUPERUSER is deliberately absent here: PostgreSQL needs superuser rights
    -- to change that attribute at all, even to NOSUPERUSER. The role is created
    -- with it off above, and this check proves nothing turned it back on.
    alter role app_connector
      nocreatedb
      nocreaterole
      noreplication
      nobypassrls;
    raise notice 'role app_connector already exists';
  end if;
end
$$;

do $$
declare
  skip boolean;
begin
  select rolbypassrls or rolsuper into skip
    from pg_roles where rolname = 'app_connector';

  if skip then
    raise exception 'app_connector bypasses row-level security; it must not';
  end if;
end
$$;

-- If the role ever ends up in Neon's superuser group, stop the migration:
-- membership there grants BYPASSRLS and would make every policy in 0006
-- decorative. It is checked rather than revoked because revoking a membership
-- needs rights the owner does not have.
do $$
begin
  if exists (
    select 1
      from pg_auth_members m
      join pg_roles r on r.oid = m.member
      join pg_roles g on g.oid = m.roleid
     where r.rolname = 'app_connector'
       and g.rolname = 'neon_superuser'
  ) then
    raise exception 'app_connector is a member of neon_superuser and would bypass row-level security';
  end if;
end
$$;

-- Read and write business rows.
grant usage on schema public to app_connector;
grant select, insert, update, delete
  on public.customers, public.categories, public.products,
     public.orders, public.order_items
  to app_connector;

-- The flat sample year, read-only, because compare_designs reads it as the
-- "before" side. It is the imported sample data, not a company's records, so it
-- has no policy; the server may only read it.
grant usage on schema staging to app_connector;
grant select on staging.flat_sales to app_connector;

-- Say no to the two rights that would let the server remove its own guard.
revoke create on schema public from app_connector;
revoke create on schema staging from app_connector;
revoke truncate on all tables in schema public from app_connector;
revoke truncate on all tables in schema staging from app_connector;
