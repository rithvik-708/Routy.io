# Routing strategies and policies

Configuration lives in `config/routing.json`, or the file named by `ROUTING_CONFIG_PATH`.
It is validated with Zod at startup, and every field has a default. See
`src/core/routing/routing.config.ts` for the full schema.

## Client controls

A request may include an optional `routing` object. It is never forwarded to providers.

```json
{
  "model": "auto",
  "messages": [{ "role": "user", "content": "..." }],
  "routing": {
    "strategy": "quality_first",
    "max_cost_usd": 0.01,
    "max_latency_ms": 20000,
    "min_quality_score": 0.6,
    "preferred_providers": ["nvidia-nim"],
    "excluded_providers": [],
    "excluded_models": ["nim-laguna-xs"]
  }
}
```

| Field | Meaning |
|---|---|
| `mode` | `"shadow"` on an explicit model. `"fixed"` opts out of config-driven shadow sampling. `"intelligent"` is implied by `model: "auto"` and is rejected with an explicit model. |
| `strategy` | `balanced`, `cheapest`, `quality_first` (and `research` if a predictor is configured and allowed) |
| `max_cost_usd`, `max_latency_ms`, `min_quality_score` | Hard constraints on the **pre-inference estimates** |
| `preferred_providers` | A small utility bonus (balanced) or tie-break preference |
| `excluded_providers`, `excluded_models` | Hard exclusions |
| `fallback_models` | Explicit models only: up to `fallback.maxAttempts` models (ids or aliases) to try, in order, if the requested model fails before responding. See [Explicit models and fallback](#explicit-models-and-fallback). |
| `session_id`, `session_affinity`, `session_metadata` | Phase 3 session controls. `session_affinity` (`strict`, `adaptive` or `disabled`) is allowed only when `policy.allowClientAffinity` is true. See [SESSION_ROUTING.md](SESSION_ROUTING.md). |

Strategy and constraints are only valid with `model: "auto"` or in shadow mode. With
an explicit model they return 400, because an explicit model is used as requested.

### Explicit models and fallback

**Decision (issue #5):** an explicit model is exact by default. If it fails, the client gets
that model's error; Routy never substitutes another model on its own. This is intentional:
a client that names a model (an OpenAI-compatible contract, a benchmark's `fixed:` configuration,
an evaluation) must get that model or a clear error, and pre-response fallback stays a
feature of `model: "auto"`.

A client that prefers availability can opt in per request:

```json
{
  "model": "nim-nemotron-ultra",
  "messages": [{ "role": "user", "content": "..." }],
  "routing": { "fallback_models": ["nim-minimax-m3.1-flash"] }
}
```

- The listed models are tried in order, under the same rules as automatic fallback: only on
  provider failures **before any response bytes** (unavailable, timeout, network, bad
  response, model not found, and auth or rate limit on another provider), never after a stream has
  started, never when the provider rejected the request itself, never after the client left.
- The response's `model` and `x-routy-model` name the model that served it. Telemetry keeps
  `requested_model` and records the list and the chain in `metadata.fallback`. A failed attempt
  counts against the requested model's reliability.
- Validated before anything runs, with `400 invalid_routing_control` (param
  `routing.fallback_models`): not allowed with `model: "auto"` (it already falls back), every
  entry must be a servable model that supports what the request needs (streaming, tools, JSON
  mode, images), no entry may repeat the requested model or another entry, no entry may be a
  model or provider in `policy.hardLimits.excludedModelIds` / `excludedProviderIds`, and the
  list may not be longer than `fallback.maxAttempts`.
- Administrators can refuse it with `policy.allowClientFallbackModels: false`, and it is refused
  when `fallback.enabled` is false.
- In shadow mode the routing row records the model that executed and the fallback chain; shadow
  agreement still compares routing's choice with the model the client asked for.

## Administrator policy (`policy`)

```json
"policy": {
  "allowClientStrategy": true,
  "allowedStrategies": ["balanced", "cheapest", "quality_first"],
  "allowClientConstraints": true,
  "allowClientShadow": true,
  "allowClientAffinity": true,
  "allowClientFallbackModels": true,
  "hardLimits": {
    "maxEstimatedCostUsd": 0.05,
    "maxLatencyMs": 60000,
    "minQualityScore": 0.5,
    "excludedProviderIds": [],
    "excludedModelIds": []
  }
}
```

Client constraints are **intersected** with the hard limits, so a client can tighten them but never loosen them:
- cost and latency use the minimum of the two values
- quality uses the maximum
- exclusions are combined

A disallowed strategy, or constraints when `allowClientConstraints` is false, gives
`400 invalid_routing_control`.

No admin cost ceiling ships by default. If you add one while models have no pricing,
the default unknown-cost rule (exclude when cost-constrained) rejects every unpriced
model. Traffic then fails with `400 no_eligible_model`, whose reasons say "pricing unknown".

## Strategies

All strategies rank only the **eligible** candidates, after the rejections described
in [ROUTING_ARCHITECTURE.md](ROUTING_ARCHITECTURE.md), and they are deterministic.
Ties are broken by known cost first, then estimated latency, then model id.

### `balanced` (default)

For each candidate:

```
utility =  wq · mult[complexity] · quality · successRate
         − wc · normCost              (dropped if no candidate has a price or a declared relativeCost)
         − unknownCostPenalty         (only if some candidates have a cost on the chosen basis and this one doesn't)
         − wl · normLatency
         − wr · (1 − successRate)
         + preferredProviderBonus
```

- `norm*` is min–max normalised over the eligible candidates.
- **Cost basis** (R-44), never mixed, as for `cheapest`: verified USD when any candidate has a price; otherwise the declared `relativeCost` × the request's estimated tokens (a proxy, never reported as money, and the reasons say so); otherwise the cost term is dropped. A candidate without a value on the chosen basis gets the neutral midpoint plus `unknownCost.penalty`. Without any cost signal, `balanced` ranks on quality, latency and reliability alone. That makes `auto` close to a fixed route to the best-quality model, one-word answers included, so Routy logs a warning at startup when `balanced` is usable and no enabled model has a price or a `relativeCost`.
- `quality` is the estimate after the cut-off adjustment: multiplied by `1 − cut-off rate` of the model's recent agent turns (see [ROUTING_ARCHITECTURE.md](ROUTING_ARCHITECTURE.md)). `quality_first` ranks on the same adjusted score.
- `successRate` is the model's recent share of calls without a provider failure (`stats.minSamples` or more calls). With fewer calls it is taken toward the lowest measured rate among the eligible candidates, never 1 (R-49; see [ROUTING_ARCHITECTURE.md](ROUTING_ARCHITECTURE.md)); it is 1 for everyone only when no eligible candidate has enough calls. It scales the quality term because a reply that fails is worth nothing however good the model is; the additive `wr` term only breaks ties.
- A model below `health.minSuccessRate` (default 0.5) is rejected as `low_success_rate` before any strategy ranks, unless no other model is eligible. `quality_first` ranks by quality × success rate; `cheapest` compares the cost per successful reply (cost ÷ success rate).
- Missing quality is imputed as the **minimum** known value, never a maximum.
- If no candidate has any quality data, the strategy falls back to a safe order: `safeDefaultModel` if eligible, then lowest latency.

Defaults:

| Weight | Default | |
|---|---|---|
| `qualityWeight` (wq) | 1.0 | |
| `costWeight` (wc) | 0.3 | |
| `latencyWeight` (wl) | 0.2 | |
| `reliabilityWeight` (wr) | 0.2 | |
| `complexityQualityMultiplier` | low 0.25, medium 1, high 2.5, very_high 4 | Simple tasks favour speed and cost; hard tasks favour quality. |
| `unknownCost.penalty` | 0.05 | |
| `preferredProviderBonus` | 0.05 | |

Every component is recorded per candidate in `ranking` and `candidates`, so each
choice can be explained after the fact.

These defaults were set **before** the holdout benchmark run and were not tuned on it.
See [BENCHMARKING.md](BENCHMARKING.md).

### `cheapest`

Ranks the eligible candidates by the best cost basis available, never mixing bases:

1. **Verified prices.** Lowest estimated cost in USD first; candidates without a price rank
   after every priced one (unknown is never treated as cheap).
2. **Declared relative cost.** When no eligible candidate has a price, Routy ranks by
   `relativeCost` (routing config `models.<id>.relativeCost`) times the request's estimated
   input and output tokens. This is an operator-declared **proxy, not a price**: it is never
   reported as money, the decision's strategy reads `cheapest:relative_cost`, and each
   candidate evaluation records `relativeCost` and `costProxyUnits`. Candidates without one
   rank last.
3. **Neither.** The request is refused with `400 strategy_unavailable` (type `routing_error`,
   param `routing.strategy`) and nothing is executed.

**Decision (issue #6):** before this, step 3 fell back to the safe order, so with no prices
`auto:cheapest` always served `safeDefaultModel` (`nim-laguna-xs`) under the cheapest label.
A token-count proxy was considered and rejected: a 550B and a 30B model are not priced alike
per token, so fewest tokens is not cheapest.

**Shipped relative costs (R-44).** NIM publishes no per-token prices, so the shipped configuration
declares tier-derived **placeholders**: `small` 1, `medium` 2, `large` 4 (`nim-laguna-xs` 1,
`nim-nemotron-lightning` 1, `nim-minimax-m3.1-flash` 2, `nim-nemotron-ultra` 4, `gpt-4o-mini` 2).
They only order the models against each other. They give `balanced` a cost signal, so simple
requests can go to a small model, and `cheapest` ranks by them (`cheapest:relative_cost`) instead
of being refused. This replaces issue #6's rule that the shipped config declares no relative
costs. Replace them with your own values, or add verified prices, which take precedence. Routy refuses to start with `defaultStrategy: "cheapest"` when no enabled
model has either. In sessions, the cheapest switching margin compares models on the same
basis (prices, else relative costs) and never across bases.

### `quality_first`

Highest quality estimate first, then known cost, latency and id. Unknown quality ranks last.

### `fixed`

Used internally for explicit models. It only "selects" the requested model.

### `research`

Ranks by the predictor's `predicted_correctness`, minus a cost term when prices are
known. If the predictor fails or returns nothing usable, it falls back to `balanced`
and records why. It is registered only when `RESEARCH_PREDICTOR_URL` is set, and must
also be listed in `allowedStrategies`. See [RESEARCH_MODEL_INTEGRATION.md](RESEARCH_MODEL_INTEGRATION.md).

## Other knobs

| Key | Default | Purpose |
|---|---|---|
| `enabled` | true | `false` disables auto routing and shadow mode; fixed mode is unaffected |
| `autoModelIds` | `["auto", "routy/auto"]` | Model ids that mean "let Routy choose" |
| `defaultStrategy` | `balanced` | Strategy when the client sends none |
| `explicitModelMode` | `fixed` | `shadow` samples explicit-model traffic for shadow decisions |
| `shadowSampleRate` | 0.1 | Deterministic fraction, by request-id hash |
| `safeDefaultModel` | `nim-laguna-xs` (shipped) | Used when routing itself fails, and by the safe fallback order |
| `routingTimeoutMs` | 250 | Bounds async routing work |
| `fallback.enabled` / `maxAttempts` | true / 1 | Pre-response fallback to the next-ranked candidate; `maxAttempts` also caps `routing.fallback_models` |
| `fallback.onTruncation` | true | Agent turns: discard a reply cut off at the token limit and try the next-ranked candidate (within `maxAttempts`). Non-streaming replies, and streaming replies cut off while only reasoning had been held. Never changes `max_tokens` |
| `fallback.reasoningHoldMs` | 120000 | Streaming agent turns that can still fall back: reasoning is held, unsent, until the first content or tool call. Past this long with reasoning only, the attempt is abandoned and the next model tried. `0` = no holding (reasoning is sent at once) |
| `health.cooldownMs` | 30000 | How long a `down` model is excluded before half-open (one probe request at a time) |
| `health.maxCooldownMs` | 300000 | Each failed probe doubles the cooldown, up to this |
| `health.probeTimeoutMs` | 180000 | A probe with no recorded outcome after this long stops blocking the next probe |
| `health.minSuccessRate` | 0.5 | Models with a lower recent success rate are excluded while a more reliable one is eligible. 0 disables |
| `quality.tierScores` | small .55 / medium .65 / large .75 | **Provisional heuristic priors**, not measured correctness |
| `quality.minSamples` / `priorStrength` | 3 / 2 | Backoff threshold and smoothing for benchmark scores |
| `quality.truncationAdjustment.enabled` | true | Scale quality by `1 − cut-off rate` once a model has `stats.minSamples` agent turns (category rate first, then overall). Boolean: no tuned threshold |
| `stats.recentWindowHours` / `refreshMs` | 6 / 60000 | Recent window for success rate and latency, recomputed every minute: a new failure moves routing within a minute, and an outage stops counting after a few hours |
| `stats.windowHours` / `longRefreshMs` | 168 / 900000 | Long window for output-length priors and cut-off rates, recomputed every 15 min |
| `stats.minSamples` | 5 | Samples needed before historical numbers replace the configured defaults |
| `stats.inMemoryRebuildMs` | 1000 | `TELEMETRY_SINK=log` only: the in-memory stats snapshot is rebuilt at most this often after new requests (a rebuild costs more than a routing decision). `0` = after every change |
| `models.<id>.tier` / `fallbackLatencyMs` | per model | Tier prior and the latency used before history exists, for a small prompt (the prompt-size term is added) |
| `models.<id>.fallbackPerInputTokenMs` | none | Per-input-token time added to `fallbackLatencyMs`; default: the median slope of the measured models, else `defaultFallbackPerInputTokenMs` |
| `defaultFallbackPerInputTokenMs` | `0.1` | Prefill prior (ms per input token) for models without history when no measured model has a prompt-size fit |
| `models.<id>.relativeCost` | none (shipped: tier placeholders 1/2/4) | Operator-declared relative cost per token for unpriced models (a proxy, never money); the cost basis of `cheapest` and `balanced` when no eligible model has a verified price |
| `complexity.weights` / `thresholds` | see schema | Transparent complexity score |

## Quality scores (`config/quality-scores.json`)

The benchmark generates this file from the **dev split only**:

```
pnpm bench --split dev --strategies fixed --write-quality-scores
```

- **Contents:** per-model pass counts overall and per category. Categories are Routy's own classifier output for each task.
- **What counts:** first run only, and runs that ended in infrastructure errors are excluded.
- **When it takes effect:** restart Routy to load it. `GET /v1/routing/models` shows each model's quality source.

With 12 dev tasks spread over about 9 categories, most (model, category) cells have
fewer than `minSamples`, and routing falls back to each model's **overall** dev pass rate,
smoothed toward its tier prior. In v1 only `code_generation` (n=3) and `code_debugging`
(n=4) have category scores. A single task moves a category score a lot.

Infrastructure errors (timeouts, 5xx) are excluded from these counts. One excluded
timeout can therefore move a model's rank. See the sensitivity note in
[BENCHMARKING.md](BENCHMARKING.md).
