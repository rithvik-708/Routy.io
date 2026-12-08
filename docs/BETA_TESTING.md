# Beta testing Routy

Thanks for trying Routy. This page covers everything you need: what Routy is, what to install, a 20-minute setup, what to test, what to expect, and how to send feedback.

## What you are testing

Routy is a gateway that sits between a coding agent ([OpenCode](https://opencode.ai)) and LLM providers. When the agent asks for model `routy/auto`, Routy picks a model for each request. It also tracks the agent's **session**, so one task stays on one model unless there is a recorded reason to switch: repeated failures, slow turns, or a clear quality advantage.

The question we want answered: **on your real coding work, does `routy/auto` get tasks done as well as a single model you'd pick yourself, without getting in your way?**

This is an early beta. Routing has not yet been shown to beat the best single model on our own benchmarks. Real-world sessions are exactly what we're missing, and a "no, it was worse" report is as useful to us as a "yes".

## What you need

| Requirement | Notes |
|---|---|
| Node.js 22 or newer, and pnpm | `corepack enable` or `npm i -g pnpm` |
| PostgreSQL 14 or newer | **Required for this test.** Without it, Routy has no session store and no routing statistics, so you'd be testing a plain proxy. The quickest option is Docker (below). |
| An NVIDIA NIM API key | Free at [build.nvidia.com](https://build.nvidia.com). This is your own key: you use your own free-tier quota. |
| OpenCode | Tested with v2.2.6. Newer 2.x versions should work. |
| A real project | Any repository you work on, with a task you'd normally hand to an agent |
| Time | About 20 minutes of setup, then a 30–60 minute coding session |

Works on macOS, Linux and Windows (Routy was developed on Windows 11).

### Privacy: read this first

- Everything runs **on your machine**. Routy listens on `127.0.0.1` only.
- Routy **never stores prompts, completions or tool output**. It stores counts, timings, model names, task phase and routing reasons in your local Postgres.
- Your code and prompts **are sent to NVIDIA's hosted API** (the NIM models), as they would be with any hosted model. Don't use a repository you aren't allowed to send to a third-party model provider.
- Nothing is sent to the Routy team unless you choose to paste it in your feedback.

## Setup

### 1. Get Routy

```bash
git clone --branch phase3/session-aware-routing https://github.com/rithvik-708/Routy.io.git routy
cd routy
pnpm install
```

### 2. Start PostgreSQL

With Docker:

```bash
docker run -d --name routy-pg -e POSTGRES_PASSWORD=routy -p 5432:5432 postgres:16
```

Or use any local Postgres whose user can run `CREATE DATABASE`.

### 3. Configure

```bash
cp .env.example .env
node -e "console.log('routy-' + require('crypto').randomBytes(24).toString('hex'))"   # your gateway key
```

Edit `.env` and set:

```env
ROUTY_API_KEY=<the key you just generated>
DATABASE_URL=postgresql://postgres:routy@localhost:5432/routy
TEST_DATABASE_URL=
NVIDIA_NIM_API_KEY=nvapi-...
```

Leave everything else at its default. That includes `config/quality-scores.json`, which comes with the repo and holds the benchmark-derived model scores that routing uses.

### 4. Create the database and start Routy

```bash
pnpm db:setup-test     # creates the "routy" database and applies migrations
pnpm start             # http://127.0.0.1:4000, leave this terminal open
```

### 5. Check it works

In a second terminal:

```bash
export ROUTY_API_KEY=<your key>          # PowerShell: $env:ROUTY_API_KEY = "<your key>"
curl http://127.0.0.1:4000/health
```

Expect `"status":"ok"`, `"telemetry":{"sink":"postgres","healthy":true}` and `"models":{"servable":4}`. If `servable` is 0, your NIM key is missing or wrong.

### 6. Point OpenCode at Routy

Copy [`opencode.example.json`](../opencode.example.json) to `opencode.json` in **your project's** root (or to `~/.config/opencode/opencode.json`). Change its last line to:

```json
  "model": "routy/auto"
```

Then, in that project, with `ROUTY_API_KEY` set in the same terminal:

```bash
opencode models | grep routy      # routy/auto plus four routy/nim-* models
opencode run -m routy/auto "Say hi"
```

If you get a reply, setup is done. More detail, including the full config file explained, is in [OPENCODE.md](OPENCODE.md).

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
| Rate limits | The NIM free tier is rate-limited. You may see retries, or Routy falling back to another model when one is overloaded (recorded as `forced_switch`). |
| Cost | $0 on the NIM free tier. Routy shows cost as *unknown*, not zero, because NIM publishes no prices. |
| Agent quality | Overall it is roughly what the underlying open models can do: good on well-scoped tasks, weaker on large and ambiguous ones. |
| Rare hang | Once in our testing, `opencode run` hung without sending any request to Routy. If OpenCode seems stuck and Routy's terminal shows no new request, the problem is on the OpenCode side: restart it. |

## Collecting your session data (optional, very helpful)

Routy records what it did in each session, without your prompts or code. After your session, in a terminal with `ROUTY_API_KEY` set:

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
| `cannot connect to PostgreSQL at DATABASE_URL` | Postgres isn't running, or the password in `DATABASE_URL` is wrong. Then run `pnpm db:setup-test` again. |
| `ROUTY_API_KEY must be at least 16 characters` | Use the generated key from step 3. |
| `/health` shows `"servable":0` | `NVIDIA_NIM_API_KEY` is missing or invalid. |
| `401 invalid_api_key` in OpenCode | `ROUTY_API_KEY` isn't set in the terminal where you started OpenCode, or it doesn't match `.env`. |
| `opencode models` shows no `routy/*` | `opencode.json` isn't in the project root or `~/.config/opencode/`, or OpenCode runs as a background service: restart it or use `--standalone`. |
| Many `429` / `model_unavailable` errors | You're hitting the free-tier rate limit. Wait a few minutes. |

To stop: `Ctrl+C` in Routy's terminal, then `docker stop routy-pg`. To remove everything: `docker rm -f routy-pg` and delete the folder.
