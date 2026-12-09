# Beta testing Routy

Thanks for trying Routy. This page covers everything you need: what Routy is, what to install, a 5-minute setup, what to test, what to expect, and how to send feedback.

## What you are testing

Routy is a gateway that sits between a coding agent ([OpenCode](https://opencode.ai)) and LLM providers. When the agent asks for model `routy/auto`, Routy picks a model for each request. It also tracks the agent's **session**, so one task stays on one model unless there is a recorded reason to switch: repeated failures, slow turns, or a clear quality advantage.

The question we want answered: **on your real coding work, does `routy/auto` get tasks done as well as a single model you'd pick yourself, without getting in your way?**

This is an early beta. Routing has not yet been shown to beat the best single model on our own benchmarks. Real-world sessions are exactly what we're missing, and a "no, it was worse" report is as useful to us as a "yes".

## What you need

| Requirement | Notes |
|---|---|
| Docker | [Docker Desktop](https://www.docker.com/products/docker-desktop/) on macOS and Windows, or Docker Engine with the Compose plugin on Linux. Routy and its database run in containers, so you don't need Node.js or PostgreSQL. |
| An NVIDIA NIM API key | Free at [build.nvidia.com](https://build.nvidia.com). This is your own key: you use your own free-tier quota. |
| OpenCode | Tested with v2.2.6. Newer 2.x versions should work. |
| A real project | Any repository you work on, with a task you'd normally hand to an agent |
| Time | About 5 minutes of setup (plus a one-time image build of a minute or two), then a 30–60 minute coding session |

Works on macOS, Linux and Windows. Prefer not to use Docker? See [Setup without Docker](#setup-without-docker).

### Privacy: read this first

- Everything runs **on your machine**. Routy listens on `127.0.0.1` only.
- Routy **never stores prompts, completions or tool output**. It stores counts, timings, model names, task phase and routing reasons in your local Postgres.
- Your code and prompts **are sent to NVIDIA's hosted API** (the NIM models), as they would be with any hosted model. Don't use a repository you aren't allowed to send to a third-party model provider.
- Nothing is sent to the Routy team unless you choose to paste it in your feedback.

## Setup

### 1. Get Routy

```bash
git clone https://github.com/rithvik-708/Routy.io.git routy
cd routy
```

### 2. Configure

Copy the example settings:

```bash
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env
```

Generate a gateway key (any terminal; it uses Docker, so nothing else needs installing):

```bash
docker run --rm node:24-alpine node -e "console.log('routy-' + require('crypto').randomBytes(24).toString('hex'))"
```

Open `.env` and set these two lines:

```env
ROUTY_API_KEY=<the key you just generated>
NVIDIA_NIM_API_KEY=nvapi-...
```

`ROUTY_API_KEY` is **your own** key. It's a password between OpenCode and the Routy running on your machine, and it never leaves your machine. Nobody gives it to you, and you never need to send it to anyone, including us.

Leave everything else as it is. The database settings in `.env` are for running without Docker; the Docker setup uses its own bundled database and ignores them.

### 3. Start Routy

```bash
docker compose up -d
```

The first run builds the Routy image, which takes a minute or two. This starts Routy and a PostgreSQL database, creates the tables, and restarts both if they stop. Routy listens on `127.0.0.1:4000`, which is reachable from your machine only.

### 4. Check it works

```bash
curl http://127.0.0.1:4000/health       # Windows PowerShell: curl.exe http://127.0.0.1:4000/health
```

Expect `"status":"ok"`, `"telemetry":{"sink":"postgres","healthy":true}` and `"models":{"servable":4}`. If `servable` is 0, your NIM key is missing. To see what Routy is doing at any point: `docker compose logs -f routy`.

### 5. Point OpenCode at Routy

OpenCode sends your gateway key with every request, and reads it from the `ROUTY_API_KEY` environment variable. Set it once, permanently, with the same key as in `.env`:

| Your system | Command (run once) |
|---|---|
| macOS (zsh, the default) | `echo 'export ROUTY_API_KEY=<your key>' >> ~/.zshrc` |
| Linux, or macOS with bash | `echo 'export ROUTY_API_KEY=<your key>' >> ~/.bashrc` |
| Windows (PowerShell or cmd) | `setx ROUTY_API_KEY "<your key>"` |

Then **open a new terminal** (the setting only applies to terminals opened afterwards) and check it:

```bash
echo $ROUTY_API_KEY          # Windows PowerShell: echo $env:ROUTY_API_KEY
```

It should print your key. A plain `export` or `$env:...` in one terminal works too, but only in that window: a new terminal, or tomorrow's, won't have it.

Copy [`opencode.example.json`](../opencode.example.json) to `opencode.json` in **your project's** root (or to `~/.config/opencode/opencode.json`). Change its last line to:

```json
  "model": "routy/auto"
```

Then, in that project:

```bash
opencode models | grep routy      # routy/auto plus four routy/nim-* models
opencode run -m routy/auto "Say hi"
```

If you get a reply, setup is done. More detail, including the full config file explained, is in [OPENCODE.md](OPENCODE.md).

Stuck for more than 10 minutes? Say so where you were invited, and we'll get you running over a short screen-share.

### Stopping and removing

| What | Command (in the `routy` folder) |
|---|---|
| Stop Routy (keeps your session data) | `docker compose stop` (requests in progress get 15 s to finish; then they end with a `server_shutting_down` error) |
| Start it again | `docker compose up -d` |
| Update to the latest version | `git pull`, then `docker compose up -d --build` |
| Remove everything, including the database | `docker compose down -v`, then delete the folder |

### Setup without Docker

You need Node.js 22 or newer, pnpm (`corepack enable` or `npm i -g pnpm`) and PostgreSQL 14 or newer whose user can run `CREATE DATABASE`.

```bash
git clone https://github.com/rithvik-708/Routy.io.git routy
cd routy
pnpm install
cp .env.example .env
```

In `.env`, set `ROUTY_API_KEY` and `NVIDIA_NIM_API_KEY` as in step 2, point `DATABASE_URL` at your database (e.g. `postgresql://postgres:<password>@localhost:5432/routy`) and empty `TEST_DATABASE_URL=`. Then:

```bash
pnpm db:setup-test     # creates the "routy" database and applies migrations
pnpm start             # builds, then serves http://127.0.0.1:4000; leave this terminal open
```

Continue with step 4.

## What to test

1. **Main test (please do this one).** Open `opencode` in your project with `routy/auto` and do a real task you'd normally give an agent: fix a bug, add a feature with tests, refactor something, write tests. Keep it to one conversation per task. Routy treats an OpenCode conversation as one session.
2. **Comparison (if you have time).** Do a similar-sized task with one fixed model, e.g. `/models` → `routy/nim-laguna-xs` (fast) or `routy/nim-minimax-m3.1-flash` (stronger, slower). Tell us which felt better and why.
3. **Several sessions.** Two or three tasks give us much more than one.

You don't need to watch Routy while you work. Use the agent normally.

## What to expect

| Topic | What happens |
|---|---|
| Model shown in OpenCode | It always says `auto`. The model that actually served each turn is recorded by Routy (see *Collecting your session data*). |
| Which model gets picked | For substantial coding turns, `auto` usually picks `nim-minimax-m3.1-flash`, the top model on our dev benchmark. It is a reasoning model: strong, but often slower. |
| Speed | Free-tier hosted models queue. Most turns take seconds, but a long reasoning turn can take **several minutes**, and we've seen turns over 5 minutes. Slow is not the same as stuck: Routy's terminal shows each completed request. |
| Model switches | Usually none in a session. A switch happens after repeated failures, repeatedly slow turns, or a clear quality gap, and its reason is recorded. Tell us if a switch ever broke the agent's flow. |
| Rate limits | The NIM free tier is rate-limited (40 requests/min per key). Routy paces its calls to NIM to stay under it (`NVIDIA_NIM_MAX_RPM`, `NVIDIA_NIM_MAX_CONCURRENT`): bursts from parallel subagents wait briefly in Routy's queue instead of failing. If the wait passes 20 s you get a 429 with `Retry-After`. |
| Cost | $0 on the NIM free tier. Routy shows cost as *unknown*, not zero, because NIM publishes no prices. |
| Agent quality | Overall it is roughly what the underlying open models can do: good on well-scoped tasks, weaker on large and ambiguous ones. |
| Rare hang | Once in our testing, `opencode run` hung without sending any request to Routy. If OpenCode seems stuck and Routy's terminal shows no new request, the problem is on the OpenCode side: restart it. |

## Collecting your session data (optional, very helpful)

Routy records what it did in each session, without your prompts or code. After your session, in any terminal (your key is set from step 5; in PowerShell, write `$env:ROUTY_API_KEY` where the commands say `$ROUTY_API_KEY`, and use `curl.exe`):

```bash
# Your recent sessions (id, model, number of requests, switches, errors)
curl -s "http://127.0.0.1:4000/v1/analytics/sessions?limit=5" -H "Authorization: Bearer $ROUTY_API_KEY"

# Every routing decision in one session: model, task phase, retain/switch and why
curl -s "http://127.0.0.1:4000/v1/analytics/sessions/<session id>/decisions" -H "Authorization: Bearer $ROUTY_API_KEY"

# Totals across all your sessions
curl -s "http://127.0.0.1:4000/v1/analytics/sessions/summary" -H "Authorization: Bearer $ROUTY_API_KEY"
```

This output has no prompt text, but have a quick look before sharing. Repository names don't appear unless you set them yourself.

## Feedback template

Copy this, fill it in, and post it where you were invited (Discord channel or DM):

```text
Setup
- OS / Node / OpenCode version:
- Setup time (minutes), and anything that went wrong:

Session (one block per task)
- Task, in one line (e.g. "add pagination to the users API, with tests"):
- Language / repo size (rough):
- Model: routy/auto | routy/<fixed model>
- Did the task get done?  yes / partly / no
- How many times did you have to step in or correct the agent?
- Did it feel slow? Where?
- Did anything strange happen (errors, the agent losing track, a model switch mid-task)?
- Optional: paste the `/decisions` output for this session

Overall
- auto vs a fixed model: better / same / worse / didn't compare
- Would you keep routing your agent through Routy? Why or why not?
- One thing that would make it worth using:
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `required variable ROUTY_API_KEY is missing a value` (or `NVIDIA_NIM_API_KEY`) | Set it in `.env` in the `routy` folder (step 2), then `docker compose up -d` again. |
| `Cannot connect to the Docker daemon` / `docker: command not found` | Start Docker Desktop (or the Docker service on Linux) and wait until it says it's running. |
| `port is already allocated` / `address already in use` on 4000 | Something else uses port 4000. Add `ROUTY_PORT=4001` to `.env`, run `docker compose up -d`, and use `4001` instead of `4000` in the URLs and in `opencode.json`. |
| `ROUTY_API_KEY must be at least 16 characters` (in `docker compose logs routy`) | Use a key generated as in step 2. |
| `/health` doesn't answer | Run `docker compose ps`: both services should say `healthy`. If not, `docker compose logs routy` shows why. |
| Every request fails, and `docker compose logs routy` shows authentication errors from NVIDIA | Your `NVIDIA_NIM_API_KEY` is wrong or expired. Fix it in `.env`, then `docker compose up -d`. |
| `401 invalid_api_key` in OpenCode | OpenCode can't see your key, or it differs from `.env`. Run `echo $ROUTY_API_KEY` (PowerShell: `echo $env:ROUTY_API_KEY`) in the terminal where you start OpenCode. Empty: set it as in step 5 and open a new terminal. Different from `.env`: fix whichever is wrong; if you changed `.env`, run `docker compose up -d`. |
| `opencode models` shows no `routy/*` | `opencode.json` isn't in the project root or `~/.config/opencode/`, or OpenCode runs as a background service: restart it or use `--standalone`. |
| Many `429` / `model_unavailable` errors | You're hitting the free-tier rate limit. Wait a few minutes. |
| Without Docker: `cannot connect to PostgreSQL at DATABASE_URL` | Postgres isn't running, or the password in `DATABASE_URL` is wrong. Then run `pnpm db:setup-test` again. |
