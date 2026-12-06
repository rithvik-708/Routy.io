# Routing decision overhead (balanced)

In-process `RoutingEngine.decide()`, 1026 decisions over 27 inputs, win32/x64, Node v24.18.0. No network or provider calls are included.

**Overall: p50 0.072 ms, p95 0.422 ms, p99 0.606 ms, max 1.173 ms** (target: p95 < 50 ms, measured, not guaranteed).

Synthetic agent-sized inputs only: p95 0.595 ms (worst input).

| Input | Chars | p50 ms | p95 ms | max ms | Selected |
|---|---|---|---|---|---|
| task:d01-chem-symbol | 176 | 0.049 | 0.203 | 0.270 | nim-nemotron-lightning |
| task:d02-race-order | 405 | 0.090 | 0.112 | 0.151 | nim-minimax-m3.1-flash |
| task:d03-shop-total | 308 | 0.073 | 0.242 | 0.366 | nim-minimax-m3.1-flash |
| task:d04-divisible-count | 211 | 0.049 | 0.064 | 0.068 | nim-minimax-m3.1-flash |
| task:d05-parse-duration | 698 | 0.081 | 0.151 | 0.277 | nim-minimax-m3.1-flash |
| task:d06-merge-intervals | 526 | 0.065 | 0.209 | 0.300 | nim-minimax-m3.1-flash |
| task:d07-fix-chunk | 835 | 0.071 | 0.250 | 0.441 | nim-minimax-m3.1-flash |
| task:d08-review-falsy | 696 | 0.067 | 0.108 | 0.188 | nim-minimax-m3.1-flash |
| task:d09-extract-contact | 468 | 0.127 | 0.424 | 0.542 | nim-nemotron-lightning |
| task:d10-agent-stats | 1498 | 0.055 | 0.312 | 0.397 | nim-minimax-m3.1-flash |
| task:d11-agent-config | 1494 | 0.050 | 0.059 | 0.073 | nim-minimax-m3.1-flash |
| task:d12-long-logs | 76769 | 0.376 | 0.689 | 1.173 | nim-minimax-m3.1-flash |
| task:h01-capital | 156 | 0.066 | 0.180 | 0.279 | nim-nemotron-lightning |
| task:h02-knights-knaves | 423 | 0.118 | 0.369 | 0.592 | nim-minimax-m3.1-flash |
| task:h03-train-arrival | 259 | 0.055 | 0.582 | 0.801 | nim-nemotron-lightning |
| task:h04-twin-prime-sum | 197 | 0.055 | 0.134 | 0.167 | nim-minimax-m3.1-flash |
| task:h05-roman | 412 | 0.140 | 0.303 | 0.396 | nim-minimax-m3.1-flash |
| task:h06-lru-cache | 667 | 0.076 | 0.282 | 0.496 | nim-minimax-m3.1-flash |
| task:h07-fix-binary-search | 969 | 0.079 | 0.150 | 0.275 | nim-minimax-m3.1-flash |
| task:h08-review-pagination | 745 | 0.068 | 0.139 | 0.220 | nim-minimax-m3.1-flash |
| task:h09-invoice-json | 538 | 0.052 | 0.123 | 0.251 | nim-minimax-m3.1-flash |
| task:h10-agent-slugify | 1490 | 0.046 | 0.083 | 0.202 | nim-minimax-m3.1-flash |
| task:h11-agent-csv | 1464 | 0.043 | 0.077 | 0.156 | nim-minimax-m3.1-flash |
| task:h12-long-employees | 68586 | 0.306 | 0.605 | 0.700 | nim-minimax-m3.1-flash |
| synthetic:agent-10-turns-2k-tools-30 | 42245 | 0.216 | 0.462 | 0.713 | nim-minimax-m3.1-flash |
| synthetic:agent-40-turns-3k-tools-30 (~120K chars) | 151745 | 0.283 | 0.595 | 0.662 | nim-minimax-m3.1-flash |
| synthetic:single-message-200K-chars | 203311 | 0.148 | 0.180 | 0.195 | nim-minimax-m3.1-flash |
