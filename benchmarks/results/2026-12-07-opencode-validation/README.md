# OpenCode validation through `routy/auto` (2026-12-07)

- **Setup:** OpenCode 2.2.6, `opencode run --standalone -m routy/auto`.
  - Routy was built at `4d30b72` with the v1+v2 dev quality scores (`31f4467`), running on Node 24.22.3.
  - The strategy was the default `balanced`, with adaptive affinity.
  - The API key came from the environment through `{env:ROUTY_API_KEY}`.
- **Task:** a small scratch repository with 2 seeded bugs and 3 failing tests:
  - in `src/invoice.mjs`, the discount was applied as a fraction instead of a percentage
  - in `src/money.mjs`, `round2` used `Math.floor`

  Prompt: "The tests in test/ fail. Find the bugs in src/, fix them, run the tests with npm test, and confirm they all pass."
- **Outcome:** OpenCode fixed both files. Re-running the tests independently gave 3/3 passing (before the run: 0/3).

`telemetry.json` holds read-only exports of the `routing_sessions`, `routing_decisions` and `inference_requests` rows written since the run started. Routy stores no prompt or completion text.

| Check | Result |
|---|---|
| Session continuity | 1 session (`ses_db128864…`), source `client_header:x-opencode-session-id`; all 8 requests carry it |
| Title request | first request, tool-less: `no_anchor` (`anchor_requires_tools`), routed per request |
| Agent turns | turn 2 `initial`, turns 3–8 `retain` (`strategy_agrees`); every decision has a reason |
| Model history | one segment: `nim-minimax-m3.1-flash`, requests 1–8, 0 errors; 0 switches, 0 forced switches, 0 fallbacks |
| Streaming | 8/8 requests streamed |
| Tool calls | 10 tool calls over 6 requests; all 8 requests `success` |
| Task phases (heuristic) | debugging → repository_exploration → code_analysis → implementation ×3 → completion |
| Analytics API | `GET /v1/analytics/sessions/:id` 401 without key, 200 with key; decisions paginate (cursor); summary counts the session |

No fallback happened in this run, so the corrected fallback header was not exercised here. It is covered by the regression tests in `tests/integration/routing/session-routing.test.ts`. OpenCode does not expose response headers, so header-to-database agreement can't be observed from this client.
