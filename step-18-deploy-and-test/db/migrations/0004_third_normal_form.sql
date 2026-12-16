-- 0004_third_normal_form.sql
--
-- Third normal form: no column depends on another non-key column. Each fact is
-- stored once, in the table for the thing it describes.
--
-- `staging.orders_2nf` still holds the customer's name, email, city and phone,
-- so those depend on the customer rather than on the order. `products_2nf`
-- still holds the category as text, so the category's name depends on the
-- category, not on the product.
--
-- This migration builds the real design in `public`, the schema the server will
-- read from: customers, categories, products, orders and order_items. Every row
-- belongs to a company, and the company is part of every key and every foreign
-- key, so no row can ever point at another company's row.
--
-- The sample data lands under the company id 'demo-stockroom'. That is not a
-- company in the auth database: it is a fixed demo tenant, and
-- `npm run seed -- --org <your org id>` copies these rows into a real company.

create table public.customers (
  org_id      text not null,
  customer_id text not null,
  name        text not null,
  email       text not null,
  city        text not null,
  phone       text not null,

  -- The company comes first in the key, so two companies can both have `c01`
  -- without colliding, and every lookup by customer is also scoped by company.
  primary key (org_id, customer_id),

  -- One company cannot hold the same email twice.
  constraint customers_email_unique unique (org_id, email),

  constraint customers_org_not_empty check (org_id <> ''),
  constraint customers_name_not_empty check (name <> ''),
  constraint customers_email_shape check (email like '%_@_%._%')
);

create table public.categories (
  org_id      text not null,
  category_id text not null,
  name        text not null,

  primary key (org_id, category_id),
  constraint categories_name_unique unique (org_id, name),
  constraint categories_org_not_empty check (org_id <> ''),
  constraint categories_name_not_empty check (name <> '')
);

create table public.products (
  org_id      text not null,
  product_id  text not null,
  category_id text not null,
  name        text not null,

  -- The catalog price: what the product costs today.
  unit_price  numeric(10,2) not null,

  primary key (org_id, product_id),
  constraint products_name_unique unique (org_id, name),
  constraint products_price_not_negative check (unit_price >= 0),
  constraint products_org_not_empty check (org_id <> ''),

  -- Both columns are in the reference: a product can only use a category that
  -- belongs to the same company.
  constraint products_category_fk
    foreign key (org_id, category_id) references public.categories (org_id, category_id)
);

create table public.orders (
  org_id      text not null,
  order_id    text not null,
  customer_id text not null,
  order_date  date not null,
  status      text not null default 'completed',

  primary key (org_id, order_id),
  constraint orders_status_known
    check (status in ('draft', 'placed', 'completed', 'cancelled')),
  constraint orders_org_not_empty check (org_id <> ''),

  constraint orders_customer_fk
    foreign key (org_id, customer_id) references public.customers (org_id, customer_id)
);

create table public.order_items (
  org_id     text not null,
  order_id   text not null,
  line_no    integer not null,
  product_id text not null,
  quantity   integer not null,

  -- The price the customer paid on this line. This copy is deliberate: it must
  -- not change when the catalog price changes, and it is what makes a past
  -- invoice reproducible. 3NF would move it out; the business needs it here.
  unit_price numeric(10,2) not null,

  primary key (org_id, order_id, line_no),
  constraint order_items_quantity_positive check (quantity > 0),
  constraint order_items_price_not_negative check (unit_price >= 0),
  constraint order_items_org_not_empty check (org_id <> ''),

  -- Deleting an order takes its lines with it; deleting a product must not,
  -- because the lines are a record of sales that happened.
  constraint order_items_order_fk
    foreign key (org_id, order_id) references public.orders (org_id, order_id)
    on delete cascade,
  constraint order_items_product_fk
    foreign key (org_id, product_id) references public.products (org_id, product_id)
);

comment on column public.order_items.unit_price is
  'The price charged on this line, copied from the catalog at the time of sale. Deliberately not normalized: a later price change must not rewrite past invoices.';
comment on column public.products.unit_price is
  'The current catalog price. Compare with order_items.unit_price, which is the price actually charged.';

-- ---------------------------------------------------------------------------
-- Move the data in.
--
-- Ids are generated here rather than taken from the spreadsheet, and they are
-- local to the company (`c01`, `p01`, ...). Two companies can both have `c01`:
-- the primary key is (org_id, customer_id).
-- ---------------------------------------------------------------------------

insert into public.customers (org_id, customer_id, name, email, city, phone)
select
  'demo-stockroom',
  'c' || lpad(row_number() over (order by latest.customer_name)::text, 2, '0'),
  latest.customer_name, latest.customer_email, latest.customer_city, latest.customer_phone
from (
  -- Each customer once, with the details from their most recent order. For
  -- Sunrise Stationers that is Lahore: the move is the current address, and the
  -- older rows are the duplicate that 3NF removes.
  select distinct on (customer_name)
         customer_name, customer_email, customer_city, customer_phone
  from staging.orders_2nf
  order by customer_name, order_date desc
) latest;

insert into public.categories (org_id, category_id, name)
select
  'demo-stockroom',
  'cat' || lpad(row_number() over (order by category)::text, 2, '0'),
  category
from (select distinct category from staging.products_2nf) categories;

insert into public.products (org_id, product_id, category_id, name, unit_price)
select
  'demo-stockroom',
  'p' || lpad(row_number() over (order by p.product_name)::text, 2, '0'),
  c.category_id, p.product_name, p.unit_price
from staging.products_2nf p
join public.categories c
  on c.org_id = 'demo-stockroom' and c.name = p.category;

insert into public.orders (org_id, order_id, customer_id, order_date, status)
select
  'demo-stockroom', o.order_id, c.customer_id, o.order_date, 'completed'
from staging.orders_2nf o
join public.customers c
  on c.org_id = 'demo-stockroom' and c.name = o.customer_name;

insert into public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
select
  'demo-stockroom',
  i.order_id,
  (row_number() over (partition by i.order_id order by i.product_name))::integer,
  p.product_id,
  i.quantity,
  i.unit_price
from staging.order_items_2nf i
join public.products p
  on p.org_id = 'demo-stockroom' and p.name = i.product_name;

-- The 1NF and 2NF tables were scaffolding for the walkthrough. Keeping them
-- would mean four copies of the same facts, which is the problem this migration
-- exists to remove. `staging.flat_sales` stays: the compare_designs tool needs
-- the broken version to show what the design prevents.
drop table staging.order_items_2nf;
drop table staging.orders_2nf;
drop table staging.products_2nf;
drop table staging.flat_sales_1nf;

do $$
declare
  money_source numeric;
  money_target numeric;
begin
  select sum(line_total) into money_source from staging.flat_sales;
  select sum(quantity * unit_price) into money_target
    from public.order_items where org_id = 'demo-stockroom';

  if money_source <> money_target then
    raise exception '3NF move changed the money: % in the spreadsheet, % in the design', money_source, money_target;
  end if;

  if (select count(*) from public.order_items where org_id = 'demo-stockroom') <> 101 then
    raise exception 'expected 101 order lines, found %',
      (select count(*) from public.order_items where org_id = 'demo-stockroom');
  end if;

  if (select count(*) from public.orders where org_id = 'demo-stockroom') <> 48 then
    raise exception 'expected 48 orders, found %',
      (select count(*) from public.orders where org_id = 'demo-stockroom');
  end if;

  raise notice '3NF: % customers, % categories, % products, % orders, % lines; % PKR',
    (select count(*) from public.customers where org_id = 'demo-stockroom'),
    (select count(*) from public.categories where org_id = 'demo-stockroom'),
    (select count(*) from public.products where org_id = 'demo-stockroom'),
    (select count(*) from public.orders where org_id = 'demo-stockroom'),
    (select count(*) from public.order_items where org_id = 'demo-stockroom'),
    money_target;
end $$;
