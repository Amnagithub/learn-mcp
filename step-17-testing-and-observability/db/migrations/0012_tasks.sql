-- 0012_tasks.sql
--
-- Step 14 exposes each sales-report Workflow run as an MCP task. A task *is*
-- the run, so this table only gains what the task face needs to read: the last
-- year of a range, the size counted before a multi-year report runs (it is the
-- number in the confirmation form), and two more outcomes ('awaiting_scope'
-- while the person decides, 'cancelled' when they decline, cancel, or are
-- removed while it waits).
--
-- The row shape stays backwards compatible: a step 13 row has through_year and
-- scope_orders as null, which mean "one year" and "not counted".

alter table public.sales_reports
  add column if not exists through_year integer,
  add column if not exists scope_orders integer;

-- The original check only allowed the step 13 statuses, so replace it.
alter table public.sales_reports
  drop constraint if exists sales_reports_status_check;

alter table public.sales_reports
  add constraint sales_reports_status_check
  check (status in (
    'queued', 'reading', 'awaiting_scope', 'awaiting_approval', 'approved',
    'published', 'refused', 'expired', 'cancelled', 'failed'
  ));

-- A range must be a real year too, and never earlier than its first year.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'sales_reports_through_year_check'
       and conrelid = 'public.sales_reports'::regclass
  ) then
    alter table public.sales_reports
      add constraint sales_reports_through_year_check
      check (through_year is null or through_year between 2000 and 2100),
      add constraint sales_reports_year_order_check
      check (through_year is null or through_year >= year);
  end if;
end
$$;

-- No new grant is needed: the columns belong to a table that already grants
-- select, insert and update to app_connector, and row-level security is
-- enforced on the table, so it covers the new columns too.
