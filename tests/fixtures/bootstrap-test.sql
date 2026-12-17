-- Contract C4.1 bootstrap for a plain-Postgres test database (gateway spec 2.2 #6).
-- Lines marked [test] adapt C4.1 to a test cluster; everything else is C4.1 verbatim.
-- Plain Postgres has no Supabase anon/authenticated roles: create them first (C4.1).
do $$ begin if not exists (select from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end $$;

-- passwords: generate with `openssl rand -hex 24`; store them only in Secret Manager.
-- [test] idempotent role creation with fixed, non-secret test passwords (roles are cluster-wide)
do $$ begin
  if not exists (select from pg_roles where rolname = 'routy_dashboard') then create role routy_dashboard login; end if;
  if not exists (select from pg_roles where rolname = 'routy_gateway') then create role routy_gateway login; end if;
end $$;
alter role routy_dashboard login password 'routy_dashboard_test';
alter role routy_gateway  login password 'routy_gateway_test';
-- Supabase's `postgres` is not a superuser: it must be a member of a role to create objects owned by it
-- or to set default privileges for it.
grant routy_dashboard, routy_gateway to current_user; -- [test] the test superuser, not Supabase's postgres
-- drizzle runs `create schema if not exists` for its migrations table, which needs CREATE on the database.
do $$ begin execute format('grant create on database %I to routy_dashboard, routy_gateway', current_database()); end $$; -- [test] the test database, not postgres

create schema control   authorization routy_dashboard;
create schema telemetry authorization routy_gateway;
create schema drizzle   authorization routy_gateway;   -- the gateway's drizzle migration table lives here

grant usage on schema control to routy_gateway;
alter default privileges for role routy_dashboard in schema control grant select on tables to routy_gateway;

revoke all on schema control, telemetry, drizzle from public;
revoke all on schema control, telemetry, drizzle from anon, authenticated;

alter role routy_gateway   set search_path = telemetry;
alter role routy_dashboard set search_path = control;
