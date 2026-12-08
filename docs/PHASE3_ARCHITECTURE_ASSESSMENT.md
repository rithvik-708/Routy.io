# Phase 3 architecture assessment

This is the audit done before Phase 3 code was written. It is kept as the record of what the existing system offered and what was missing.

## Existing seams that were reused

| Seam | Location | How Phase 3 uses it |
|---|---|---|
| Engine pipeline: analyze, then `generateCandidates` (hard constraints), then `strategy.route`, then `buildDecision` | `src/core/routing/routing.engine.ts` | Session affinity is one more step after `strategy.route`. It only **re-orders** the eligible ranking, so it can never bring back a model that a hard constraint rejected. |
| One place where routing requests are built | `RoutingService.toRoutingRequest` | Adds the optional `RoutingRequest.session` context. |
| End-of-request hook with usage, latency, tool calls, errors and disconnects | `InferenceTracker.onFinish` | Updates per-turn session aggregates. |
| Sink pattern (in-memory, log, PostgreSQL) | `src/observability/*` | `SessionStore` follows it, with an in-memory store and a PostgreSQL store. |
| Raw-SQL analytics with keyset cursors and ISO `::timestamptz` | `src/analytics/routing-analytics.service.ts` | `SessionAnalyticsService` follows the same pattern. |
| v1 and admin route scopes | `src/app.ts` | The session lifecycle endpoint goes in the v1 scope. Analytics and explain go in the admin scope. |
| drizzle-kit migrations | `drizzle/` | Migration `0003_routing_sessions` is additive only. |

## Gaps found

- Routy had no concept of a session. Every request was routed on its own, which explains the model flip-flopping between agent turns seen in the Phase 2 holdout.
- `routingControlsSchema` and `routingConfigSchema` are strict, so the new fields had to be added to both schemas.
- The benchmark client did not send a session id, and `RunRecord` had no session metrics.
- **There is no `GET /ready` endpoint**, although `phase3.md` lists one. This is reported as a gap and was not added in Phase 3.

## OpenCode (verified live)

OpenCode 2.2.6 sends `x-opencode-session-id`, `x-session-id`, `x-session-affinity` and `x-opencode-session` on agent requests. The values stayed the same across turns in a live run through a header-name logging proxy; only names were logged, never values. The background title request carries the **same** session id but has no tools. For that reason, `session.anchorRequiresTools` (default `true`) prevents a tool-less request from setting the session's initial model.

## Design constraints adopted

- Hard constraints (capability, exclusions, cost limits, health) are always applied before affinity.
- No prompt or completion text is stored. Sessions hold only ids, counts, model names, enum codes and bounded labels.
- Only one gateway instance is supported, because the session cache is in-process. Running multiple replicas needs sticky routing by session id.
- Session store failures fall back to request-level routing (`session_action=unavailable`) and never fail inference.
- The lifecycle classifier's per-phase quality multiplier ships **neutral** (1.0). There is no evidence yet that any phase favours a particular model.
