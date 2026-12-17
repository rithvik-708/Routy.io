# Running the Routy Cloud gateway

How to set up, deploy and operate the hosted, multi-tenant gateway (`ROUTY_MODE=cloud`) on Google Cloud Run with Supabase Postgres. To run Routy for yourself, see [INSTALL.md](INSTALL.md) instead: nothing here applies.

The dashboard is a separate service (`routy-dev`). The two share only the database and the contract in [CLOUD_CONTRACT.md](CLOUD_CONTRACT.md); section numbers like C4.1 refer to it.

Cloud Run facts were checked against Google's documentation on 2026-12-17; the pages are linked where they matter.

## 1. Set up Google Cloud (once)

```bash
export PROJECT_ID=<your project>  REGION=asia-south1
gcloud config set project "$PROJECT_ID"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com
gcloud artifacts repositories create routy --repository-format=docker --location="$REGION"
gcloud iam service-accounts create routy-gateway --display-name="Routy gateway"
```

## 2. Prepare the database (once)

1. In the Supabase SQL editor, as `postgres`, run the bootstrap in [C4.1](CLOUD_CONTRACT.md#c41-bootstrap-run-once-by-the-emperor-as-postgres-in-the-supabase-sql-editor-both-readmes-repeat-it), with two passwords from `openssl rand -hex 24`. Then remove every schema from **Project Settings → Data API → Exposed schemas**.
2. Run the dashboard's migrations. They create the `control` schema, and the gateway refuses to start without it.
3. Check the connection budget. Each gateway instance holds 7 connections (5 request, 1 analytics, 1 LISTEN), and old and new revisions overlap during a deploy:

   ```sql
   show max_connections;
   select count(*) from pg_stat_activity;   -- what Supabase itself already uses
   ```

   | Supabase plan | Gateway instances | Dashboard instances | Connections | During a deploy (2×) |
   |---|---|---|---|---|
   | Free | 2 | 1 | 19 | 38 |
   | Pro | 3 | 2 | 29 | 58 |

   At least the 2× figure **plus 20** must be free. If not, lower `MAX_INSTANCES` (or, on Pro, take the next compute size). Set the pooler's pool size to cover the total.

The gateway creates and migrates its own tables (schema `telemetry`) each time it starts.

## 3. Store the secrets (once)

| Secret Manager name | Variable | Value |
|---|---|---|
| `routy-gateway-database-url` | `DATABASE_URL` | The Supavisor **session mode** URL (port 5432) with user `routy_gateway.<project_ref>`, ending in `?sslmode=require` |
| `routy-internal-token` | `ROUTY_INTERNAL_TOKEN` | `openssl rand -hex 32`. The dashboard needs the same value |
| `routy-credentials-key-v1` | `ROUTY_CREDENTIALS_KEY_V1` | `openssl rand -base64 32`. The dashboard needs the same value |

Session mode matters: in transaction mode `LISTEN` delivers nothing, so revoked keys would keep working for up to 60 seconds.

```bash
# Reads the value from the terminal, so it never lands in the shell history. Repeat for each secret.
read -rs VALUE && printf %s "$VALUE" | gcloud secrets create routy-internal-token --data-file=- ; unset VALUE

# The gateway may read these secrets and nothing else.
for s in routy-gateway-database-url routy-internal-token routy-credentials-key-v1; do
  gcloud secrets add-iam-policy-binding "$s" --role=roles/secretmanager.secretAccessor \
    --member="serviceAccount:routy-gateway@${PROJECT_ID}.iam.gserviceaccount.com"
done
```

Keep a copy of `routy-credentials-key-v1` somewhere safe outside Google Cloud. Without it no customer's provider key can be decrypted, and every customer has to enter theirs again.

## 4. Deploy

```bash
PROJECT_ID=<your project> ROUTY_DASHBOARD_URL=https://<app domain> scripts/deploy-cloudrun.sh
```

It builds the image with Cloud Build, tags it with the git commit, and deploys `routy-gateway` with 1 to 2 instances. Set `MAX_INSTANCES=3` on Supabase Pro. The other options are listed at the top of the script.

Then check it:

```bash
URL=$(gcloud run services describe routy-gateway --region "$REGION" --format 'value(status.url)')
curl "$URL/health"                                                        # {"status":"ok"}
curl -H "Authorization: Bearer <ROUTY_INTERNAL_TOKEN>" "$URL/internal/v1/capabilities"
```

To try a version before customers get it, deploy with `NO_TRAFFIC=1`. Cloud Run gives it its own URL (tag `candidate`). Send it traffic when you are satisfied:

```bash
gcloud run services update-traffic routy-gateway --region "$REGION" --to-latest
```

### Do deploys cut long answers?

**No, in normal operation.** When traffic moves to a new revision, requests that are already running [continue to completion](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration) on the old one, up to the 3600-second request timeout the script sets (the Cloud Run maximum). No special deploy procedure is needed. Don't delete the old revision while it is still serving.

The exception is when Google has to stop an instance that is still busy, which its documentation calls exceptional. The instance then gets SIGTERM and is [killed 10 seconds later](https://docs.cloud.google.com/run/docs/container-contract). The gateway uses that time as follows:

| Time | What happens |
|---|---|
| 0 s | New requests are refused; usage counts are written |
| 0–6 s | Running requests may finish (`SHUTDOWN_DRAIN_MS=6000`) |
| 6 s | The rest end with a `server_shutting_down` error, which SDKs can retry |
| by 9.5 s | Telemetry is written and the process exits (`SHUTDOWN_TIMEOUT_MS=9500`) |

## 5. Custom domain

Cloud Run's own domain mapping is **not available in asia-south1**, and Google doesn't recommend it for production anywhere ([regions and status](https://docs.cloud.google.com/run/docs/mapping-custom-domains)). Use a global external Application Load Balancer:

```bash
gcloud services enable compute.googleapis.com
gcloud compute addresses create routy-api-ip --global
gcloud compute network-endpoint-groups create routy-gateway-neg --region="$REGION" \
  --network-endpoint-type=serverless --cloud-run-service=routy-gateway
gcloud compute backend-services create routy-gateway-backend --global --load-balancing-scheme=EXTERNAL_MANAGED
gcloud compute backend-services add-backend routy-gateway-backend --global \
  --network-endpoint-group=routy-gateway-neg --network-endpoint-group-region="$REGION"
gcloud compute url-maps create routy-api --default-service=routy-gateway-backend
gcloud compute ssl-certificates create routy-api-cert --global --domains=api.<domain>
gcloud compute target-https-proxies create routy-api-proxy --url-map=routy-api --ssl-certificates=routy-api-cert
gcloud compute forwarding-rules create routy-api-https --global --load-balancing-scheme=EXTERNAL_MANAGED \
  --address=routy-api-ip --target-https-proxy=routy-api-proxy --ports=443
gcloud compute addresses describe routy-api-ip --global --format='value(address)'
```

Point an `A` record for `api.<domain>` at that address. The certificate becomes active some time after DNS resolves. Then set the dashboard's `NEXT_PUBLIC_API_ORIGIN` to the new origin.

**Cost:** about **$18 a month** ($0.025 an hour for up to 5 forwarding rules) plus $0.008 per GiB in each direction, at the rates on the [pricing page](https://cloud.google.com/load-balancing/pricing). Data is billed by region; confirm the Mumbai rate there. Until the domain is bought, the `run.app` URL works and costs nothing extra.

After a streamed test request through the domain, check that answers longer than 30 seconds are not cut by a load balancer timeout.

## 6. Monitoring

**Uptime check.** It must cover the database too, and `/health` does: it answers 503 when `select 1` fails within 2 seconds, for example when Supabase has paused the project. In the console: **Monitoring → Uptime checks → Create**, HTTPS, host `api.<domain>` (or the `run.app` host), path `/health`, every 1 minute, with an alert to an email notification channel.

**Logs.** One JSON object per line in Cloud Logging, with `project_id`, `environment` and `key_id`. They never contain keys, prompts or answers. Worth an alert or a regular look:

| `msg` contains | Meaning | What to do |
|---|---|---|
| `LISTEN is not working` | Dashboard changes take up to 60 s to apply | Check that `DATABASE_URL` is the session-mode URL |
| `counts not written` | Usage is kept in memory and retried | Check the database; a restart now would lose the counts |
| `record dropped`, `telemetry rows dropped` | Requests succeeded but have no row | The database can't keep up |
| `credential can't be decrypted` | Wrong or missing `ROUTY_CREDENTIALS_KEY_V*` | See rotation below |
| `control.projects is empty or unreadable` | Retention refused to delete anything | A lost grant or policy on `control`: rerun the dashboard's migration 0000 policies |

**Metrics.** In the Cloud Run service's Metrics tab: 5xx rate, p95 latency (long streams count, so compare with the usual value), instance count against the maximum, and memory. In Supabase: connections and database size. Above 350 MB, move to Supabase Pro (C4.4).

## 7. Rollback

```bash
gcloud run revisions list --service routy-gateway --region "$REGION"
gcloud run services update-traffic routy-gateway --region "$REGION" --to-revisions <REVISION>=100
```

It takes effect at once, and running requests finish where they are. Migrations are not undone: they only add tables, columns and indexes, so the previous version keeps working. After a rollback new deploys get no traffic until you run `update-traffic --to-latest`.

To stop all routing without a rollback, set `ROUTY_PASSTHROUGH=1`. Every request then uses the model it names:

```bash
gcloud run services update routy-gateway --region "$REGION" --update-env-vars ROUTY_PASSTHROUGH=1
```

The deploy script sets the full list of variables, so the next deploy turns this off again.

## 8. Rotating secrets

**`ROUTY_INTERNAL_TOKEN`.** The gateway accepts one token at a time, so the dashboard shows "Usage data is temporarily unavailable" between the two deploys. Customers' requests are not affected.

1. `printf %s "$(openssl rand -hex 32)" | gcloud secrets versions add routy-internal-token --data-file=-`
2. Deploy the gateway, then the dashboard, right after each other.

**Provider-credential keys (`ROUTY_CREDENTIALS_KEY_V*`).** No interruption, if done in this order:

1. Create `routy-credentials-key-v2` (`openssl rand -base64 32`) and give the gateway's service account access to it, as in step 3.
2. Deploy the gateway with `CREDENTIAL_KEYS="1 2"`. It can now read both.
3. Give the dashboard the same V2 and set `ROUTY_CREDENTIALS_KEY_CURRENT=2`. New keys are encrypted with V2.
4. Run the dashboard's admin action "re-encrypt all credentials".
5. Check that this returns 0: `select count(*) from control.provider_credentials where key_version = 1 and status = 'active';`
6. Deploy the gateway with `CREDENTIAL_KEYS="2"`, remove V1 from the dashboard, and only then disable the V1 secret.

**Database password.** `alter role routy_gateway password '…'`, add a version to `routy-gateway-database-url`, and deploy. The gateway opens new connections all the time, and those fail until the deploy is done, so do it straight away (keys already cached keep working meanwhile).

## 9. What is deleted, and when

The gateway deletes telemetry itself, every 30 minutes ([`src/cloud/cloud-retention.ts`](../src/cloud/cloud-retention.ts)):

| Data | Kept |
|---|---|
| Requests, routing decisions, ended sessions | Free 7 days, Pro 90, Enterprise 365 |
| Daily totals, key usage, limit events | 400 days |
| Everything of a deleted project | Deleted within the hour |

A plan change counts at once: when an organisation drops from Pro to Free, its rows older than 7 days go in the next run.

## 10. Running it locally

See C16 for the full stack with the dashboard. For the gateway alone, with the bootstrap and the control schema in a local Postgres:

```bash
pnpm fake-upstream     # a free OpenAI-compatible provider on http://127.0.0.1:4010/v1
pnpm cloud:seed        # DATABASE_URL = a role that may write control; prints one key per environment
pnpm dev               # ROUTY_MODE=cloud and the variables in .env.example
ROUTY_KEY=rty_dev_… pnpm cloud:load   # optional: added latency, and 200 streams at once
```
