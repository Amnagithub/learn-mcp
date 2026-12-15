-- 0001_flat_sales.sql
--
-- The spreadsheet Stockroom's sales team has been keeping, loaded as it is.
--
-- One row per order line, with the customer's details and the product's name,
-- category and price repeated on every row. Nothing here is normalized on
-- purpose: the next migration is the one that fixes it, and the faults have to
-- exist first for that migration to mean anything.
--
-- The `staging` schema holds the imported data, so it is obvious at a glance
-- that these tables are raw input and not part of the business design. The
-- normalized tables in the next migration go in `public`, beside the auth data.
--
-- This is a data migration, not a schema the server reads from. It is here so
-- every branch of the database starts from the same year of sales, and so the
-- model can be shown the before and the after of the same question.

create schema staging;

create table staging.flat_sales (
  -- A row handle. The key a spreadsheet would actually give you is
  -- (order_id, product_name), and that is exactly what cannot work here:
  -- `product_name` sometimes holds two products.
  row_id          bigint generated always as identity primary key,

  order_id        text          not null,
  order_date      date          not null,

  -- Repeating the customer on every line is what makes a move half-land.
  customer_name   text          not null,
  customer_email  text          not null,
  customer_city   text          not null,
  customer_phone  text          not null,

  -- Repeating the product is what makes a price change half-land. The cell can
  -- also hold several products, and the category cell can hold several
  -- categories, which is the first-normal-form break this step is about.
  product_name    text          not null,
  category        text          not null,

  unit_price      numeric(10,2) not null,
  quantity        integer       not null check (quantity > 0),

  -- The spreadsheet's own arithmetic, kept as a stored column. It is a copy,
  -- and it is correct here because the price never changes underneath it.
  line_total      numeric(12,2) generated always as (quantity * unit_price) stored
);

comment on table staging.flat_sales is
  'A year of sales as the team exported it: one row per order line, with customer and product details repeated, and a few cells holding more than one value. Deliberately not normalized.';

comment on column staging.flat_sales.product_name is
  'One product, or several separated by commas. The 1NF break.';

-- 2026, January to December, 48 orders across 8 customers and 12 products.
-- Prices are in PKR. Written out row by row rather than generated, so a total
-- can be checked by hand against a query later.
insert into staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city, customer_phone,
   product_name, category, unit_price, quantity)
values
  -- January
  ('SO-1001', '2026-01-06', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Aurora Desk Lamp', 'Lighting', 4200.00, 6),
  ('SO-1001', '2026-01-06', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Linen Shade', 'Lighting', 1350.00, 6),
  ('SO-1002', '2026-01-09', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 20),
  ('SO-1002', '2026-01-09', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Gel Pen (12-pack)', 'Stationery', 480.00, 10),
  ('SO-1003', '2026-01-14', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Steel Shelving Unit', 'Furniture', 12500.00, 3),
  ('SO-1003', '2026-01-14', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Canvas Storage Bin', 'Storage', 950.00, 12),
  ('SO-1004', '2026-01-21', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 8),

  -- February
  ('SO-1005', '2026-02-03', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Cedar Task Chair', 'Furniture', 8900.00, 4),
  ('SO-1005', '2026-02-03', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Archive Box (10-pack)', 'Storage', 1600.00, 6),
  ('SO-1006', '2026-02-10', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Thermal Label Roll', 'Packaging', 750.00, 15),
  ('SO-1006', '2026-02-10', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 2),
  ('SO-1007', '2026-02-17', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Canvas Storage Bin', 'Storage', 950.00, 20),
  ('SO-1007', '2026-02-17', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 6),
  ('SO-1008', '2026-02-24', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 30),
  ('SO-1008', '2026-02-24', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Archive Box (10-pack)', 'Storage', 1600.00, 10),
  ('SO-1008', '2026-02-24', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Gel Pen (12-pack)', 'Stationery', 480.00, 12),

  -- March
  ('SO-1009', '2026-03-04', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 3),
  ('SO-1009', '2026-03-04', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 6),
  ('SO-1010', '2026-03-11', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Cedar Task Chair', 'Furniture', 8900.00, 2),
  ('SO-1010', '2026-03-11', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Steel Shelving Unit', 'Furniture', 12500.00, 1),
  ('SO-1010', '2026-03-11', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 8),
  ('SO-1011', '2026-03-18', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Aurora Desk Lamp', 'Lighting', 4200.00, 10),
  ('SO-1011', '2026-03-18', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Linen Shade', 'Lighting', 1350.00, 10),
  ('SO-1012', '2026-03-26', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Thermal Label Roll', 'Packaging', 750.00, 24),
  ('SO-1012', '2026-03-26', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Gel Pen (12-pack)', 'Stationery', 480.00, 6),

  -- April
  ('SO-1013', '2026-04-02', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 25),
  ('SO-1013', '2026-04-02', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Gel Pen (12-pack)', 'Stationery', 480.00, 15),
  ('SO-1014', '2026-04-08', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Archive Box (10-pack)', 'Storage', 1600.00, 12),
  ('SO-1014', '2026-04-08', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Canvas Storage Bin', 'Storage', 950.00, 10),
  ('SO-1015', '2026-04-15', 'Blue Nile Traders', 'sales@blueniletraders.pk', 'Islamabad', '+92-51-2876-2202', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 4),
  ('SO-1016', '2026-04-22', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 10),
  ('SO-1016', '2026-04-22', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Canvas Storage Bin', 'Storage', 950.00, 15),

  -- May
  ('SO-1017', '2026-05-05', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Steel Shelving Unit', 'Furniture', 12500.00, 4),
  ('SO-1018', '2026-05-12', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Aurora Desk Lamp', 'Lighting', 4200.00, 8),
  ('SO-1018', '2026-05-12', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Linen Shade', 'Lighting', 1350.00, 8),
  ('SO-1018', '2026-05-12', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Thermal Label Roll', 'Packaging', 750.00, 10),
  ('SO-1019', '2026-05-19', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 18),
  ('SO-1019', '2026-05-19', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Archive Box (10-pack)', 'Storage', 1600.00, 8),
  ('SO-1020', '2026-05-27', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 4),
  ('SO-1020', '2026-05-27', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 10),

  -- June
  ('SO-1021', '2026-06-03', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Cedar Task Chair', 'Furniture', 8900.00, 3),
  ('SO-1021', '2026-06-03', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 12),
  ('SO-1022', '2026-06-10', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Aurora Desk Lamp', 'Lighting', 4200.00, 5),
  ('SO-1022', '2026-06-10', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Linen Shade', 'Lighting', 1350.00, 5),
  ('SO-1022', '2026-06-10', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Gel Pen (12-pack)', 'Stationery', 480.00, 8),
  ('SO-1023', '2026-06-16', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Canvas Storage Bin', 'Storage', 950.00, 25),
  ('SO-1024', '2026-06-24', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Archive Box (10-pack)', 'Storage', 1600.00, 15),
  ('SO-1024', '2026-06-24', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Thermal Label Roll', 'Packaging', 750.00, 20),

  -- July
  ('SO-1025', '2026-07-01', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 22),
  ('SO-1025', '2026-07-01', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Gel Pen (12-pack)', 'Stationery', 480.00, 18),
  ('SO-1025', '2026-07-01', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Archive Box (10-pack)', 'Storage', 1600.00, 6),
  ('SO-1026', '2026-07-08', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Steel Shelving Unit', 'Furniture', 12500.00, 2),
  ('SO-1026', '2026-07-08', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Canvas Storage Bin', 'Storage', 950.00, 8),
  ('SO-1027', '2026-07-15', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 12),
  ('SO-1028', '2026-07-23', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Aurora Desk Lamp', 'Lighting', 4200.00, 7),
  ('SO-1028', '2026-07-23', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Karachi', '+92-21-3456-1101', 'Linen Shade', 'Lighting', 1350.00, 7),

  -- August
  ('SO-1029', '2026-08-04', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Cedar Task Chair', 'Furniture', 8900.00, 2),
  ('SO-1029', '2026-08-04', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 2),
  ('SO-1030', '2026-08-11', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 14),
  ('SO-1030', '2026-08-11', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Canvas Storage Bin', 'Storage', 950.00, 18),
  ('SO-1031', '2026-08-18', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Steel Shelving Unit', 'Furniture', 12500.00, 3),
  ('SO-1031', '2026-08-18', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Archive Box (10-pack)', 'Storage', 1600.00, 10),
  ('SO-1032', '2026-08-26', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 28),
  ('SO-1032', '2026-08-26', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Gel Pen (12-pack)', 'Stationery', 480.00, 10),

  -- September
  ('SO-1033', '2026-09-02', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Aurora Desk Lamp', 'Lighting', 4200.00, 12),
  ('SO-1033', '2026-09-02', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Linen Shade', 'Lighting', 1350.00, 12),
  ('SO-1033', '2026-09-02', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Thermal Label Roll', 'Packaging', 750.00, 18),
  ('SO-1034', '2026-09-09', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Archive Box (10-pack)', 'Storage', 1600.00, 9),
  ('SO-1034', '2026-09-09', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Canvas Storage Bin', 'Storage', 950.00, 6),
  ('SO-1035', '2026-09-16', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Cedar Task Chair', 'Furniture', 8900.00, 1),
  ('SO-1035', '2026-09-16', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 5),
  ('SO-1036', '2026-09-24', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 5),
  ('SO-1036', '2026-09-24', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 9),

  -- October
  ('SO-1037', '2026-10-01', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 16),
  ('SO-1037', '2026-10-01', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Gel Pen (12-pack)', 'Stationery', 480.00, 20),
  ('SO-1038', '2026-10-08', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Archive Box (10-pack)', 'Storage', 1600.00, 20),
  ('SO-1038', '2026-10-08', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Bamboo Drawer Organiser', 'Storage', 1100.00, 9),
  ('SO-1039', '2026-10-14', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Steel Shelving Unit', 'Furniture', 12500.00, 5),
  ('SO-1039', '2026-10-14', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Canvas Storage Bin', 'Storage', 950.00, 14),
  ('SO-1040', '2026-10-21', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Thermal Label Roll', 'Packaging', 750.00, 30),
  ('SO-1040', '2026-10-21', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 3),

  -- November
  ('SO-1041', '2026-11-03', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Aurora Desk Lamp, Linen Shade', 'Lighting, Home', 5550.00, 1),
  ('SO-1041', '2026-11-03', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Archive Box (10-pack)', 'Storage', 1600.00, 7),
  ('SO-1042', '2026-11-10', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Cedar Task Chair', 'Furniture', 8900.00, 3),
  ('SO-1042', '2026-11-10', 'Quetta Supply Co', 'hello@quettasupply.pk', 'Quetta', '+92-81-2826-6606', 'Steel Shelving Unit', 'Furniture', 12500.00, 1),
  ('SO-1043', '2026-11-17', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'Cedar Task Chair, Steel Shelving Unit', 'Furniture', 21400.00, 1),
  ('SO-1043', '2026-11-17', 'Metro Books & Co', 'orders@metrobooks.pk', 'Lahore', '+92-42-3576-4404', 'A5 Notebook (5-pack)', 'Stationery', 600.00, 12),
  ('SO-1044', '2026-11-25', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Kraft Mailing Box (25-pack)', 'Packaging', 2100.00, 15),
  ('SO-1044', '2026-11-25', 'Peshawar Traders', 'desk@peshawartraders.pk', 'Peshawar', '+92-91-5276-5505', 'Gel Pen (12-pack)', 'Stationery', 480.00, 9),

  -- December
  ('SO-1045', '2026-12-01', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Canvas Storage Bin, Bamboo Drawer Organiser', 'Storage', 2050.00, 1),
  ('SO-1045', '2026-12-01', 'Faisalabad Fabrics', 'orders@fsdfabrics.pk', 'Faisalabad', '+92-41-8726-8808', 'Canvas Storage Bin', 'Storage', 950.00, 10),
  ('SO-1046', '2026-12-03', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Aurora Desk Lamp', 'Lighting', 4650.00, 4),
  ('SO-1046', '2026-12-03', 'Karahi Hardware', 'info@karahihardware.pk', 'Multan', '+92-61-4556-3303', 'Linen Shade', 'Lighting', 1350.00, 4),
  ('SO-1047', '2026-12-05', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Thermal Label Roll, Gel Pen (12-pack)', 'Packaging, Stationery', 1230.00, 1),
  ('SO-1047', '2026-12-05', 'Rawalpindi Wholesale', 'buying@rwpwholesale.pk', 'Rawalpindi', '+92-51-5556-7707', 'Pallet Wrap (500 m)', 'Packaging', 3200.00, 2),
  ('SO-1048', '2026-12-05', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Aurora Desk Lamp', 'Lighting', 4650.00, 6),
  ('SO-1048', '2026-12-05', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Linen Shade', 'Lighting', 1350.00, 6),
  ('SO-1048', '2026-12-05', 'Sunrise Stationers', 'orders@sunrisestationers.pk', 'Lahore', '+92-21-3456-1101', 'Archive Box (10-pack)', 'Storage', 1600.00, 5);
