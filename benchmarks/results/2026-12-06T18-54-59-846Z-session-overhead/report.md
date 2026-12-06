# Session-aware routing overhead

In-process, win32/x64, Node v24.18.0. No network or provider calls (except the PostgreSQL lookup section).

**Session overhead on a cache hit: decide() +0.001 ms at p95 (within noise), plus the session path (begin, lock, context, commit, record, release) at p95 0.131 ms. Total 0.132 ms at p95** (target: < 10 ms p95; measured, not guaranteed).

| Measurement | n | p50 ms | p95 ms | p99 ms | max ms |
|---|---|---|---|---|---|
| decide() without session | 2024 | 0.040 | 0.206 | 0.416 | 0.782 |
| decide() with session context (adaptive) | 2024 | 0.041 | 0.207 | 0.447 | 1.073 |
| session path excluding decide (cache hit) | 2000 | 0.079 | 0.131 | 0.285 | 1.501 |
| burst: 2000 requests submitted at once (200 sessions × 10), begin + lock + decide + commit; latency = single-thread queueing behind the whole burst | 2000 | 163.416 | 300.386 | 303.619 | 304.368 |

- PostgreSQL cache miss (begin with an empty cache, one indexed read): p50 0.357 ms, p95 0.855 ms, max 3.054 ms over 200 lookups (0 fell back to request-level); first connection on a cold pool took 80.124 ms, which can exceed the lookup timeout for the first request after startup. Bounded by session.lookupTimeoutMs (50 ms); a timeout falls back to request-level routing.
- Contention: 2000 requests in 311.023 ms (6430 req/s through the session path); aggregates consistent after flush: true. The burst row's latency is dominated by the event loop working through all 2000 submissions (CPU time of the whole burst), not by per-session locking; use the throughput figure, not that latency, to judge capacity.

| Input | decide p95 without | decide p95 with session | Session action |
|---|---|---|---|
| v1:d01-chem-symbol | 0.033 | 0.032 | retain |
| v1:d02-race-order | 0.110 | 0.055 | retain |
| v1:d03-shop-total | 0.071 | 0.066 | retain |
| v1:d04-divisible-count | 0.119 | 0.074 | retain |
| v1:d05-parse-duration | 0.126 | 0.214 | retain |
| v1:d06-merge-intervals | 0.084 | 0.095 | retain |
| v1:d07-fix-chunk | 0.093 | 0.108 | retain |
| v1:d08-review-falsy | 0.060 | 0.057 | retain |
| v1:d09-extract-contact | 0.051 | 0.049 | retain |
| v1:d10-agent-stats | 0.111 | 0.084 | retain |
| v1:d11-agent-config | 0.055 | 0.062 | retain |
| v1:d12-long-logs | 0.360 | 0.362 | retain |
| v1:h01-capital | 0.039 | 0.048 | retain |
| v1:h02-knights-knaves | 0.041 | 0.044 | retain |
| v1:h03-train-arrival | 0.056 | 0.060 | retain |
| v1:h04-twin-prime-sum | 0.041 | 0.044 | retain |
| v1:h05-roman | 0.087 | 0.057 | retain |
| v1:h06-lru-cache | 0.094 | 0.090 | retain |
| v1:h07-fix-binary-search | 0.065 | 0.074 | retain |
| v1:h08-review-pagination | 0.066 | 0.069 | retain |
| v1:h09-invoice-json | 0.045 | 0.044 | retain |
| v1:h10-agent-slugify | 0.058 | 0.055 | retain |
| v1:h11-agent-csv | 0.049 | 0.050 | retain |
| v1:h12-long-employees | 0.240 | 0.246 | retain |
| v2:d01-repo-inventory | 0.107 | 0.079 | retain |
| v2:d02-cart-discounts | 0.063 | 0.064 | retain |
| v2:d03-tests-page-range | 0.044 | 0.043 | retain |
| v2:d04-semver-satisfies | 0.037 | 0.044 | retain |
| v2:d05-refactor-validation | 0.084 | 0.074 | retain |
| v2:d06-debug-emitter | 0.044 | 0.042 | retain |
| v2:d07-dependency-graph | 0.086 | 0.085 | retain |
| v2:d08-cli-json-flag-docs | 0.049 | 0.042 | retain |
| v2:h01-repo-config-audit | 0.057 | 0.062 | retain |
| v2:h02-inventory-reservations | 0.071 | 0.074 | retain |
| v2:h03-tests-duration | 0.172 | 0.111 | retain |
| v2:h04-glob-match | 0.131 | 0.126 | retain |
| v2:h05-refactor-rename | 0.057 | 0.061 | retain |
| v2:h06-debug-lru | 0.070 | 0.061 | retain |
| v2:h07-layer-violations | 0.087 | 0.097 | retain |
| v2:h08-config-env-docs | 0.043 | 0.044 | retain |
| v2:h09-todo-priority | 0.058 | 0.062 | retain |
| v2:h10-locale-keys | 0.057 | 0.063 | retain |
| v2:h11-business-days | 0.070 | 0.055 | retain |
| v2:h12-expression-evaluator | 0.083 | 0.122 | retain |
| synthetic:agent-12-turns | 0.355 | 0.345 | retain |
| synthetic:agent-40-turns (~120K chars) | 0.614 | 0.719 | retain |
