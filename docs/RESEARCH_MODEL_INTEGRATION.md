# Research model integration (Fused MF + FLARE)

Status: **not integrated**. No predictor runs in Routy today. This document records
what the research model is, what Routy already provides for it, and what is
still missing before it could be switched on. Nothing here is a claim that the
research model improves routing in Routy. It has never been evaluated on
Routy's traffic or on Routy's benchmark.

Source: the preliminary study *"Fused MF + FLARE: Low-Rank Query–Model Interaction
for Length-Aware, Resource-Efficient Multi-LLM Routing"* (Nov 2026). The PDF is the
only artifact available. No code, weights or service were provided, so the summary
below comes from the paper alone.

## 1. What the research model is

A two-headed predictor. For a query `x` and a candidate model `m` it estimates:

- `p̂(x,m)`: the probability that `m` answers `x` correctly
- `L̂(x,m)`: the output length in tokens, including hidden reasoning tokens

These feed FLARE-style resource estimation, then an accuracy-filtered Pareto
routing policy.

| Stage | Detail (from the paper) |
|---|---|
| Query representation | `all-MiniLM-L6-v2` embedding of the query text (384-d), concatenated with `log(1+n_tokens)`, task-category probabilities from a logistic-regression classifier, and a ridge-regression difficulty score. Both auxiliary models are trained out-of-fold. |
| Model representation | A learned latent vector `v_m` (d = 64) plus a projection of a 5-dim metadata descriptor: log input price, log output price, reasoning flag, log active params, missing-params flag. |
| Interaction | `z = h(x) ⊙ v'_m`, with linear heads for correctness (sigmoid) and `log(1+L)` |
| Latency | Per-model OLS fit `T̂ = k_m·L̂ + b_m`, floored at the minimum observed latency |
| Cost | Token prices × (estimated input tokens, `L̂`) |
| Policy | Keep the models with `p̂ ≥ τ` (τ = 0.5, relaxed if none qualify). Then choose from the Pareto front: ACC uses argmax `p̂`; EFFICIENT minimises `0.55·T̃ + 0.45·C̃`; BALANCE minimises `0.40·T̃ + 0.25·C̃ + 0.35·(1−p̂)`. Latency and cost are normalised by the training-set P95. |
| Training | Masked multi-task BCE plus MSE on `log(1+L)`. Truncated outputs (2048-token cap) are excluded from the length loss. Adam with early stopping. |

### Reported results, with their caveats

- **Setup:** 5 hosted models (3 NIM, 2 Gemini), 200 queries from GSM8K, MMLU, ARC-Easy, MBPP and open-ended prompts, and 984 requests. Only 23–30 complete test queries per split (133 pooled).
- **Routing:** Fused BALANCE reached 0.890 accuracy at a mean latency of 3.27 s. XGBoost FLARE BALANCE reached 0.843 at 3.85 s.
  - Paired accuracy gain: +0.054, 95% CI [+0.015, +0.092].
  - This came at a **higher** token cost.
- **Negative findings, which the paper itself reports:**
  - **Prediction quality:** the accuracy-head AUC (0.674) and length MAE (326 tokens) are *worse* than XGBoost (0.692 and 295).
  - **Pareto coverage:** a pairwise RouteLLM-style MF baseline has better Pareto-front coverage (IGD sweep 0.009 vs 0.024).
  - **Cold start:** descriptor initialisation helps at zero budget, but variance is wide, and XGBoost overtakes it after about 50 warm-up queries.
- **Limits of the evidence:**
  - Prices are notional, because the free tiers charged nothing.
  - The sample is small, and the hyperparameters are untuned.

Honest reading: the model is promising on some routing metrics in a small study. It
is not consistently better than simpler baselines, and its marginal predictions are
weaker than XGBoost's.

## 2. What Routy already provides

| Piece | Where |
|---|---|
| `RoutingPredictor` interface. Implementations must never fabricate values; they return no prediction instead of a guess. | `src/core/routing/prediction/prediction.types.ts` |
| `DisabledResearchPredictor`, the default. It always reports "unavailable". | `src/core/routing/prediction/research-model.adapter.ts` |
| `HttpResearchPredictor`, an out-of-process HTTP boundary (the research code is Python). It has a timeout, and its responses are validated with Zod. | same file |
| `research` strategy. It ranks by `predictedCorrectness`, minus a cost term when prices are known. It falls back to `balanced` and records why whenever the predictor fails or returns nothing usable. It is registered only when a predictor is configured. | `src/core/routing/strategies/research.strategy.ts` |
| Telemetry: `predicted_correctness`, `predicted_output_tokens` and `predictor_version` per decision, plus each candidate's prediction in `candidates` | `routing_decisions` table |
| Ground-truth data for training and evaluation: per-request model, task category, complexity, derived features, output tokens, latency, TTFT and status | `routing_decisions` joined to `inference_requests` |

Enable it with:

```
RESEARCH_PREDICTOR_URL=http://127.0.0.1:8090/predict
RESEARCH_PREDICTOR_TIMEOUT_MS=200        # 10–10000
RESEARCH_PREDICTOR_SEND_TEXT=false       # see §4
```

Then request `routing.strategy: "research"`, after adding `"research"` to
`policy.allowedStrategies` in `config/routing.json`.

### The `routy.predictor.v1` contract

Request (`POST RESEARCH_PREDICTOR_URL`, JSON):

```json
{
  "schema_version": "routy.predictor.v1",
  "request_id": "req_…",
  "task": { "category": "code_generation", "secondary_categories": ["reasoning"],
            "complexity": "high", "complexity_score": 4.2 },
  "features": { "messageCount": 6, "estimatedInputTokens": { "value": 1830, "method": "heuristic_chars_per_token", "charsPerToken": 4 }, "containsCode": true, "…": "…" },
  "candidates": [
    { "model_id": "nim-nemotron-ultra", "provider_id": "nvidia-nim",
      "provider_model_id": "nvidia/nemotron-3-ultra-550b-a55b" }
  ],
  "text": "only present when RESEARCH_PREDICTOR_SEND_TEXT=true (latest user message, ≤ 8000 chars)"
}
```

`features` is the `RequestFeatures` object: counts and booleans only, never text.
See `src/core/routing/features/feature.types.ts`.

Response:

```json
{
  "model_version": "fused-mf-flare@2026-11-30+sha",
  "predictions": [
    { "model_id": "nim-nemotron-ultra", "predicted_correctness": 0.81,
      "predicted_output_tokens": 640, "confidence": 0.4 }
  ]
}
```

How Routy handles the response:

- The response is validated strictly. A malformed response or a non-2xx status means "predictor unavailable", and the request goes to the fallback strategy. It is never repaired.
- Predictions for ids that are not candidates are dropped.
- Missing fields stay missing. Routy does not impute them.
- `model_version` is required and is written to every decision row.

## 3. What is missing before it can be enabled

1. **A deployed service.** The FastAPI backend from the paper has to be wrapped to
   speak `routy.predictor.v1`, or a thin shim has to translate between the two.
   - The embedding step (MiniLM on CPU) adds latency that has not been measured here.
   - The default 200 ms timeout covers this, and Routy's `routingTimeoutMs` (250 ms) bounds the whole decision.
   - The service has to be colocated with Routy to stay inside those limits.
2. **Model-set mismatch.** The paper's pool and Routy's servable pool only partly overlap:

   | Routy model | In paper? |
   |---|---|
   | `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b) | yes |
   | `nim-minimax-m3.1-flash` | yes |
   | `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b) | yes |
   | `nim-laguna-xs` (poolside/laguna-xs-2.1) | **no**, cold start |
   | `gpt-4o-mini` (generic OpenAI-compatible) | **no**, cold start |
   | gemini-3.1 / 3.5-flash-lite | in the paper, not configured in Routy |

   For `nim-laguna-xs`, only the descriptor-initialised latent is available. The paper
   reports high variance there, so treat its predictions as low-confidence. The
   service should omit predictions it can't make rather than emit a prior;
   Routy ranks those candidates last under `research`.
   Mapping uses `provider_model_id`, which is why the request sends it. Routy never
   maps ids by guesswork.
3. **Distribution shift.** The model was trained on short single-turn benchmark
   questions with a 2048-token cap. Routy's main client is an OpenCode coding agent
   with long multi-turn contexts, tool schemas and tool outputs. Nothing in the
   paper measures how the predictions transfer to that. It must be re-evaluated on
   Routy telemetry and on `benchmarks/` (holdout split) before any default use.
4. **Pricing.** The metadata descriptor uses log input and output prices. Routy's NIM
   models have `pricing: null` (free tier; no prices are invented). The paper used
   notional reference prices. The service must use the same descriptor values it
   was trained with, and that choice should be documented on the service side.
5. **Output length is not yet consumed.** Routy records `predicted_output_tokens`,
   but the `research` strategy currently ranks only on `predicted_correctness`
   (plus known cost). Feeding `L̂` into `estimateCandidateCost` and `estimateLatency`
   (source `model`) is the obvious next step. It is deliberately not done until a
   real predictor exists to test it against.
6. **Calibration.** The paper notes that the accuracy head is uncalibrated (Brier 0.181).
   Routy uses `predicted_correctness` directly as a utility term, so temperature
   scaling on the service side is recommended first.

## 4. Privacy: query text

The research model embeds the **query text**. Routy's default request sends only
derived counts and booleans, so with the default settings the predictor cannot
produce its MiniLM features. Setting `RESEARCH_PREDICTOR_SEND_TEXT=true` sends the
latest user message, truncated to 8000 characters, to the predictor service.
Only enable it when:

- the predictor runs in the same trust boundary as Routy, for example on localhost, and
- it does not log or persist the text.

Routy itself never stores prompt text in `routing_decisions`.

## 5. How to evaluate it once deployed

1. Point `RESEARCH_PREDICTOR_URL` at the service and allow the `research` strategy.
2. `pnpm bench --split holdout --strategies auto:research,auto:balanced,auto:cheapest`
   (see `docs/BENCHMARKING.md`). Use the same tasks, temperature 0, and the same commit
   for the weights.
3. Optionally run shadow mode with `strategy: research` on real traffic. Compare
   `predicted_correctness` and `predicted_output_tokens` with the actual outcomes in
   `routing_decisions` (status, output tokens). No user-facing behaviour changes.
4. Report the results even when they are negative. With 12 holdout tasks, a difference
   of one or two tasks is noise.
