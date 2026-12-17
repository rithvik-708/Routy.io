# Routy Cloud shared contract (routy-cloud-contract v1.0)

> The only interface between this gateway and the Routy Cloud dashboard (rithvik-708/routy-dev). Copied verbatim from rithvik-708/Routy.io#163 (plan prices are deliberately not in C8). Change it only through C18: propose the change in `docs/CLOUD_CONTRACT_CHANGES.md` and stop the work that depends on it.

## C1. System map

```
                    ┌────────────────────────────── Supabase (ap-south-1, Mumbai) ─────────────────────────────┐
                    │  Postgres                                                         Supabase Auth          │
                    │   schema control   (owner: routy_dashboard; gateway: SELECT only)  (dashboard only)      │
                    │   schema telemetry (owner: routy_gateway; dashboard: no access)                          │
                    │   schema drizzle   (owner: routy_gateway; gateway migration bookkeeping)                 │
                    └────────▲──────────────────────────▲───────────────────────────────▲──────────────────────┘
                             │ read control             │ read/write control             │ sessions
                             │ read/write telemetry     │ NOTIFY routy_control           │
                             │ LISTEN routy_control     │                                │
 customer app ──/v1/*──► ┌───┴───────────────┐  /internal/v1/*  ┌────────┴────────────────────────┴───┐ ◄── browser (CTO)
 (OpenAI / Anthropic SDK │  GATEWAY           │ ◄─────────────── │  DASHBOARD (Next.js)                 │ ◄── routy-cli (/api/cli/*)
  with rty_ key)         │  repo: Routy.io    │  Bearer          │  repo: routy-dev (landing + dash)    │ ◄── Razorpay webhooks
                         │  Cloud Run:        │  ROUTY_INTERNAL_ │  Cloud Run: routy-web                │
                         │  routy-gateway     │  TOKEN           │  origin: APP_ORIGIN                  │
                         │  origin: API_ORIGIN│                  │  also serves /agent-setup.md, legal  │
                         └───┬───────────────┘                   └──────────────────────────────────────┘
                             │ customer's own provider keys (decrypted in memory only)
                             ▼
                OpenAI · Anthropic · Google · Groq · DeepInfra · Together · OpenRouter · NVIDIA NIM · custom
```

| Component | Repo | Built by | Runs as |
|---|---|---|---|
| Gateway | `rithvik-708/Routy.io` (existing) | gateway session | Cloud Run service `routy-gateway`, asia-south1 |
| Landing page + dashboard + control-plane API + CLI API + webhooks + public pages | `rithvik-708/routy-dev` (existing landing repo, made a monorepo) | dashboard session | Cloud Run service `routy-web`, asia-south1 |
| CLI (`routy-cli` on npm, binary `routy`) | `routy-dev/packages/cli` | dashboard session | customer machines |
| Postgres + Auth | Supabase project `routy-prod`, ap-south-1 | Emperor (manual setup) | managed |

## C2. Ownership rules (hard rules, both sides)

1. **Only the dashboard writes the `control` schema.** It owns the DDL (its migration `0000` is section C4.2 verbatim). The gateway only SELECTs from it.
2. **Only the gateway reads or writes the `telemetry` schema.** The dashboard has no grant on it and never queries it.
3. **The dashboard gets telemetry only through `/internal/v1/*`** (section C12).
4. **The gateway never calls the dashboard.** It learns about changes from `control` tables plus `NOTIFY` (section C13).
5. Key formats, hashing, encryption, plan rules and model resolution are implemented on both sides exactly as written here, and both sides test against the vectors in C5 and C6.
6. No prompt, completion, tool output or provider key in plaintext is ever written to any table, log or error message by either side.

## C3. Names

| Name | Value |
|---|---|
| `API_ORIGIN` | the gateway's public origin, e.g. `https://api.<domain>` (until the domain is bought: the Cloud Run URL). Never hard-coded; from env. |
| `APP_ORIGIN` | the public origin of the site that serves both the landing page (`/`) and the dashboard, e.g. `https://<domain>`. From env. |
| Environments | `production`, `staging`, `development`. Short forms (used in key prefixes and nowhere else): `prod`, `stg`, `dev`. |
| Day | a **UTC** calendar day. Resets at 00:00 UTC = **05:30 IST**. The dashboard displays times in Asia/Kolkata. |
| Money | stored and exchanged in **USD** (numbers, list prices). The dashboard converts to INR for display with `ROUTY_USD_INR`. |
| Plans | `free`, `pro`, `enterprise` |
| Modes | `shadow`, `auto`, `passthrough` (environment setting) |

## C4. Database

### C4.1 Bootstrap (run once by the Emperor as `postgres` in the Supabase SQL editor; both READMEs repeat it)

```sql
-- passwords: generate with `openssl rand -hex 24`; store them only in Secret Manager.
create role routy_dashboard login password '<DASHBOARD_DB_PASSWORD>';
create role routy_gateway  login password '<GATEWAY_DB_PASSWORD>';
-- Supabase's `postgres` is not a superuser: it must be a member of a role to create objects owned by it
-- or to set default privileges for it.
grant routy_dashboard, routy_gateway to postgres;
-- drizzle runs `create schema if not exists` for its migrations table, which needs CREATE on the database.
grant create on database postgres to routy_dashboard, routy_gateway;

create schema control   authorization routy_dashboard;
create schema telemetry authorization routy_gateway;
create schema drizzle   authorization routy_gateway;   -- the gateway's drizzle migration table lives here

grant usage on schema control to routy_gateway;
alter default privileges for role routy_dashboard in schema control grant select on tables to routy_gateway;

revoke all on schema control, telemetry, drizzle from public;
revoke all on schema control, telemetry, drizzle from anon, authenticated;

alter role routy_gateway   set search_path = telemetry;
alter role routy_dashboard set search_path = control;
```
Plain Postgres (CI, tests) has no `anon`/`authenticated` roles: test bootstraps first run `do $$ begin if not exists (select from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end $$;`.

Then in Supabase → Project Settings → Data API: **remove every schema from "Exposed schemas"** (we never use the Data API; the dashboard talks to Postgres server-side only). Auth stays on.

Connection strings: both services use the **Supavisor session-mode** URL (IPv4, port 5432 on the pooler host), each with its own role. On Supavisor the user name is `<role>.<project_ref>` (e.g. `routy_gateway.abcdefghijkl`). Both services check at startup with `show search_path` and `show statement_timeout` that their settings took effect through the pooler, and fail with a clear message if not (fallback: `alter role … set statement_timeout = …`).
Connection budget: each gateway instance uses 5 request pool + 1 analytics pool + 1 LISTEN = 7; each dashboard instance 3; migrations 2. On **Supabase Free** (C4.4) the caps are gateway ≤ 2 instances, dashboard ≤ 1: 14 + 3 + 2 = 19, and **2× = ~38** while a deploy overlaps old and new revisions. On **Pro** they rise to gateway ≤ 3, dashboard ≤ 2: 21 + 6 + 2 = 29, **2× = ~58**. Check the compute tier's `max_connections` (`show max_connections`) and Supabase's own reserved connections; if fewer than the 2× figure plus 20 are free, lower the instance caps (or, on Pro, move to the next compute size). Set the pooler's pool size to cover the total.

### C4.2 `control` schema DDL (dashboard migration 0000, verbatim; gateway copies it to `tests/fixtures/control-schema.sql`)

```sql
-- routy-cloud-contract v1.0: control schema
create table control.users (
  id          uuid primary key,                 -- = auth.users.id
  email       text not null unique,
  name        text,
  created_at  timestamptz not null default now(),
  last_login_at timestamptz
);

create table control.orgs (
  id                  uuid primary key default gen_random_uuid(),
  name                text not null check (char_length(name) between 1 and 80),
  plan                text not null default 'free' check (plan in ('free','pro','enterprise')), -- PAID state; set only by billing webhooks or admin
  trial_ends_at       timestamptz,                -- set to created_at + 14 days at signup
  plan_grace_until    timestamptz,                -- pro features continue until this time (halted payment grace, or paid-until after cancel)
  is_founding         boolean not null default false,
  founding_lapsed_at  timestamptz,                -- set when a founding org cancels or its grace expires; next subscription is list price
  created_at          timestamptz not null default now()
);

create table control.org_members (
  org_id      uuid not null references control.orgs(id) on delete cascade,
  user_id     uuid not null references control.users(id) on delete cascade,
  role        text not null check (role in ('owner','admin','member')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);

create table control.projects (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references control.orgs(id) on delete cascade,
  name                text not null check (char_length(name) between 1 and 60),
  slug                text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  daily_request_limit integer check (daily_request_limit is null or daily_request_limit > 0), -- null = plan default (C8)
  deleted_at          timestamptz,
  created_at          timestamptz not null default now()
);
create unique index projects_org_slug_uq on control.projects (org_id, slug) where deleted_at is null;

create table control.environments (
  id                  uuid primary key default gen_random_uuid(),
  project_id          uuid not null references control.projects(id) on delete cascade,
  name                text not null check (name in ('production','staging','development')),
  mode                text not null default 'shadow' check (mode in ('shadow','auto','passthrough')),
  strategy            text not null default 'balanced' check (strategy in ('balanced','cheapest','quality_first')),
  daily_spend_cap_usd numeric(12,2) check (daily_spend_cap_usd is null or daily_spend_cap_usd > 0),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (project_id, name)
);

create table control.provider_credentials (
  id               uuid primary key,              -- generated by the dashboard BEFORE encrypting (it is in the AAD, C6)
  project_id       uuid not null references control.projects(id) on delete cascade,
  environment_id   uuid references control.environments(id) on delete cascade, -- null = all environments of the project
  provider         text not null check (provider in ('openai','anthropic','google','groq','deepinfra','together','openrouter','nvidia-nim','custom')),
  slug             text not null check (slug ~ '^[a-z0-9][a-z0-9-]{1,29}$'), -- = provider for presets; user-chosen for custom
  base_url         text,                          -- required for custom (https only), null for presets
  max_tokens_field text check (max_tokens_field in ('max_tokens','max_completion_tokens')), -- custom only; null = preset default
  ciphertext       bytea not null,
  iv               bytea not null check (octet_length(iv) = 12),
  auth_tag         bytea not null check (octet_length(auth_tag) = 16),
  key_version      smallint not null check (key_version > 0),
  last4            text not null check (char_length(last4) = 4),
  status           text not null default 'active' check (status in ('active','disabled')),
  last_verified_at timestamptz,
  created_by       uuid references control.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check ((provider = 'custom') = (base_url is not null)),
  check (provider = 'custom' or slug = provider)
);
create unique index provider_credentials_scope_uq on control.provider_credentials
  (project_id, slug, coalesce(environment_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where status = 'active';

create table control.api_keys (
  id             uuid primary key default gen_random_uuid(),
  project_id     uuid not null references control.projects(id) on delete cascade,
  environment_id uuid not null references control.environments(id) on delete cascade,
  name           text not null check (char_length(name) between 1 and 60),
  display_prefix text not null,                  -- e.g. 'rty_dev_Ab3x' (C5)
  key_hash       text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  created_by     uuid references control.users(id) on delete set null,
  created_via    text not null check (created_via in ('dashboard','cli')),
  created_at     timestamptz not null default now(),
  revoked_at     timestamptz
);
create index api_keys_project_idx on control.api_keys (project_id) where revoked_at is null;

create table control.cli_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references control.users(id) on delete cascade,
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  client_name  text not null,                    -- e.g. hostname, max 60 chars
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  expires_at   timestamptz not null,             -- created_at + 90 days
  revoked_at   timestamptz
);

create table control.device_codes (
  device_code_hash text primary key check (device_code_hash ~ '^[0-9a-f]{64}$'),
  user_code        text not null unique check (user_code ~ '^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$'),
  client_name      text not null,
  status           text not null default 'pending' check (status in ('pending','approved','denied','consumed')),
  user_id          uuid references control.users(id) on delete cascade,
  last_polled_at   timestamptz,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,         -- created_at + 10 minutes
  approved_at      timestamptz
);

create table control.invite_codes (
  code         text primary key check (code ~ '^[A-Z0-9]{10}$'),
  kind         text not null default 'founding' check (kind in ('founding')),
  note         text,                              -- e.g. which startup it was made for
  created_by   uuid references control.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  used_by_org  uuid unique references control.orgs(id) on delete set null,
  used_at      timestamptz
);

create table control.billing_subscriptions (
  org_id                   uuid primary key references control.orgs(id) on delete cascade,
  razorpay_subscription_id text not null unique,
  razorpay_plan_id         text not null,
  variant                  text not null check (variant in ('list','founding')),
  status                   text not null check (status in ('created','authenticated','active','pending','halted','cancelled','completed','expired')),
  current_start            timestamptz,
  current_end              timestamptz,
  cancel_at_cycle_end      boolean not null default false,
  short_url                text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create table control.billing_events (
  event_id     text primary key,                  -- x-razorpay-event-id
  event_type   text not null,
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  error        text
);

create table control.notification_dismissals (
  user_id      uuid not null references control.users(id) on delete cascade,
  project_id   uuid not null references control.projects(id) on delete cascade,
  kind         text not null check (kind in ('limit_warning','limit_exceeded','limit_blocked')),
  day          date not null,
  dismissed_at timestamptz not null default now(),
  primary key (user_id, project_id, kind, day)
);

create table control.audit_log (
  id          bigserial primary key,
  org_id      uuid references control.orgs(id) on delete set null,
  user_id     uuid references control.users(id) on delete set null,
  actor       text not null check (actor in ('user','cli','admin','billing','system')),
  action      text not null,                     -- e.g. 'api_key.created', 'environment.mode_changed'
  target_type text,
  target_id   text,
  details     jsonb not null default '{}'::jsonb, -- never secrets
  created_at  timestamptz not null default now()
);
create index audit_log_org_idx on control.audit_log (org_id, created_at desc);

-- Effective plan: the ONE definition of "is this org Pro right now". Both sides use this view.
create view control.org_effective_plan as
select o.id as org_id,
       case
         when o.plan in ('pro','enterprise')               then o.plan
         when o.plan_grace_until is not null and o.plan_grace_until > now() then 'pro'
         when o.trial_ends_at   is not null and o.trial_ends_at   > now() then 'pro'
         else 'free'
       end as effective_plan
from control.orgs o;

-- Row level security: on for every control table. No policy for anon/authenticated (deny).
-- The dashboard role owns the tables (owners bypass RLS). The gateway gets SELECT on exactly five tables.
alter table control.users                   enable row level security;
alter table control.orgs                    enable row level security;
alter table control.org_members             enable row level security;
alter table control.projects                enable row level security;
alter table control.environments            enable row level security;
alter table control.provider_credentials    enable row level security;
alter table control.api_keys                enable row level security;
alter table control.cli_tokens              enable row level security;
alter table control.device_codes            enable row level security;
alter table control.invite_codes            enable row level security;
alter table control.billing_subscriptions   enable row level security;
alter table control.billing_events          enable row level security;
alter table control.notification_dismissals enable row level security;
alter table control.audit_log               enable row level security;

create policy gateway_read on control.orgs                 for select to routy_gateway using (true);
create policy gateway_read on control.projects             for select to routy_gateway using (true);
create policy gateway_read on control.environments         for select to routy_gateway using (true);
create policy gateway_read on control.provider_credentials for select to routy_gateway using (true);
create policy gateway_read on control.api_keys             for select to routy_gateway using (true);
```
The dashboard's drizzle config must use `migrationsSchema: "control"`, `migrationsTable: "__control_migrations"` so it never touches the gateway's `drizzle.__drizzle_migrations`.

### C4.3 The gateway's key lookup (the exact query; the gateway may add columns, never change the joins or filters)

```sql
select k.id            as key_id,
       k.project_id,
       k.environment_id,
       e.name          as environment,
       e.mode,
       e.strategy,
       e.daily_spend_cap_usd,
       e.updated_at    as environment_updated_at,
       p.org_id,
       p.slug          as project_slug,
       p.daily_request_limit,
       ep.effective_plan
from control.api_keys k
join control.environments e      on e.id = k.environment_id
join control.projects p          on p.id = k.project_id
join control.org_effective_plan ep on ep.org_id = p.org_id
where k.key_hash = $1
  and k.revoked_at is null
  and p.deleted_at is null;
```
Credentials for a request: `select * from control.provider_credentials where project_id = $1 and status = 'active' and (environment_id is null or environment_id = $2)`. When two rows share a slug, the environment-specific one wins.

### C4.4 Supabase plan stage (Free first, Pro from the first paying customer)

- **Start on Supabase Free** (one project `routy-prod`, ap-south-1). Development uses Supabase local (C16), so the free plan's limit of 2 active projects is never a problem.
- **What Free means for us:** shared Nano compute, 500 MB database, 5 GB egress a month, **no backups**, and a project that pauses after 7 days without activity. The always-on gateway (min 1 instance, LISTEN connection) keeps it active; if it ever pauses, every customer request fails, and the gateway's uptime check (A, `docs/CLOUD.md`) is the alarm.
- **Move to Pro** (in place: same project, same connection strings, no code change, no redeploy except raising `MAX_INSTANCES`) on the **first** of: the first Razorpay payment; database size above 350 MB; any pause; egress above 4 GB in a month; a customer needing more than the Free-stage instance caps (C4.1).
- **No code may depend on a Pro-only feature**: no point-in-time recovery, read replicas, IPv4 add-on (both services use the Supavisor pooler, which is IPv4 on every plan), custom auth domain, log drains or branching.
- **Instance caps** come from the deploy scripts' `MAX_INSTANCES` (C4.1): Free gateway 2, dashboard 1; Pro gateway 3, dashboard 2.
- **Backups on Free:** the dashboard owns a nightly `pg_dump` of the `control` schema (accounts, projects, keys as hashes, provider keys as ciphertext, billing) to a private GCS bucket, 14 days kept (B, deploy section). The dump never holds a plaintext secret, and no `ROUTY_CREDENTIALS_KEY_V*` is ever stored in that bucket. `telemetry` is not backed up on Free: losing it loses history, not access.
- **Size watch:** the dashboard's `/admin` shows the database size against 500 MB, amber at 350 MB, and the last backup's age (B, 2.5.11). On Free the gateway keeps C14 retention as is; Free-plan orgs' 7-day retention keeps telemetry small, and the first Pro customer (90 days) is the upgrade trigger anyway.
- **Auth email on Free:** Supabase's built-in email sender only delivers to the Supabase project's own team members and is heavily rate-limited, so magic-link sign-in for customers needs custom SMTP (Resend) set up in Supabase Auth first (allowed on Free). Until the domain and Resend exist, customers sign in with Google or GitHub; the login page keeps the magic-link option but the Emperor turns it on only after SMTP works. (Check the current limits in Supabase's Auth SMTP docs when setting up.)

## C5. Keys and tokens

| Thing | Format | Stored as | Shown |
|---|---|---|---|
| Routy API key | `rty_{prod\|stg\|dev}_` + 32 chars of `[0-9A-Za-z]` (`prod` keys are 41 chars, `stg` and `dev` keys 40). Regex: `^rty_(prod\|stg\|dev)_[0-9A-Za-z]{32}$` | `key_hash` = lowercase hex SHA-256 of the UTF-8 key | once, at creation |
| `display_prefix` | everything up to and including the second `_`, plus the first 4 secret chars, e.g. `rty_dev_Ab3x` | plaintext | always, as `rty_dev_Ab3x••••` |
| CLI token | `rty_cli_` + 40 chars of `[0-9A-Za-z]` | `token_hash` = SHA-256 hex | only to the CLI |
| Device code | 40 chars of `[0-9A-Za-z]` | SHA-256 hex | only to the CLI |
| User code | `XXXX-XXXX` from `BCDFGHJKLMNPQRSTVWXZ` | plaintext | to the user |
| Invite code | 10 chars of `[A-Z0-9]` | plaintext | admin + invitee |

Random chars: `crypto.randomBytes` with rejection sampling (discard bytes ≥ 248 for base62, so every char is uniform). Never `Math.random`.

The key's environment short form must equal the environment of its `environment_id` row. The gateway rejects a key whose prefix doesn't match its row (treat as invalid, log an error).

**Test vectors** (both sides have unit tests with these exact values):
- key `rty_dev_Ab3xQ9mZ7kLp2RtV8nWc4YhJ6sDf1GuE` (40 chars, matches the regex) → SHA-256 `c6a643c2bd3b2c3b2c4d7edac6e6fa932fbce766504c8f468492ea34b237b4a9`, display_prefix `rty_dev_Ab3x`
- CLI token `rty_cli_Zx8Kq2Lm5Nv7Bc1Df4Gh6Jk9Pr3St0WyAeIoUuEa` (48 chars) → SHA-256 `3075fe1c771a8de9c10e7d0fbff9cc5f34245e8d4c0eb7750d3e0a9f3bd51551`

## C6. Provider credential encryption

- Algorithm **AES-256-GCM**. Master keys come from env `ROUTY_CREDENTIALS_KEY_V1`, `ROUTY_CREDENTIALS_KEY_V2`, … each the **base64 of exactly 32 random bytes** (`openssl rand -base64 32`). The dashboard encrypts with version `ROUTY_CREDENTIALS_KEY_CURRENT` (an integer). The gateway loads every `ROUTY_CREDENTIALS_KEY_V*` it is given and decrypts with the row's `key_version`.
- IV: 12 random bytes per encryption (a new IV every time a key is saved or replaced).
- AAD: the UTF-8 string `routy:provider_credential:v1:{credential_id}:{project_id}` (lowercase uuids). This binds a ciphertext to its row: copying it to another project fails to decrypt.
- Plaintext: the provider key as the user gave it, with surrounding whitespace trimmed.
- Stored: `ciphertext` (no tag), `iv` (12 bytes), `auth_tag` (16 bytes), `key_version`, `last4` (last 4 chars of the plaintext).
- Decryption failure in the gateway → that credential is unusable: requests needing it get `provider_credential_unreadable` (C11.5), and the gateway logs an error with the credential id only.
- Rotation (procedure, not code in v1): add `ROUTY_CREDENTIALS_KEY_V2` to both services, set `CURRENT=2` on the dashboard; the dashboard's admin action "re-encrypt all credentials" rewrites rows under v2; remove V1 later.

**Test vector:** master key (base64) `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=` (bytes 0x00…0x1f), IV hex `a0a1a2a3a4a5a6a7a8a9aaab`, credential id `11111111-2222-4333-8444-555555555555`, project id `66666666-7777-4888-9999-aaaaaaaaaaaa`, plaintext `sk-test-routy-vector-0001` → ciphertext hex `9573515920b87692100af2a77e57b6bb13d83662bf87725cad`, auth tag hex `5c41244d68e1eb55d0319ed1b1ca3b78`. (Checked with Node `crypto` and Python `cryptography`.)

## C7. Provider presets

| `provider` / slug | Upstream kind | Base URL | Max-tokens field | Verify call (dashboard, on save) |
|---|---|---|---|---|
| `openai` | openai-compatible | `https://api.openai.com/v1` | `max_completion_tokens` | `GET {base}/models`, `Authorization: Bearer` |
| `anthropic` | anthropic (native) | `https://api.anthropic.com/v1` | (native `max_tokens`) | `GET {base}/models`, `x-api-key`, `anthropic-version: 2023-06-01` |
| `google` | openai-compatible | `https://generativelanguage.googleapis.com/v1beta/openai` | `max_tokens` | `GET {base}/models`, Bearer |
| `groq` | openai-compatible | `https://api.groq.com/openai/v1` | `max_tokens` | `GET {base}/models`, Bearer |
| `deepinfra` | openai-compatible | `https://api.deepinfra.com/v1/openai` | `max_tokens` | `GET {base}/models`, Bearer |
| `together` | openai-compatible | `https://api.together.xyz/v1` | `max_tokens` | `GET {base}/models`, Bearer |
| `openrouter` | openai-compatible | `https://openrouter.ai/api/v1` | `max_tokens` | OpenRouter's key-info endpoint (`GET {base}/key`; its `/models` is public, so it proves nothing) |
| `nvidia-nim` | NVIDIA NIM adapter (existing) | `https://integrate.api.nvidia.com/v1` | `max_tokens` | none: its model list may be public, so a key can't be checked this way; save as "Not verified" |
| `custom` (slug chosen by user) | openai-compatible | user-given | from the row (default `max_tokens`) | `GET {base}/models`, Bearer |

Before shipping, each side re-checks these URLs against the providers' current docs; a correction is a contract change (C18). A verify call only counts if the endpoint **requires** the key: if a provider's list endpoint turns out to answer without a valid key, mark that preset "Not verified" instead. Verify calls never follow redirects (`redirect: "manual"`; any 3xx = failure).

**Custom base URL rules (both sides enforce; SSRF guard):** `https:` only (any port); no userinfo; the hostname must resolve only to public unicast addresses (reject loopback, RFC 1918, link-local incl. `169.254.169.254`, CGNAT `100.64.0.0/10`, ULA `fc00::/7`, `::1`, unspecified, multicast). **Both sides** enforce it at connect time with a pinned DNS lookup (a custom `lookup`/`connect` hook that resolves, checks every address, and connects only to a checked address), never by resolving first and then calling `fetch` with the name. Redirects are never followed (`redirect: "manual"`; a 3xx from an upstream is an error). `ROUTY_ALLOW_PRIVATE_UPSTREAMS=true` disables the address check **and allows `http:`** (local development and tests only; refuse to start with it when `NODE_ENV=production`).

## C8. Plans and limits

| | Free | Pro | Enterprise |
|---|---|---|---|
| Projects (non-deleted, enforced by the dashboard) | 1 | 3 | unlimited |
| Environments per project | 3 | 3 | 3 |
| Daily request limit per project (default when `projects.daily_request_limit` is null) | 5,000 | none | none |
| Hard block at | 10 × limit = 50,000/day | 10 × limit, only if the admin set one | same as Pro |
| Modes allowed | `shadow`, `passthrough` (an environment set to `auto` behaves as `shadow`) | all | all |
| Model `"auto"` | rejected: `plan_feature_unavailable` | allowed | allowed |
| Telemetry history (per-request rows) | 7 days | 90 days | 365 days |
| Trial | every new org: 14 days of Pro from creation (`trial_ends_at`) | | |

`effective_plan` always comes from `control.org_effective_plan`. A project's effective daily limit = `projects.daily_request_limit` if not null, else the plan default above (null = no limit).

When an org drops to Free, the dashboard does **not** change `environments.mode`; the gateway treats `auto` as `shadow` while Free, so routing comes back by itself when they pay. Extra projects beyond the plan keep working at the gateway (never break a customer's app); the dashboard only blocks creating new ones.

## C9. Modes (per environment)

| Mode | Explicit model (e.g. `gpt-4o`) | Model `"auto"` / `"routy/auto"` | Telemetry |
|---|---|---|---|
| `shadow` (default) | served exactly as named; the routing engine computes what it would have picked and records it (shadow sample rate 1.0) | Pro: routed. Free: 403 `plan_feature_unavailable` | full |
| `auto` (Pro only; needs gateway capability `auto`) | **routed**: the engine may serve a cheaper model when its quality guard allows; falls back to the named model on failure | routed | full |
| `passthrough` | served exactly as named; no routing, no shadow, no sessions | 400 `routing_disabled` | full (requests, tokens, cost, latency), no decisions |

The global kill switch `ROUTY_PASSTHROUGH=1` (existing) overrides every environment to `passthrough`.

## C10. Daily usage and the limit

- Counted: every **authenticated** request to `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/messages`, whatever the outcome (including errors and blocked requests). Not counted: `/v1/models`, `/v1/messages/count_tokens`, `/health`.
- Counter scope: per project per UTC day (sum of its environments). Let `n` = this request's number today (1-based) and `L` = the effective limit.

| State | Condition | What the gateway does |
|---|---|---|
| `ok` | `L` is null or `n ≤ 0.8·L` | normal |
| `warning` | `0.8·L < n ≤ L` | normal |
| `exceeded` | `L < n ≤ 10·L` | **forwards the request** in passthrough (named model, no routing or shadow; `"auto"`: Free → 403 per C8; Pro/Enterprise, which only have a limit if the admin set one → routed as usual), writes **no per-request row and no routing decision**, still adds the request's tokens and cost to the daily aggregates, and the spend cap still applies |
| `blocked` | `n > 10·L` | 429 `plan_limit_exceeded` (C11.5), no upstream call. Checked **right after authentication**, before model resolution and plan checks |

- The first time a project enters `warning`, `exceeded` or `blocked` on a day, the gateway records the time (C12 `usage.warning_at` / `exceeded_at` / `blocked_at`).
- Accuracy: counters are shared through Postgres every ≤ 5 s, so with several instances a project may go up to a few seconds of traffic past a threshold. Fine; documented.
- Every inference response in cloud mode carries `x-routy-limit: ok|warning|exceeded|blocked` (`blocked` only on the 429) and `x-routy-analysed: true|false`.
- Order of checks for an inference request: authenticate → limit state (`blocked` → 429) → model resolution (C11.6) and plan/mode checks (403/400) → spend cap → upstream.

## C11. Customer-facing API (gateway)

### C11.1 Base URLs and auth
- OpenAI SDKs: `OPENAI_BASE_URL={API_ORIGIN}/v1`, `OPENAI_API_KEY={rty key}`.
- Anthropic SDKs: `ANTHROPIC_BASE_URL={API_ORIGIN}` (**no `/v1`**: the SDK adds `/v1/messages`), `ANTHROPIC_API_KEY={rty key}`.
- The key is read from `Authorization: Bearer …`, else `x-api-key: …` (existing behaviour). A string that doesn't match the C5 regex is rejected without a database lookup.

### C11.2 Endpoints in cloud mode
`POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/messages`, `POST /v1/messages/count_tokens`, `GET /v1/models` (only models usable by this key's project and environment, plus `auto` when Pro), `GET /health` (no auth; returns only `{"status":"ok"}`, or 503 when `select 1` on the database fails within 2 s, so a paused or down Supabase project trips the uptime check: C4.4).
**Proxied, not analysed:** any other `/v1/*` path (embeddings, moderations, audio, images, files, uploads, batches, fine-tuning, `/v1/messages/batches`, …) is forwarded unchanged (method, query, headers except auth, raw streamed body, raw response) to the scope's `openai` credential, or to its `anthropic` credential when the request carries an `anthropic-version` header. No credential of that kind → 400 `provider_not_configured`. These requests are not counted toward the daily limit, write no per-request row, and only add to a `proxied_requests` daily counter. This exists because setting `OPENAI_BASE_URL` moves **every** OpenAI SDK call of the app to Routy; an app that also uses embeddings must keep working.

**Return 404 in cloud mode** (they are global, not per tenant): `/health/providers`, `/v1/analytics/*`, `/v1/routing/explain`, `/v1/routing/session/explain`, `/v1/routing/sessions/:id`, `/v1/routing/strategies`, `/v1/routing/models`, `/v1/routing/quality`.

### C11.3 Request headers the gateway reads (new)
- `x-routy-tag`: optional, 1–64 chars of `[A-Za-z0-9._:-]`, stored per request, used for "spend by feature". Invalid → ignored (not an error) and a warning log.
- Existing session headers keep working (`X-Routy-Session-ID`, OpenCode headers), namespaced per environment by the gateway.

### C11.4 Response headers
Existing: `x-request-id` (**in cloud mode always generated by the gateway; a client-sent `X-Request-Id` is ignored**, so one tenant can never collide with another's ids), `x-routy-model`, `x-routy-provider`, `x-routy-routing-mode`, `x-routy-decision-id`, `x-routy-session-id`, `x-routy-session-action`. New in cloud mode: `x-routy-environment` (`production|staging|development`), `x-routy-limit`, `x-routy-analysed`.

### C11.5 Errors (new codes; body in the existing OpenAI or Anthropic error shape for the endpoint called; `{APP}` = `APP_ORIGIN`, `{slug}` = project slug)

Error `type` per code (OpenAI-shape `error.type`; on `/v1/messages` the Anthropic-shape `error.type` uses the existing mapping in `src/api/serializers/anthropic-errors.ts`): `invalid_api_key` → `authentication_error`; `service_unavailable` → `service_unavailable_error`; `plan_feature_unavailable` → `permission_error`; `routing_disabled`, `provider_not_configured`, `model_not_found` → `invalid_request_error`; `plan_limit_exceeded`, `daily_spend_cap_reached` → `rate_limit_error`; `provider_authentication_failed`, `provider_credential_unreadable` → `upstream_error`.

| HTTP | `code` | When | `message` (exact; placeholders filled) |
|---|---|---|---|
| 401 | `invalid_api_key` | missing, malformed, unknown, revoked, or project deleted | `Invalid Routy API key. Create one at {APP}/projects` |
| 503 | `service_unavailable` | key not in cache and the database is unreachable | `Routy can't verify keys right now; retry shortly.` (+ `Retry-After: 5`) |
| 403 | `plan_feature_unavailable` | `"auto"` on Free | `Model "auto" needs Routy Pro. Name a model, or upgrade at {APP}/billing` |
| 400 | `routing_disabled` | `"auto"` in a passthrough environment | `Routing is off in this environment (passthrough). Name a model, or change the mode at {APP}/p/{slug}/routing` |
| 400 | `provider_not_configured` | model resolves to a provider the project has no active key for | `This project has no {Provider} key. Add one at {APP}/p/{slug}/providers` |
| 400 | `model_not_found` | resolution fails (C11.6) | `Routy can't tell which provider serves "{model}". Use "<provider>/{model}" (for example "deepinfra/{model}"), or add the provider at {APP}/p/{slug}/providers` |
| 429 | `plan_limit_exceeded` | state `blocked` | `This project sent {n} requests today, 10× its daily limit of {L}. Requests resume at 00:00 UTC (05:30 IST). Upgrade at {APP}/billing` (+ `Retry-After` seconds to 00:00 UTC) |
| 429 | `daily_spend_cap_reached` (existing code) | environment's daily spend cap reached | `This environment reached its daily spend cap of ${cap} set in Routy. Raise it at {APP}/p/{slug}/routing, or wait until 00:00 UTC` (+ `Retry-After`) |
| 502 | `provider_authentication_failed` (existing code; new message in cloud mode) | upstream returned 401/403 for the saved key | `{Provider} rejected the key saved in Routy (ending {last4}). Update it at {APP}/p/{slug}/providers` |
| 502 | `provider_credential_unreadable` | decryption failed | `Routy couldn't read the saved {Provider} key. Re-add it at {APP}/p/{slug}/providers` |

`{Provider}` display names: OpenAI, Anthropic, Google, Groq, DeepInfra, Together, OpenRouter, NVIDIA NIM, and the slug for custom.

### C11.6 Model resolution (in this order; the first rule that matches decides)
Let `m` be the request's `model` and "credential for X" mean an active credential with slug X in scope for the key's environment (environment-specific beats project-wide).
1. `m` ∈ {`auto`, `routy/auto`} → routing request (C8/C9 decide).
2. `m` matches `^([a-z0-9-]+)/(.+)$` and a credential with slug = group 1 exists → that credential; upstream model = group 2.
3. `m` equals a catalogue id or alias (case-sensitive) → that entry's provider. Credential for it exists → use it; else `provider_not_configured`.
4. `m` matches a prefix rule → provider; credential exists → forward `m` unchanged (priced if the price sheet knows `m`, else `unpriced`); else `provider_not_configured`. Prefix rules: `^(gpt-|o[0-9]|chatgpt-|text-embedding-|omni-)` → `openai`; `^claude-` → `anthropic`; `^(gemini-|gemma-)` → `google`.
5. The scope has exactly one active credential → forward `m` unchanged to it (unpriced unless known).
6. Otherwise → `model_not_found`.
A request is never rejected because a model is "not in Routy's list" when the provider would accept it.

## C12. Internal API (gateway serves, dashboard calls)

- Base: `{GATEWAY_INTERNAL_URL}/internal/v1` (the gateway's own URL; can be the same as `API_ORIGIN`). Registered **only** when `ROUTY_MODE=cloud`.
- Auth: `Authorization: Bearer {ROUTY_INTERNAL_TOKEN}` (≥ 32 chars, compared in constant time). Anything else → 401 `{"error":{"code":"unauthorized","message":"…"}}`.
- The gateway trusts the dashboard: it does **not** check users. The dashboard must check the signed-in user may see `projectId` before every call.
- JSON, `snake_case`, times ISO-8601 UTC with `Z`, money USD numbers (up to 6 decimals), ids lowercase uuids. Errors: `{"error":{"code":"…","message":"…"}}` with 400 (bad params), 404 (unknown route), 500.
- A project id that has no telemetry yet is not an error: zeros and empty lists.
- Timeouts: the dashboard uses a 10 s timeout and shows "Usage data is temporarily unavailable" on failure; never blocks a page on it.

**1. `GET /internal/v1/capabilities`**
```json
{ "contract_version": "1.0", "gateway_version": "0.2.0",
  "modes": ["shadow", "passthrough"],
  "providers": ["openai","anthropic","google","groq","deepinfra","together","openrouter","nvidia-nim","custom"],
  "features": { "tags": true, "quality_checks": false } }
```
`modes` contains `"auto"` only once routing of explicit models (gateway milestone GW-9) ships. The dashboard enables the "Routing" option only when it is present, and, if `contract_version`'s major differs from its own, shows every usage widget as unavailable plus an admin-only error banner.

**2. `GET /internal/v1/catalogue`**
```json
{ "models": [ { "id": "gpt-4o-mini", "aliases": [], "provider": "openai", "display_name": "GPT-4o mini",
  "input_usd_per_mtok": 0.15, "output_usd_per_mtok": 0.6, "cached_input_usd_per_mtok": 0.075, "cache_write_usd_per_mtok": null,
  "price_verified_at": "2026-12-16", "capabilities": { "streaming": true, "tools": true, "json": true, "vision": true },
  "routable": true } ] }
```

**3. `GET /internal/v1/projects/{project_id}/usage?day=YYYY-MM-DD`** (default: today UTC)
```json
{ "project_id": "…", "day": "2026-12-27", "limit": 5000,
  "requests": 5321, "analysed_requests": 5000, "unanalysed_requests": 321, "blocked_requests": 0,
  "cost_usd": 3.412, "input_tokens": 1830000, "output_tokens": 240000,
  "state": "exceeded",
  "warning_at": "2026-12-27T06:10:44Z", "exceeded_at": "2026-12-27T09:02:13Z", "blocked_at": null,
  "resets_at": "2026-12-28T00:00:00Z",
  "by_environment": [ { "environment_id": "…", "environment": "production", "requests": 5300, "unanalysed_requests": 321, "cost_usd": 3.40 } ] }
```
`limit` is null for no limit (then `state` is always `ok`). `requests = analysed + unanalysed + blocked`. Days with no traffic return zeros and `state: "ok"`.

**4. `GET /internal/v1/projects/{project_id}/overview?window=24h|7d|30d&environment_id={uuid}`** (`environment_id` optional = all)
```json
{ "window": { "from": "…Z", "to": "…Z", "bucket": "hour" },
  "totals": { "requests": 0, "errors": 0, "input_tokens": 0, "output_tokens": 0, "cached_input_tokens": 0,
              "cost_usd": 0, "unpriced_requests": 0, "p50_latency_ms": null, "p95_latency_ms": null },
  "series": [ { "t": "…Z", "requests": 0, "errors": 0, "cost_usd": 0 } ],
  "by_model": [ { "model": "gpt-4o", "provider": "openai", "requests": 0, "input_tokens": 0, "output_tokens": 0,
                  "cached_input_tokens": 0, "cost_usd": 0, "priced": true, "p50_latency_ms": null, "error_rate": 0 } ],
  "by_tag": [ { "tag": "support-bot", "requests": 0, "cost_usd": 0 } ],
  "shadow": { "decisions": 0, "would_switch": 0, "estimated_saving_usd": 0, "estimated_saving_pct": 0, "basis": "estimate",
              "top_moves": [ { "from": "gpt-4o", "to": "gpt-4o-mini", "requests": 0, "estimated_saving_usd": 0 } ] },
  "routing": { "routed_requests": 0, "served_other_model": 0, "fallbacks": 0, "saving_usd": 0, "basis": "measured" },
  "unanalysed_requests": 0, "unanalysed_cost_usd": 0, "proxied_requests": 0 }
```
Semantics: `totals`, `series`, `by_model`, `by_tag`, `shadow` and `routing` count **analysed requests only** (they come from per-request rows). `unanalysed_requests`, `unanalysed_cost_usd` and `proxied_requests` come from the daily aggregates for every UTC day that overlaps the window (so for `24h` they may include up to a day more; the dashboard labels them "today and yesterday" in that case). Ratios (`estimated_saving_pct`, `error_rate`) are fractions 0–1. `by_model.model` is the **served** model. `p50/p95` are null when there are no requests. `bucket` = `hour` for 24h, `day` for 7d/30d; `series` has every bucket (zeros included), oldest first. `by_tag` lists tags by cost, highest first, and ends with one row `"tag": null` holding the untagged traffic. `shadow` counts only analysed requests in `shadow` environments; `estimated_saving_usd` = sum of negative shadow cost deltas (sign flipped) over decisions where the engine would switch; `basis` is always `"estimate"` here. `routing.saving_usd` = requested-model cost minus served-model cost for routed requests, from measured tokens.

**5. `GET /internal/v1/projects/{project_id}/requests?limit=50&cursor=…&environment_id=…&model=…&status=success|error&tag=…`** (`limit` 1–200; newest first)
```json
{ "items": [ { "request_id": "…", "created_at": "…Z", "environment_id": "…", "environment": "production", "api_key_id": "…",
    "requested_model": "gpt-4o", "served_model": "gpt-4o", "provider": "openai", "mode": "shadow",
    "status": "success", "http_status": 200, "error_code": null, "streaming": true, "api_format": "chat_completions",
    "input_tokens": 0, "output_tokens": 0, "cached_input_tokens": 0, "cost_usd": 0.0012, "priced": true,
    "latency_ms": 0, "ttft_ms": 0, "tag": null,
    "shadow_model": "gpt-4o-mini", "shadow_saving_usd": 0.0009 } ],
  "next_cursor": null }
```
`mode` ∈ `fixed|shadow|routed|passthrough`, mapped from telemetry: no routing decision row → `passthrough`; decision `fixed` → `fixed`; `shadow` → `shadow`; `intelligent` or route mode → `routed`. `api_format` ∈ `chat_completions|responses|messages`. **Nullable:** `served_model`, `provider`, `error_code`, every token field, `cost_usd` (null = unpriced, with `priced: false`), `ttft_ms`, `tag`, `shadow_model`, `shadow_saving_usd`. `cursor` is opaque (the gateway encodes `created_at,id`). Only analysed requests appear.

**6. `GET /internal/v1/projects/{project_id}/keys-usage`**
```json
{ "keys": [ { "key_id": "…", "last_used_at": "…Z", "requests_today": 120 } ] }
```
Keys never used are absent.

**7. `DELETE /internal/v1/projects/{project_id}/data`** → `202 {"accepted": true}`. Deletes every telemetry row, session, counter and event for the project (async, done within 1 hour). The dashboard calls it when a project is deleted; the gateway's hourly retention job also purges projects whose `deleted_at` is set (C14), so a failed call is not fatal.

**8. `GET /internal/v1/admin/usage?day=YYYY-MM-DD`**
```json
{ "day": "2026-12-27", "projects": [ { "project_id": "…", "requests": 0, "unanalysed_requests": 0, "blocked_requests": 0, "cost_usd": 0, "state": "ok" } ] }
```
Top 200 by requests.

## C13. Change notifications and caches

- After **every committed change** to `api_keys`, `environments`, `provider_credentials`, `projects`, or an org's plan fields (`plan`, `trial_ends_at`, `plan_grace_until`), the dashboard runs, **in the same transaction**: `select pg_notify('routy_control', $1)` with a JSON payload (≤ 1,000 bytes):
```json
{ "v": 1, "type": "api_key_revoked", "org_id": "…", "project_id": "…", "key_hash": "…" }
```
  `type` ∈ `api_key_created`, `api_key_revoked` (includes `key_hash`), `environment_updated`, `credential_changed`, `project_updated`, `project_deleted`, `plan_changed` (org-wide; `project_id` omitted).
- The gateway keeps one dedicated connection that `LISTEN routy_control`. On a message: drop **every auth-cache entry whose project_id matches** (whose org_id matches, for `plan_changed`), plus the `key_hash` entry if given, plus that scope's config, credential and provider caches. (Mode, strategy, spend cap, limit and plan are held in auth-cache entries, so they must go too.) Unknown `type` or bad JSON: drop the whole cache and log a warning. On reconnect after a lost connection: drop the whole cache.
- Cache TTLs in the gateway, as a backstop if a notification is lost: positive key lookup 60 s, negative (unknown hash) 10 s, project config and credentials 30 s.
- So: a revoked key stops working within ~1 s normally and **at most 60 s** in the worst case. The dashboard says "Revoked keys stop working within a minute."

## C14. Retention and deletion

- The gateway deletes per-request telemetry (`inference_requests`, `routing_decisions`, `quality_checks`, ended `routing_sessions`) older than the project's plan retention (C8: 7 / 90 / 365 days), hourly. Daily aggregates (`usage` counters, limit events) are kept 400 days.
- Projects with `deleted_at` set: all telemetry, sessions, counters and events are deleted within 1 hour (also triggered by C12 #7).
- The dashboard, on project deletion: sets `deleted_at`, sets `revoked_at` on all its keys, sets its credentials to `disabled`, notifies `project_deleted`, calls C12 #7. Credentials' ciphertext is overwritten with zero bytes 30 days later by the dashboard's daily job, then rows deleted.

## C15. Environment variables

| Variable | Gateway | Dashboard | Notes |
|---|---|---|---|
| `ROUTY_MODE` | `cloud` | — | `selfhosted` (default) keeps today's behaviour |
| `DATABASE_URL` | role `routy_gateway` | role `routy_dashboard` | Supavisor session mode |
| `DATABASE_SCHEMA` | `telemetry` | — | gateway sets `search_path` per connection |
| `ROUTY_INTERNAL_TOKEN` | required | required | same value; `openssl rand -hex 32` |
| `ROUTY_CREDENTIALS_KEY_V1` (…`_Vn`) | required | required | same values on both |
| `ROUTY_CREDENTIALS_KEY_CURRENT` | — | required | integer |
| `ROUTY_DASHBOARD_URL` | required | — | = `APP_ORIGIN`, used in error messages |
| `ROUTY_GATEWAY_INTERNAL_URL` | — | required | where the dashboard calls `/internal/v1` |
| `NEXT_PUBLIC_API_ORIGIN` | — | required | = `API_ORIGIN`, shown in snippets |
| `NEXT_PUBLIC_APP_ORIGIN` | — | required | = `APP_ORIGIN` |
| `ROUTY_ALLOW_PRIVATE_UPSTREAMS` | dev/test only | dev/test only | C7 |
| `ROUTY_USD_INR` | — | required | e.g. `88.0`; display only |

Each repo lists its other variables in its own spec. Secrets live in Google Secret Manager in production and in a git-ignored `.env` locally.

## C16. Local integration setup (same on both machines)

- **Supabase local stack** from the dashboard repo (`supabase start`): Postgres on `127.0.0.1:54322`, Auth on `54321`, Mailpit (magic-link emails) on `54324`. Run C4.1 against it with `psql`, then the dashboard migrations.
- Both services set `ROUTY_ALLOW_PRIVATE_UPSTREAMS=true` locally (the dashboard to verify, the gateway to call the fake upstream).
- Gateway on `http://127.0.0.1:4000` with `ROUTY_MODE=cloud`, `DATABASE_URL=postgresql://routy_gateway:<pw>@127.0.0.1:54322/postgres`, `DATABASE_SCHEMA=telemetry`, `ROUTY_ALLOW_PRIVATE_UPSTREAMS=true`.
- Dashboard on `http://127.0.0.1:3000` with `ROUTY_GATEWAY_INTERNAL_URL=http://127.0.0.1:4000`, `NEXT_PUBLIC_API_ORIGIN=http://127.0.0.1:4000`.
- Fake upstream for tests without spending money: the gateway repo ships `scripts/fake-upstream.ts` (OpenAI-compatible `/v1/models` and `/v1/chat/completions`, streaming and non-streaming, deterministic usage numbers) on `http://127.0.0.1:4010/v1`. In the dashboard, add a `custom` provider with slug `fake` and that base URL.
- Before the other side is ready: the dashboard uses its mock gateway (`apps/mock-gateway`, serving C12 from fixtures); the gateway uses its seed script (`pnpm cloud:seed`, writing control rows directly with the C5/C6 algorithms).

## C17. Joint acceptance test (run after both sides pass their own tests; both must pass it before launch)

1. Fresh local stack (C16). Sign up in the dashboard with a magic link from Mailpit. An org with a 14-day trial is created.
2. Onboarding: create project "demo" (3 environments appear), add custom provider `fake` → verified ✓.
3. Create a development key in the dashboard. Its row has `display_prefix` `rty_dev_…` and the SHA-256 of the shown key.
4. `curl {API}/v1/chat/completions -H "Authorization: Bearer <key>" -H "content-type: application/json" -H "x-routy-tag: smoke" -d '{"model":"fake/any-model","messages":[{"role":"user","content":"hi"}]}'` → 200, headers `x-routy-environment: development`, `x-routy-limit: ok`, `x-routy-analysed: true`.
5. Within 10 s the onboarding page shows "First request received", and Overview shows 1 request, tag `smoke`.
6. Python OpenAI SDK with only `OPENAI_BASE_URL` and `OPENAI_API_KEY` set (no code change) gets a streamed answer.
7. Create a second development key for "demo" (key B). Revoke the first key in the dashboard → the step-4 curl with it returns 401 within 2 s; key B still works.
8. While the trial is still on, create a second project "limits" (Pro allows 3), add the `fake` provider and a development key. Then in the admin page set the org's trial end to a past date and the "limits" project's daily limit to 3. With the "limits" key: requests 1–2 → `x-routy-limit: ok`, 3 → `warning`, 4–30 → 200 with `x-routy-analysed: false`, 31 → 429 `plan_limit_exceeded` with `x-routy-limit: blocked`. The dashboard shows the warning notification, then the "limit reached" toast, modal and banner within 30 s; the modal doesn't come back after dismissal that day.
9. With key B of "demo" (not over any limit), `"model":"auto"` → 403 `plan_feature_unavailable` (the org is Free now).
10. In a sample Python repo that has `OPENAI_API_KEY=sk-placeholder` in `.env`, run the locally built CLI (`node packages/cli/dist/index.js init --app-url http://127.0.0.1:3000 --project demo --env development --yes`): it prints a code, you approve it in the browser, it sees the project already has a provider (`fake`) and uploads nothing, creates a key, rewrites `.env` (old line kept as a comment, `OPENAI_BASE_URL` + `OPENAI_API_KEY` added), and `… test --model fake/any-model` prints `x-routy-model` and `x-routy-environment: development`.
11. Delete the project "demo" → key B returns 401 within 2 s; within 1 hour the gateway holds no rows for it.
12. An OpenAI SDK `client.embeddings.create(...)` call with the same two env vars is proxied (needs an `openai` credential; skip with only `fake`, check it returns 400 `provider_not_configured`).
13. `grep` the gateway and dashboard logs and `pg_dump` of both schemas: no `rty_` key, no provider key, no message text.

## C18. Changing this contract

The contract version is in C12 #1 (`contract_version`). A change that the other side must act on bumps the minor version (1.0 → 1.1); a breaking change bumps the major. Process: the session that needs the change writes it in `docs/CLOUD_CONTRACT_CHANGES.md` (what, why, exact new text) and stops work that depends on it; the Emperor applies it to both specs and both repos' `docs/CLOUD_CONTRACT.md` the same day.
