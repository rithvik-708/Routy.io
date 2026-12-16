# Running the Routy LLM Spend Audit

This runbook takes an engineer about 30 minutes of hands-on time. Everything runs on your machine with your own keys. Nothing is sent to Routy or its authors. The only network calls go to the providers you configure. What Routy stores and logs is described in [DATA_HANDLING.md](DATA_HANDLING.md).

The audit has three steps, each a command:

| Step | Command | Reads | Writes |
|---|---|---|---|
| 1. Where the spend goes | `pnpm audit:import` | your provider usage (and cost) exports | `audit-data/` |
| 2. Do cheaper models hold up? | `pnpm audit:replay` | ~200 samples you approve | `audit-out/replay/` |
| 3. The report | `pnpm audit:report` | the two outputs above | `audit-out/report.md` |

`audit-data/` and `audit-out/` are in `.gitignore`.

## 0. Kickoff checklist

- [ ] Node.js 22+ and pnpm installed. Clone the repo and run `pnpm install`. No database is needed for the audit.
- [ ] Decide the window: the last 30 days is usual.
- [ ] An **admin key** that can read usage: an OpenAI Admin key and/or an Anthropic Admin key. Use a key you can revoke afterwards.
- [ ] API keys for the models you want to compare. They can be the providers you already use, plus any OpenAI-compatible provider (DeepInfra, Together, a vLLM server).
- [ ] Agree which ~200 requests may be replayed (step 2). Leave out anything you would not send to the candidate providers.
- [ ] Decide which judge model scores the answers. It sees each sample's request, your current answer and the candidate's answer.

## 1. Usage exports → `pnpm audit:import`

Save the usage reports as JSON. With `bucket_width=1d`, one page covers up to 31 days. For longer windows, save each page (follow `next_page`) and give the importer a JSON array of pages.

**OpenAI** (Usage API and Costs API; needs an Admin key):

```sh
START=$(date -u -d '30 days ago' +%s)   # macOS: date -u -v-30d +%s
curl -s "https://api.openai.com/v1/organization/usage/completions?start_time=$START&bucket_width=1d&limit=31&group_by=model" \
  -H "Authorization: Bearer $OPENAI_ADMIN_KEY" > openai-usage.json
curl -s "https://api.openai.com/v1/organization/costs?start_time=$START&bucket_width=1d&limit=31&group_by=line_item" \
  -H "Authorization: Bearer $OPENAI_ADMIN_KEY" > openai-costs.json
```

**Anthropic** (Usage & Cost Admin API; needs an Admin key):

```sh
START=$(date -u -d '30 days ago' +%Y-%m-%dT00:00:00Z)   # macOS: date -u -v-30d +%Y-%m-%dT00:00:00Z
curl -s "https://api.anthropic.com/v1/organizations/usage_report/messages?starting_at=$START&bucket_width=1d&limit=31&group_by[]=model" \
  -H "x-api-key: $ANTHROPIC_ADMIN_KEY" -H "anthropic-version: 2023-06-01" > anthropic-usage.json
curl -s "https://api.anthropic.com/v1/organizations/cost_report?starting_at=$START&limit=31" \
  -H "x-api-key: $ANTHROPIC_ADMIN_KEY" -H "anthropic-version: 2023-06-01" > anthropic-costs.json
```

`group_by=model` is required: without it the export has no per-model split. The cost exports are optional. With them, the tables show the billed amount next to the cost at list prices.

```sh
pnpm audit:import --out audit-data \
  --openai-usage openai-usage.json --openai-costs openai-costs.json \
  --anthropic-usage anthropic-usage.json --anthropic-costs anthropic-costs.json
```

Output:
- `audit-data/usage-by-model-month.csv`: per model and month, the tokens (input with cache reads and writes, output), the cost at the list prices in `config/price-sheet.json`, the billed amount and the difference.
- `audit-data/usage-daily.csv`: the same per day.
- `audit-data/usage.json`: the input for step 3.

Read the warnings it prints:
- **"not in the price sheet":** the model has no computed cost. Add it to `config/price-sheet.json` with its source page and the date you checked it.
- **long-lived cache writes:** they are priced at the short-cache rate.
- **billed amount without usage:** for example web search or other non-token costs.

A difference above 2% between computed and billed usually means a discount, credits, a context tier, or a price that changed.

## 2. Replay approved samples → `pnpm audit:replay`

**Samples file.** Write one JSON object per line (JSONL) for each approved request. `request` is the Chat Completions body your app sends; `baseline.output` is the answer it shipped:

```json
{"id": "ticket-0042", "request": {"model": "gpt-4o", "messages": [{"role": "system", "content": "…"}, {"role": "user", "content": "…"}]}, "baseline": {"output": "…"}}
```

For extraction tasks, put the shipped JSON in `baseline.output`. Each candidate is then also scored by exact field match.

**Providers.** The replay uses the same provider settings as the gateway:
- `OPENAI_API_KEY` / `OPENAI_BASE_URL` in `.env` cover OpenAI.
- For other providers, list them in a providers file (see `config/providers.example.json`) and set `PROVIDERS_CONFIG_PATH`, plus each provider's key variable, in `.env`.
- Candidates are named `provider:model`, where the provider is the id in that file (`openai` for the OpenAI variables).

```sh
pnpm audit:replay --samples samples.jsonl --out audit-out/replay \
  --candidate openai:gpt-4o-mini \
  --candidate deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo \
  --judge openai:gpt-4.1
```

- Every candidate runs at temperature 0.
- The judge scores each answer 1-5 against the shipped answer, using a fixed rubric (`routy-judge-v1` in `src/audit/replay/scoring.ts`).
- Output, all inside `--out`:
  - `results.csv`: sample id, model, tokens, cost, judge score, field match, error.
  - `outputs.jsonl`: baseline and candidate answers side by side, for a person to read.
  - `replay.json`: the input for step 3.
  - `answers.jsonl`: a cache, so running again gives the same scores without paying for the calls again. Add `--fresh` to sample again.
- The console shows counts only.

Read `outputs.jsonl` for the samples that scored 3 or lower before trusting any pass rate.

## 3. The report → `pnpm audit:report`

Name each move you want evaluated as `from=to`. `from` is the model as it appears in `usage-by-model-month.csv` (`provider:model`); `to` is a replayed candidate.

```sh
pnpm audit:report --usage audit-data/usage.json --replay audit-out/replay/replay.json \
  --move openai:gpt-4o-2024-08-06=openai:gpt-4o-mini \
  --move openai:gpt-4o-2024-08-06=deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo \
  --out audit-out/report.md
```

The report labels every number MEASURED (from your export or the replay) or PROJECTED (your measured tokens at the candidate's prices). Each projection appears twice: with **cache lost**, where a new model has none of your cached prefix, and with **cache kept**. It contains model names and numbers only, no prompt or answer text. Print it to PDF from any markdown viewer.

## 4. Delete everything afterwards

```sh
rm -rf audit-data audit-out samples.jsonl openai-usage.json openai-costs.json anthropic-usage.json anthropic-costs.json
```

Then:
- [ ] Revoke the Admin keys you created for the audit (OpenAI and Anthropic consoles).
- [ ] Remove any candidate-provider keys you added to `.env` for the replay, and the providers file if you made one.
- [ ] If you cloned the repo only for the audit, delete the clone.

The audit keeps no data anywhere else: the importer, replay and report write only to the folders named above.
