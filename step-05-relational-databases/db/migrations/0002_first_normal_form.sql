-- 0002_first_normal_form.sql
--
-- First normal form: every cell holds one value, and there are no repeating
-- groups. `staging.flat_sales` breaks it in exactly one place: four rows carry
-- two products in `product_name` and two categories in `category`.
--
-- This migration produces the same data with one product per row. It does not
-- touch the other faults yet: the customer is still copied onto every line, and
-- the product's category and price still sit on the line. Those are 2NF and 3NF
-- problems, and they are the next two migrations.

create table staging.flat_sales_1nf (
  -- The row handle from the flat table, kept so the split is traceable.
  row_id         bigint generated always as identity primary key,

  order_id       text          not null,
  order_date     date          not null,

  -- Still repeated on every line. 2NF and 3NF deal with that.
  customer_name  text          not null,
  customer_email text          not null,
  customer_city  text          not null,
  customer_phone text          not null,

  -- One product, one category. The columns are the same; what changed is the
  -- rule that a row may not hold "A, B" any more.
  product_name   text          not null,
  category       text          not null,

  unit_price     numeric(10,2) not null,
  quantity       integer       not null check (quantity > 0),
  line_total     numeric(12,2) generated always as (quantity * unit_price) stored
);

-- The rows that were already one product per line need no interpretation, so
-- they are copied as they are.
insert into staging.flat_sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city, customer_phone,
   product_name, category, unit_price, quantity)
select
  order_id, order_date, customer_name, customer_email, customer_city, customer_phone,
  product_name, category, unit_price, quantity
from staging.flat_sales
where position(',' in product_name) = 0;

-- The split needs to know what each half is worth. It gets that from the rows
-- where the same product appears on its own. Which price, though? A product can
-- have two prices in this table (the lamp rose in December), so the lookup takes
-- the price in force on THIS order's date: the most recent clean row for that
-- product on or before the order date. Taking the newest price overall would
-- charge November's order the December price and inflate the year by 4,650.00,
-- which is what this migration's first attempt did — and the check at the end
-- caught it.
--
-- The category cell in these rows is wrong too ("Lighting, Home" for a lamp and
-- a shade), so the category comes from the same lookup rather than from the cell.
insert into staging.flat_sales_1nf
  (order_id, order_date, customer_name, customer_email, customer_city, customer_phone,
   product_name, category, unit_price, quantity)
select
  f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city, f.customer_phone,
  btrim(part.name), price.category, price.unit_price, f.quantity
from staging.flat_sales f
cross join lateral unnest(string_to_array(f.product_name, ',')) as part(name)
join lateral (
  select earlier.category, earlier.unit_price
  from staging.flat_sales earlier
  where earlier.product_name = btrim(part.name)
    and position(',' in earlier.product_name) = 0
    and earlier.order_date <= f.order_date
  order by earlier.order_date desc
  limit 1
) price on true
where position(',' in f.product_name) > 0;

-- A migration that changes data should say what it expects the result to be and
-- stop if the result disagrees. Without this, a split that silently drops a
-- product (a name that does not match the catalog) would look like success.
do $$
declare
  rows_before   integer;
  rows_after    integer;
  money_before  numeric;
  money_after   numeric;
  units_before  integer;
  units_after   integer;
begin
  select count(*), sum(line_total), sum(quantity)
    into rows_before, money_before, units_before
    from staging.flat_sales;

  select count(*), sum(line_total), sum(quantity)
    into rows_after, money_after, units_after
    from staging.flat_sales_1nf;

  if money_before <> money_after then
    raise exception '1NF split changed the money: % before, % after', money_before, money_after;
  end if;

  if rows_after <> rows_before + 4 then
    raise exception '1NF split expected 4 extra rows, got %', rows_after - rows_before;
  end if;

  -- The units go up by exactly the four combined rows: a cell saying
  -- "one Aurora Desk Lamp, Linen Shade" recorded one unit for two products.
  if units_after <> units_before + 4 then
    raise exception '1NF split expected 4 extra units, got %', units_after - units_before;
  end if;

  raise notice '1NF: % rows became % rows; % PKR unchanged; units % -> % (one per split row)',
    rows_before, rows_after, money_after, units_before, units_after;
end $$;
