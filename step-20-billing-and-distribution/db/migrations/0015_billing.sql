-- 0015_billing.sql
--
-- Plans, Checkout sessions and the webhook ledger.
--
-- Three tables, and one rule that runs through all of them: the company is the
-- first column, and row-level security checks it against
-- `app.tenant_id`, exactly as the business tables do (0006). A company reads
-- its own plan and its own Checkout sessions and nothing else.
--
-- The one narrow exception is how a Stripe webhook finds the company at all.
-- The webhook has no signed-in user, so there is no tenant to set. Instead of
-- letting the handler read across companies, each table gets a second policy
-- that reveals a row only when the caller already knows the unguessable Stripe
-- identifier: a Checkout session id (`cs_...`) or a subscription id (`sub_...`).
-- The lookup returns one `org_id`; after that the handler sets the tenant with
-- the step 6 helper and every read and write runs under the normal policy.
--
-- `company_plans` holds the source of truth for what a company has paid for.
-- Stripe is the payment system, not the plan store: the webhook copies what
-- Stripe says into this row, once per event.
--
-- `billing_events` makes the webhook idempotent. Stripe retries, and a retry
-- must not extend a trial twice. The event id is the primary key, so the second
-- copy finds the row and does nothing. `event_created` comes from Stripe's own
-- `created` field, which is how a late event is recognised and ignored rather
-- than allowed to undo a newer change.

create table if not exists public.company_plans (
  org_id text primary key,
  plan text not null default 'free'
    check (plan in ('free', 'pro', 'team')),
  status text not null default 'active'
    check (status in ('active', 'past_due', 'canceled')),
  stripe_customer_id text,
  stripe_subscription_id text,
  current_period_end timestamptz,
  -- The `created` of the newest Stripe event applied to this row. An event with
  -- an older timestamp is ignored, so a retried or delayed webhook cannot undo
  -- a newer change.
  last_event_created bigint not null default 0,
  changed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists company_plans_subscription
  on public.company_plans (stripe_subscription_id);

create table if not exists public.billing_checkout_sessions (
  org_id text not null,
  session_id text not null,
  plan text not null check (plan in ('pro', 'team')),
  created_by text not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  primary key (org_id, session_id)
);

-- A session id belongs to one company. The unique index is what makes the
-- narrow lookup return a single row rather than the first of several.
create unique index if not exists billing_checkout_sessions_session
  on public.billing_checkout_sessions (session_id);

create table if not exists public.billing_events (
  event_id text primary key,
  org_id text not null,
  type text not null,
  event_created bigint not null,
  applied_at timestamptz not null default now()
);

create index if not exists billing_events_recent
  on public.billing_events (org_id, applied_at desc);

-- The plan row of every company that already exists. A company with no row is
-- treated as free by the code; this makes that visible in the database too.
insert into public.company_plans (org_id)
select org_id from public.tenants
on conflict (org_id) do nothing;

alter table public.company_plans           enable row level security;
alter table public.billing_checkout_sessions enable row level security;
alter table public.billing_events          enable row level security;

alter table public.company_plans           force row level security;
alter table public.billing_checkout_sessions force row level security;
alter table public.billing_events          force row level security;

drop policy if exists tenant_isolation on public.company_plans;
create policy tenant_isolation on public.company_plans
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- The webhook's subscription lookup: one row, when the caller already knows the
-- subscription id Stripe sent.
drop policy if exists billing_subscription_probe on public.company_plans;
create policy billing_subscription_probe on public.company_plans
  for select
  using (stripe_subscription_id = current_setting('app.billing_subscription_id', true));

drop policy if exists tenant_isolation on public.billing_checkout_sessions;
create policy tenant_isolation on public.billing_checkout_sessions
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists billing_session_probe on public.billing_checkout_sessions;
create policy billing_session_probe on public.billing_checkout_sessions
  for select
  using (session_id = current_setting('app.billing_session_id', true));

drop policy if exists tenant_isolation on public.billing_events;
create policy tenant_isolation on public.billing_events
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

grant select, insert, update on public.company_plans to app_connector;
grant select, insert, update on public.billing_checkout_sessions to app_connector;
grant select, insert on public.billing_events to app_connector;

-- The event ledger is append-only. A repeated event is ignored by reading it,
-- never by deleting it, so an audit of what Stripe sent survives.
revoke update, delete, truncate on public.billing_events from app_connector;

do $$
begin
  if not exists (
    select 1 from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname = 'company_plans'
       and c.relrowsecurity
       and c.relforcerowsecurity
  ) then
    raise exception 'row-level security is not forced on: company_plans';
  end if;

  if not exists (
    select 1 from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname = 'billing_checkout_sessions'
       and c.relrowsecurity
       and c.relforcerowsecurity
  ) then
    raise exception 'row-level security is not forced on: billing_checkout_sessions';
  end if;

  if not exists (
    select 1 from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname = 'billing_events'
       and c.relrowsecurity
       and c.relforcerowsecurity
  ) then
    raise exception 'row-level security is not forced on: billing_events';
  end if;
end
$$;
