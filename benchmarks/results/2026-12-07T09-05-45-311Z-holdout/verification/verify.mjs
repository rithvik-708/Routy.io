// Independent recomputation of the v2 holdout results from runs.jsonl (does not import the runner's report code).
import { readFileSync } from "node:fs";
const dir = process.argv[2];
const runs = readFileSync(`${dir}/runs.jsonl`, "utf8").trim().split("\n").map(JSON.parse);
const res = JSON.parse(readFileSync(`${dir}/results.json`, "utf8"));
const out = {};

// 1. Coverage
const keys = new Map();
for (const r of runs) { const k = `${r.strategy}|${r.taskId}|${r.run}`; keys.set(k, (keys.get(k) ?? 0) + 1); }
const strategies = res.meta.strategies;
const tasks = [...new Set(runs.map((r) => r.taskId))].sort();
const missing = [];
for (const s of strategies) for (const t of tasks) for (const n of [1, 2]) if (!keys.has(`${s}|${t}|${n}`)) missing.push(`${s}|${t}|${n}`);
out.coverage = { lines: runs.length, uniqueKeys: keys.size, duplicates: [...keys].filter(([, c]) => c > 1).map(([k]) => k), missing, strategies: strategies.length, tasks: tasks.length };

// 2. Counts per strategy vs results.json summaries
const cls = (r) => (r.status === "passed" ? "passed" : r.failureKind ?? r.status);
const mism = [];
const table = [];
for (const s of strategies) {
  const a = runs.filter((r) => r.strategy === s);
  const c = {}; for (const r of a) c[cls(r)] = (c[cls(r)] ?? 0) + 1;
  const sum = res.summaries.find((x) => x.strategy === s);
  const passed = c.passed ?? 0, err = a.filter((r) => r.status === "error").length;
  if (sum.passed !== passed || sum.error !== err || sum.runs !== a.length) mism.push({ s, mine: { passed, err, n: a.length }, report: { passed: sum.passed, err: sum.error, n: sum.runs } });
  const recs = res.records.filter((r) => r.strategy === s);
  const fb = recs.reduce((t, r) => t + (r.routing?.fallbacks ?? 0), 0);
  if (strategies.indexOf(s) >= 4 && sum.fallbacks !== fb) mism.push({ s, fallbacksMine: fb, report: sum.fallbacks });
  table.push({ s, n: a.length, ...c, err });
}
out.countsMatchReport = mism.length === 0; out.mismatches = mism; out.table = table;

// 3. Wilson CIs (all runs; and excluding infra errors)
const wilson = (k, n, z = 1.96) => { if (!n) return [null, null]; const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - h) / d, (c + h) / d]; };
const pct = (x) => (x * 100).toFixed(1);
out.ci = strategies.map((s) => {
  const a = runs.filter((r) => r.strategy === s); const k = a.filter((r) => r.status === "passed").length;
  const ne = a.filter((r) => r.status !== "error"); const ke = ne.filter((r) => r.status === "passed").length;
  const w = wilson(k, a.length), we = wilson(ke, ne.length);
  return `${s}: ${k}/${a.length} ${pct(k / a.length)}% [${pct(w[0])}–${pct(w[1])}] | excl infra ${ke}/${ne.length} ${pct(ke / ne.length)}% [${pct(we[0])}–${pct(we[1])}]`;
});

// 4. Paired comparisons (sign test), all pairs and excluding pairs with an infra error on either side
const get = (s, t, n) => runs.find((r) => r.strategy === s && r.taskId === t && r.run === n);
const binom2 = (w, l) => { const n = w + l; if (!n) return 1; const k = Math.min(w, l); let p = 0; const C = (n, k) => { let c = 1; for (let i = 1; i <= k; i++) c = c * (n - k + i) / i; return c; }; for (let i = 0; i <= k; i++) p += C(n, i); return Math.min(1, 2 * p / 2 ** n); };
const pair = (A, B, exclInfra) => { let w = 0, l = 0, bp = 0, bf = 0, n = 0;
  for (const t of tasks) for (const k of [1, 2]) { const a = get(A, t, k), b = get(B, t, k); if (exclInfra && (a.status === "error" || b.status === "error")) continue; n++;
    const pa = a.status === "passed", pb = b.status === "passed"; if (pa && !pb) w++; else if (!pa && pb) l++; else if (pa) bp++; else bf++; }
  return { A, B, pairs: n, wins: w, losses: l, bothPass: bp, bothFail: bf, p: +binom2(w, l).toFixed(3) }; };
out.primary = ["session:adaptive/balanced", "session:strict/balanced"].flatMap((s) => [pair(s, "auto:balanced", false), { ...pair(s, "auto:balanced", true), exclInfra: true }]);
out.extraPairs = [pair("auto:balanced", "fixed:nim-minimax-m3.1-flash", false), pair("auto:balanced", "fixed:nim-minimax-m3.1-flash", true), pair("session:strict/balanced", "fixed:nim-minimax-m3.1-flash", true), pair("session:adaptive/balanced", "fixed:nim-minimax-m3.1-flash", true)];

// 5. Task-clustered bootstrap CI for pass-rate differences (resample the 12 tasks; both runs move together)
let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const rate = (s, ts) => { let k = 0, n = 0; for (const t of ts) for (const r of [1, 2]) { n++; if (get(s, t, r).status === "passed") k++; } return k / n; };
const boot = (A, B) => { const d = []; for (let i = 0; i < 10000; i++) { const ts = tasks.map(() => tasks[Math.floor(rnd() * tasks.length)]); d.push(rate(A, ts) - rate(B, ts)); } d.sort((x, y) => x - y); return `${A} − ${B}: ${pct(rate(A, tasks) - rate(B, tasks))} pp [${pct(d[250])}, ${pct(d[9749])}]`; };
out.clusterBoot = [boot("session:adaptive/balanced", "auto:balanced"), boot("session:strict/balanced", "auto:balanced"), boot("auto:balanced", "fixed:nim-minimax-m3.1-flash"), boot("session:strict/balanced", "fixed:nim-minimax-m3.1-flash")];

// 6. Infra errors: by run, code, model, time
const errs = runs.filter((r) => r.status === "error");
const ist = (s) => new Date(Date.parse(s) + 5.5 * 3600e3).toISOString().slice(11, 16);
const count = (xs) => xs.reduce((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});
out.infra = { total: errs.length, byRun: count(errs.map((r) => r.run)), byCode: count(errs.map((r) => r.errorCode)), byLastModel: count(errs.map((r) => r.modelPerTurn.filter(Boolean).at(-1) ?? "none(turn1)")), turn1: errs.filter((r) => r.turns <= 1).length, window: `${ist(errs.map((r) => r.startedAt).sort()[0])}–${ist(errs.map((r) => r.startedAt).sort().at(-1))} IST`, byStrategy: count(errs.map((r) => r.strategy)) };
out.runPass = strategies.map((s) => `${s}: run1 ${runs.filter((r) => r.strategy === s && r.run === 1 && r.status === "passed").length}/12 (err ${runs.filter((r) => r.strategy === s && r.run === 1 && r.status === "error").length}), run2 ${runs.filter((r) => r.strategy === s && r.run === 2 && r.status === "passed").length}/12 (err ${runs.filter((r) => r.strategy === s && r.run === 2 && r.status === "error").length})`);

// 7. Model failures only (non-infra non-pass)
out.modelFailures = strategies.map((s) => `${s}: ${runs.filter((r) => r.strategy === s && r.status !== "passed" && r.status !== "error").length}`);

// 8. Routing telemetry: switches, forced switches, reasons, fallbacks
out.routing = strategies.slice(4).map((s) => { const recs = res.records.filter((r) => r.strategy === s);
  const reasons = count(recs.flatMap((r) => (r.routing?.sessionActions ?? []).map((a, i) => [a, r.routing.sessionReasons[i]])).filter(([a]) => a === "switch" || a === "forced_switch").map(([a, x]) => `${a}:${x}`));
  return { s, fallbacks: recs.reduce((t, r) => t + (r.routing?.fallbacks ?? 0), 0), sessionsWithFallback: recs.filter((r) => r.routing?.fallbacks).length, modelSwitches: recs.reduce((t, r) => t + (r.modelSwitches ?? 0), 0), sessionsWithSwitch: recs.filter((r) => r.modelSwitches).length, reasons, turnsByModel: count(recs.flatMap((r) => r.modelPerTurn.filter(Boolean))) }; });

// 9. Tokens (known totals, partial sessions), wall, slow requests, timeouts
out.perf = strategies.map((s) => { const a = runs.filter((r) => r.strategy === s); const ok = a.filter((r) => r.status !== "error");
  const w = ok.map((r) => r.wallMs).sort((x, y) => x - y); const q = (p) => w[Math.min(w.length - 1, Math.ceil(p * w.length) - 1)];
  const tin = a.reduce((t, r) => t + (r.inputTokens ?? 0), 0), tout = a.reduce((t, r) => t + (r.outputTokens ?? 0), 0);
  const partial = a.filter((r) => r.tokenCoverage && r.tokenCoverage.turnsWithUsage < r.tokenCoverage.turns).length;
  const passed = a.filter((r) => r.status === "passed").length;
  return `${s}: medWall ${(q(0.5) / 1000).toFixed(1)}s p95 ${(q(0.95) / 1000).toFixed(1)}s | tokens in ${tin} out ${tout} (partial sessions ${partial}) tok/success ${Math.round((tin + tout) / passed)} | slowReq ${a.reduce((t, r) => t + (r.slowTurns?.length ?? 0), 0)} | clientTimeouts ${a.filter((r) => r.errorCode === "client_timeout" || r.errorCode === "timeout").length} | sessionBudgetTimeouts ${a.filter((r) => r.failureKind === "incomplete_timeout").length} | endedByTimeout ${a.filter((r) => r.endedBy === "timeout").length}`; });
console.log(JSON.stringify(out, null, 1));
