-- 0008_pgvector_and_passages.sql
--
-- Search by meaning, inside the same Neon database and under the same tenant
-- guard as the rest of the business data.
--
-- pgvector adds the `vector` type and distance operators. We store one embedding
-- per passage (one rule) and one per product description. The column dimension
-- (1024) matches the bge-m3 model; a different model would need a different
-- column and a fresh embed of every row.
--
-- The new tables carry org_id and forced row-level security, exactly like the
-- tables in 0006/0007. A search that forgets the company is still blocked by the
-- database, and a write for another company is refused.

create extension if not exists vector;

create table if not exists public.policy_documents (
  id          bigserial primary key,
  org_id      text not null,
  title       text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (org_id, title)
);

create table if not exists public.policy_passages (
  id          bigserial primary key,
  org_id      text not null,
  document_id bigint not null references public.policy_documents(id) on delete cascade,
  line_start  integer not null,
  line_end    integer not null,
  content     text not null,
  embedding   vector(1024) not null,
  constraint policy_passages_line_range check (line_start > 0 and line_end >= line_start)
);

create index if not exists policy_documents_org_id_idx
  on public.policy_documents (org_id);

create index if not exists policy_passages_org_document_idx
  on public.policy_passages (org_id, document_id);

-- Product descriptions give meaning-search something to embed. The column is
-- nullable so existing rows stay valid; the embed script fills both.
alter table public.products
  add column if not exists description text,
  add column if not exists description_embedding vector(1024);

-- Row-level security, same shape as 0006/0007: on, forced, and failing closed.
alter table public.policy_documents enable row level security;
alter table public.policy_passages  enable row level security;

alter table public.policy_documents force row level security;
alter table public.policy_passages  force row level security;

drop policy if exists tenant_isolation on public.policy_documents;
create policy tenant_isolation on public.policy_documents
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on public.policy_passages;
create policy tenant_isolation on public.policy_passages
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The connector role needs access to the new tables. It does not get BYPASSRLS.
grant select, insert, update, delete on public.policy_documents to app_connector;
grant select, insert, update, delete on public.policy_passages to app_connector;
grant usage, select on sequence public.policy_documents_id_seq to app_connector;
grant usage, select on sequence public.policy_passages_id_seq to app_connector;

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
     and c.relname in (
       'customers', 'categories', 'products', 'orders', 'order_items',
       'tenants', 'company_settings', 'policy_documents', 'policy_passages'
     )
     and not (c.relrowsecurity and c.relforcerowsecurity);

  if missing is not null then
    raise exception 'row-level security is not forced on: %', missing;
  end if;

  raise notice 'row-level security forced on the business and search tables';
end
$$;
