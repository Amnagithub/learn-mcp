-- 0016_inventory.sql
--
-- Stockroom Inventory's business schema, on the same shared branch as the
-- sales assistant (the free plan has no branch left, so the capstone reuses
-- step 09's branch; see cloudflare.config.ts). The sales tables stay where
-- they are: this app adds its own and never reads theirs.
--
-- The model is normalized to third normal form:
--
--   suppliers            one row per supplier a company buys from
--   inventory_products   one row per product, with its stock level and its
--                        reorder rule (the level and quantity)
--   stock_movements      every change to a stock level, append-only, so the
--                        current level can always be explained
--   purchase_orders      the order header (supplier, status, total, who)
--   purchase_order_lines the order's lines, one per product
--   stock_imports        one bulk import (a price list or a stock count)
--   stock_import_rows    its rows, with a reason for each failure
--
-- Every table carries `org_id` first and has forced row-level security, like
-- the sales tables (0006): the company is set per transaction by the step 6
-- helper, and a query that forgot its company filter still sees nothing.

create extension if not exists pgcrypto;

create table if not exists public.suppliers (
  org_id text not null,
  supplier_id uuid not null default gen_random_uuid(),
  name text not null,
  email text,
  phone text,
  lead_days integer not null default 7 check (lead_days between 0 and 365),
  terms text not null default 'Net 30',
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, supplier_id),
  unique (org_id, name)
);

create table if not exists public.inventory_products (
  org_id text not null,
  product_id uuid not null default gen_random_uuid(),
  sku text not null,
  name text not null,
  category text,
  unit text not null default 'unit',
  unit_cost numeric(12,2) not null default 0 check (unit_cost >= 0),
  sale_price numeric(12,2) not null default 0 check (sale_price >= 0),
  stock_qty integer not null default 0 check (stock_qty >= 0),
  reorder_point integer not null default 0 check (reorder_point >= 0),
  reorder_qty integer not null default 0 check (reorder_qty >= 0),
  supplier_id uuid,
  updated_at timestamptz not null default now(),
  primary key (org_id, product_id),
  unique (org_id, sku),
  foreign key (org_id, supplier_id)
    references public.suppliers (org_id, supplier_id)
);

-- The "what is low?" question, answered by an index instead of a scan.
create index if not exists inventory_products_low
  on public.inventory_products (org_id)
  where stock_qty <= reorder_point;

create table if not exists public.stock_movements (
  org_id text not null,
  movement_id uuid not null default gen_random_uuid(),
  product_id uuid not null,
  delta integer not null check (delta <> 0),
  reason text not null check (
    reason in ('received', 'sold', 'count', 'damaged', 'returned', 'adjustment')
  ),
  note text,
  reference text,
  created_by text not null,
  created_at timestamptz not null default now(),
  primary key (org_id, movement_id),
  foreign key (org_id, product_id)
    references public.inventory_products (org_id, product_id)
);

create index if not exists stock_movements_product
  on public.stock_movements (org_id, product_id, created_at desc);

create table if not exists public.purchase_orders (
  org_id text not null,
  po_id text not null,
  supplier_id uuid not null,
  status text not null default 'draft' check (
    status in ('draft', 'pending_approval', 'approved', 'sent', 'delivered', 'cancelled')
  ),
  total numeric(14,2) not null default 0,
  requested_by text not null,
  approved_by text,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz,
  primary key (org_id, po_id),
  foreign key (org_id, supplier_id)
    references public.suppliers (org_id, supplier_id)
);

create index if not exists purchase_orders_status
  on public.purchase_orders (org_id, status, created_at desc);

create table if not exists public.purchase_order_lines (
  org_id text not null,
  po_id text not null,
  line_no integer not null,
  product_id uuid not null,
  quantity integer not null check (quantity > 0),
  unit_cost numeric(12,2) not null check (unit_cost >= 0),
  primary key (org_id, po_id, line_no),
  foreign key (org_id, po_id)
    references public.purchase_orders (org_id, po_id) on delete cascade,
  foreign key (org_id, product_id)
    references public.inventory_products (org_id, product_id)
);

create table if not exists public.stock_imports (
  org_id text not null,
  import_id text not null,
  kind text not null check (kind in ('price_list', 'stock_count')),
  status text not null default 'queued' check (
    status in ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')
  ),
  total_rows integer not null default 0,
  done_rows integer not null default 0,
  failed_rows integer not null default 0,
  requested_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, import_id)
);

create table if not exists public.stock_import_rows (
  org_id text not null,
  import_id text not null,
  row_number integer not null,
  status text not null check (status in ('done', 'failed')),
  sku text,
  error text,
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id)
    references public.stock_imports (org_id, import_id) on delete cascade
);

-- The playbook's sales target becomes a purchasing budget for this app. The
-- old column stays (earlier steps still read it); this app reads the new one.
alter table public.company_playbooks
  add column if not exists purchase_budget numeric(14, 2) not null default 0
  check (purchase_budget >= 0);

-- Row-level security, the same shape as every business table.
alter table public.suppliers           enable row level security;
alter table public.inventory_products  enable row level security;
alter table public.stock_movements     enable row level security;
alter table public.purchase_orders     enable row level security;
alter table public.purchase_order_lines enable row level security;
alter table public.stock_imports       enable row level security;
alter table public.stock_import_rows   enable row level security;

alter table public.suppliers           force row level security;
alter table public.inventory_products  force row level security;
alter table public.stock_movements     force row level security;
alter table public.purchase_orders     force row level security;
alter table public.purchase_order_lines force row level security;
alter table public.stock_imports       force row level security;
alter table public.stock_import_rows   force row level security;

do $$
declare
  t text;
begin
  foreach t in array array[
    'suppliers', 'inventory_products', 'stock_movements', 'purchase_orders',
    'purchase_order_lines', 'stock_imports', 'stock_import_rows'
  ] loop
    execute format('drop policy if exists tenant_isolation on public.%I', t);
    execute format(
      'create policy tenant_isolation on public.%I for all
         using (org_id = current_setting(''app.tenant_id'', true))
         with check (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  end loop;
end
$$;

grant select, insert, update, delete
  on public.suppliers, public.inventory_products, public.purchase_orders,
     public.purchase_order_lines, public.stock_imports, public.stock_import_rows
  to app_connector;

-- The movement log is append-only: a stock level is corrected by a new
-- movement, never by editing history.
grant select, insert on public.stock_movements to app_connector;
revoke update, delete, truncate on public.stock_movements from app_connector;

do $$
declare
  t text;
begin
  foreach t in array array[
    'suppliers', 'inventory_products', 'stock_movements', 'purchase_orders',
    'purchase_order_lines', 'stock_imports', 'stock_import_rows'
  ] loop
    if not exists (
      select 1 from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = t
         and c.relrowsecurity and c.relforcerowsecurity
    ) then
      raise exception 'row-level security is not forced on: %', t;
    end if;
  end loop;
end
$$;
