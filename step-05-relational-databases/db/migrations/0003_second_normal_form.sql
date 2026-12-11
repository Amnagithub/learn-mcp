-- 0003_second_normal_form.sql
--
-- Second normal form: in a table with a composite key, every other column
-- depends on the whole key, not on part of it.
--
-- In `staging.flat_sales_1nf` the key is (order_id, product_name). Two groups
-- of columns break the rule:
--
--   * the product's category and catalog price depend on the product alone,
--     never on which order it appeared in;
--   * the order date and the customer's details depend on the order alone,
--     never on which product was on the line.
--
-- So the table becomes three: what a product is, what an order is, and the line
-- that joins them. The customer still lives on the order, which breaks 3NF and
-- is the next migration's job.

create table staging.products_2nf (
  product_name text          primary key,
  category     text          not null,
  unit_price   numeric(10,2) not null check (unit_price >= 0)
);

create table staging.orders_2nf (
  order_id       text not null primary key,
  order_date     date not null,

  -- Correct for 2NF, wrong for 3NF: these describe the customer, not the order.
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null,
  customer_phone text not null
);

create table staging.order_items_2nf (
  order_id     text not null references staging.orders_2nf (order_id),
  product_name text not null references staging.products_2nf (product_name),

  quantity     integer       not null check (quantity > 0),

  -- The price charged. This is the copy we keep on purpose, and 2NF is where it
  -- appears: what the customer paid depends on this order and this product, so
  -- it belongs to the key. It is not the product's catalog price, which changes.
  unit_price   numeric(10,2) not null check (unit_price >= 0),

  -- One row per order and product. That is what choosing this key means: a
  -- product cannot appear twice in the same order.
  primary key (order_id, product_name)
);

-- The key has a consequence. `staging.flat_sales_1nf` records Canvas Storage Bin
-- twice in SO-1045: once from the bundle that held it with the bamboo organiser,
-- and once as a line of its own, both at 950.00. Those two rows say the same
-- thing (this order bought this product at this price), so the key forces them
-- into one row of 11 units. Before merging, make sure no order buys one product
-- at two different prices: that would be a different fact, and this table would
-- silently pick one price for it.
do $$
declare
  conflicting integer;
begin
  select count(*) into conflicting
  from (
    select order_id, product_name
    from staging.flat_sales_1nf
    group by order_id, product_name
    having count(distinct unit_price) > 1
  ) clash;

  if conflicting > 0 then
    raise exception '% product(s) are sold at two prices inside one order; (order_id, product_name) cannot be the key', conflicting;
  end if;
end $$;

-- What a product is. The catalog price is the most recent price anyone was
-- charged for it: `Aurora Desk Lamp` was 4,200.00 until December and 4,650.00
-- after, and a product table can hold only one of them.
insert into staging.products_2nf (product_name, category, unit_price)
select distinct on (product_name)
       product_name, category, unit_price
from staging.flat_sales_1nf
order by product_name, order_date desc;

-- What an order is. One row per order, taking the details from its first line;
-- every line of an order agrees on them, which is the whole point of the fault
-- we are fixing.
insert into staging.orders_2nf
  (order_id, order_date, customer_name, customer_email, customer_city, customer_phone)
select distinct on (order_id)
       order_id, order_date, customer_name, customer_email, customer_city, customer_phone
from staging.flat_sales_1nf
order by order_id, row_id;

-- The line itself: which order, which product, how many, at what price. The
-- grouping is the key at work: same order, same product, one row.
insert into staging.order_items_2nf (order_id, product_name, quantity, unit_price)
select order_id, product_name, sum(quantity)::integer, min(unit_price)
from staging.flat_sales_1nf
group by order_id, product_name;

do $$
declare
  money_before numeric;
  money_after  numeric;
  lines_before integer;
  lines_after  integer;
  expected     integer;
begin
  select sum(line_total), count(*) into money_before, lines_before from staging.flat_sales_1nf;

  select sum(quantity * unit_price), count(*) into money_after, lines_after
    from staging.order_items_2nf;

  select count(*) into expected
  from (select distinct order_id, product_name from staging.flat_sales_1nf) pairs;

  if money_before <> money_after then
    raise exception '2NF split changed the money: % before, % after', money_before, money_after;
  end if;

  if lines_after <> expected then
    raise exception '2NF expected % lines, got %', expected, lines_after;
  end if;

  raise notice '2NF: % lines -> % lines (% merged), % products, % orders; % PKR unchanged',
    lines_before, lines_after, lines_before - lines_after,
    (select count(*) from staging.products_2nf),
    (select count(*) from staging.orders_2nf),
    money_after;
end $$;
