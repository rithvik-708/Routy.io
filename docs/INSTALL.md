# Installing Routy on a server

This guide installs Routy and its Postgres on one Linux VM with Docker Compose, for real traffic. It assumes you are comfortable with a shell and Docker. Plan about 30–45 minutes.

Self-hosting is a supported way to run Routy, alongside the hosted [Routy Cloud](../README.md#routy-cloud). Both are the same gateway; without `ROUTY_MODE` it runs self-hosted, and nothing in this guide depends on Routy Cloud.

For a laptop trial, [BETA_TESTING.md](BETA_TESTING.md) is shorter. To learn what Routy stores and sends, read [DATA_HANDLING.md](DATA_HANDLING.md) first.

## 1. What you need

| | |
|---|---|
| A Linux VM | 2 vCPU and 2 GB RAM is enough to start. Postgres and Routy run on the same machine. |
| Docker Engine with the Compose plugin | `docker compose version` should print v2.x |
| Provider keys | OpenAI, Anthropic, or any OpenAI-compatible API (DeepInfra, Together, vLLM, NVIDIA NIM, …) |
| A secret store | Your cloud's secret manager, Vault, or a password manager. Keys never go in git. |
| TLS in front, if clients are not on this VM | A reverse proxy such as Caddy or nginx, see step 7 |

## 2. Get the code

```bash
git clone https://github.com/rithvik-708/Routy.io.git routy && cd routy
git checkout main        # or a release tag
```

## 3. Create the secrets

Generate three random values and keep them in your secret store:

```bash
openssl rand -hex 32   # ROUTY_API_KEY: your applications send this one
openssl rand -hex 32   # ROUTY_ADMIN_API_KEY: analytics and routing explain only; never give it to an app
openssl rand -hex 24   # POSTGRES_PASSWORD: hex only, because it goes into a connection URL
```

Write `.env` from your secret store at deploy time, and keep it readable only by you:

```bash
cp .env.example .env && chmod 600 .env
```

Set at least these values:

```dotenv
NODE_ENV=production
ROUTY_API_KEY=<from your secret store>
ROUTY_ADMIN_API_KEY=<from your secret store, different from ROUTY_API_KEY>
POSTGRES_PASSWORD=<from your secret store>

# A safety net while you start: estimated spend per UTC day (list prices). Requests get a 429 with Retry-After once it is reached.
ROUTY_DAILY_SPEND_CAP_USD=50

# Telemetry rows (metadata only) older than this are deleted hourly. 0 = keep forever.
TELEMETRY_RETENTION_DAYS=30
```

`NODE_ENV=production` changes two things:

- Routy refuses to start without a separate `ROUTY_ADMIN_API_KEY`.
- It uses `config/routing.production.json`, where clients cannot override strategy, constraints, shadow mode, session affinity or fallback models. Only you decide those.

> Set `POSTGRES_PASSWORD` **before** the first `docker compose up`. Postgres reads it only when its volume is created. To change it later, see [Rotate the database password](#rotate-the-database-password).

## 4. Configure your providers and models

The shipped `config/models.json` lists NVIDIA NIM models. For your own providers, keep three small files outside the repository's `config/` folder, for example in `deploy/`.

**`deploy/providers.json`** lists your upstreams. A file holds the *names* of environment variables, never the keys themselves:

```json
{
  "providers": [
    { "id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY", "maxTokensField": "max_completion_tokens" },
    { "id": "anthropic", "kind": "anthropic", "baseUrl": "https://api.anthropic.com/v1", "apiKeyEnv": "ANTHROPIC_API_KEY" }
  ]
}
```

Put the keys themselves in `.env` (`OPENAI_API_KEY=…`, `ANTHROPIC_API_KEY=…`). A provider whose key is unset is skipped, and a warning is logged.

**`deploy/models.json`** lists the models Routy may use: the same format as `config/models.json`. Each model names its `providerId` and the upstream `providerModelId`. For prices, either point at the bundled price sheet with `"priceRef": "openai:gpt-4.1-mini"`, or set `pricing` inline. Without a price, costs are not estimated for that model, and the spend cap cannot count it.

**`deploy/routing.json`** starts as a copy of `config/routing.production.json`. Set `safeDefaultModel` to one of *your* model ids. It is the model `auto` uses when routing cannot decide, and the one passthrough mode uses (step 9).

Then mount the folder with a `docker-compose.override.yml` next to `docker-compose.yml`. Compose reads it automatically:

```yaml
services:
  routy:
    volumes:
      - ./deploy:/app/deploy:ro
    environment:
      PROVIDERS_CONFIG_PATH: /app/deploy/providers.json
      MODELS_CONFIG_PATH: /app/deploy/models.json
      ROUTING_CONFIG_PATH: /app/deploy/routing.json
```

The container runs as the `node` user, so the files must be world-readable: `chmod 644 deploy/*.json`.

## 5. Start

```bash
docker compose up -d --build --wait
```

The image builds, and Postgres starts. Migrations then run on every start; they are idempotent. `--wait` returns once both containers are healthy. Then check:

```bash
curl -s http://127.0.0.1:4000/health
curl -s http://127.0.0.1:4000/v1/models -H "Authorization: Bearer $ROUTY_API_KEY"
docker compose logs routy | grep -iE "skipped|warn|error"
```

`/v1/models` should list your models. A log line such as `provider skipped: its API key environment variable is not set` means a key is missing from `.env`.

Send one real request:

```bash
curl -s http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $ROUTY_API_KEY" -H "content-type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Say hello in one word."}]}'
```

The `x-routy-model` response header names the model that served it.

## 6. Point an application at Routy

Change only the base URL and the key, in the API the application already speaks:

| SDK | Base URL | Key |
|---|---|---|
| OpenAI (Chat Completions or Responses) | `https://<your host>/v1` | `ROUTY_API_KEY` |
| Anthropic (Messages) | `https://<your host>` | `ROUTY_API_KEY` |

Use `model: "auto"` to let Routy route. An explicit model id is served as is and is never rerouted. Move traffic over gradually: one service or a percentage first.

## 7. Network exposure

Compose publishes Routy on `127.0.0.1:4000` only. Postgres is not published at all. If your applications run elsewhere, put a TLS reverse proxy on this VM in front of `127.0.0.1:4000`, rather than publishing the port. With Caddy, for example:

```
routy.example.com {
  reverse_proxy 127.0.0.1:4000 {
    flush_interval -1    # stream responses as they arrive
  }
}
```

Allow only your applications' addresses to reach it (security group or firewall). The admin endpoints (`/v1/analytics/*`, `/v1/routing/explain`, `/v1/routing/quality`) need `ROUTY_ADMIN_API_KEY`. You can also block them at the proxy.

## 8. Operate

- **Logs:** `docker compose logs -f routy`. Prompts and completions are never logged unless `LOG_REQUEST_CONTENT` is on (debug only).
- **What Routy did:** `GET /v1/analytics/routing/summary` and `GET /v1/analytics/routing/models` with the admin key.
- **Spend cap:** when today's estimated spend reaches `ROUTY_DAILY_SPEND_CAP_USD`, requests get a `429` with `Retry-After` until the next UTC day. Raise the value in `.env`, then run `docker compose up -d` to apply it.
- **Backups:**

  ```bash
  docker compose exec -T postgres pg_dump -U routy routy | gzip > routy-$(date +%F).sql.gz
  ```

  Only metadata is in there (counts, timings, model names, routing reasons). There are no prompts or completions.

## 9. Roll back

You have two steps. Take the first, and the second if you need it.

1. **Passthrough (seconds, no app change).** Set `ROUTY_PASSTHROUGH=1` in `.env` and run `docker compose up -d`. Every request is then served by the model it names, with no routing, shadow, fallback or sessions. `auto` goes to `routing.safeDefaultModel`. Routing controls in requests are ignored, not rejected, so no client breaks.
2. **Remove Routy from the path.** Point each application's base URL back at its provider. Routy can then be stopped (`docker compose down`). The data volume stays until you run `docker compose down -v`.

To undo the first step, set `ROUTY_PASSTHROUGH=0` and run `docker compose up -d`.

## 10. Upgrade

```bash
docker compose exec -T postgres pg_dump -U routy routy | gzip > routy-before-upgrade.sql.gz
git pull && git checkout <new tag>
docker compose up -d --build --wait
```

Migrations run when the container starts. If the new version misbehaves, check out the previous tag and run `docker compose up -d --build`. The migrations so far only add tables, columns and indexes (and drop only indexes), so an older version runs on the newer schema. If a release note says otherwise, restore the dump taken above instead.

## Rotate secrets

### Rotate the database password

Postgres keeps the password it was created with, so change it inside the database first, then in `.env`:

```bash
NEW=$(openssl rand -hex 24)
docker compose exec -T postgres psql -U routy -d routy -c "ALTER USER routy WITH PASSWORD '$NEW';"
# store $NEW in your secret store, set POSTGRES_PASSWORD=$NEW in .env, then:
docker compose up -d --wait
```

Routy reconnects with the new value when it restarts. Requests in flight during the restart are drained for up to about 25 seconds.

### Rotate the Routy keys

1. Put the new `ROUTY_API_KEY` in `.env`.
2. Run `docker compose up -d`.
3. Update your applications.

Routy accepts one client key at a time, so plan a short window, or move apps over behind your proxy. Rotate `ROUTY_ADMIN_API_KEY` the same way.

### Rotate provider keys

Replace the value in `.env` and run `docker compose up -d`.

## Uninstall

```bash
docker compose down -v   # stops both containers and deletes the Postgres volume (all telemetry)
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| `ROUTY_ADMIN_API_KEY is required when NODE_ENV=production` | Set a separate admin key (step 3) |
| `password authentication failed for user "routy"` | `POSTGRES_PASSWORD` changed after the volume was created: see [Rotate the database password](#rotate-the-database-password) |
| `/v1/models` is empty | No provider key set, or `MODELS_CONFIG_PATH` names providers that are not configured: check the `provider skipped` log lines |
| `429` with `daily_spend_cap_reached` | The spend cap is reached: see step 8 |
| Streams arrive all at once through the proxy | Response buffering is on in the proxy: disable it (`flush_interval -1` in Caddy, `proxy_buffering off` in nginx) |
