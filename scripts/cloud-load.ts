/**
 * Load sanity for a Routy Cloud gateway (manual, not CI): `pnpm cloud:load`.
 *
 * Against a running gateway (`ROUTY_MODE=cloud`), the fake upstream (`pnpm fake-upstream`) and
 * a key from `pnpm cloud:seed`, it measures time to first byte of streamed completions, sent
 * straight to the fake upstream and through the gateway:
 *
 *   1. one at a time: the gateway's own added latency (auth, config, limits from cache);
 *   2. CONCURRENCY at once: the same under load, where both sides share this machine's CPU.
 *
 * Fails (exit 1) when a request fails, or when the one-at-a-time p50 is 5 ms or more.
 * Environment: ROUTY_KEY (required), ROUTY_URL (http://127.0.0.1:4000), FAKE_UPSTREAM_URL
 * (http://127.0.0.1:4010/v1), CONCURRENCY (200), ROUNDS (5).
 */
const key = process.env["ROUTY_KEY"];
if (!key) {
  console.error("ROUTY_KEY is not set (a development key printed by `pnpm cloud:seed`).");
  process.exit(1);
}
const routyUrl = (process.env["ROUTY_URL"] ?? "http://127.0.0.1:4000").replace(/\/+$/, "");
const upstreamUrl = (process.env["FAKE_UPSTREAM_URL"] ?? "http://127.0.0.1:4010/v1").replace(/\/+$/, "");
const concurrency = Number(process.env["CONCURRENCY"] ?? 200);
const rounds = Number(process.env["ROUNDS"] ?? 5);
const MAX_ADDED_P50_MS = 5;

const body = (model: string) => JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] });
const targets = {
  direct: { url: `${upstreamUrl}/chat/completions`, auth: "Bearer load-test", body: body("fake-small") },
  gateway: { url: `${routyUrl}/v1/chat/completions`, auth: `Bearer ${key}`, body: body("fake/fake-small") },
};

/** Milliseconds to the first byte of the body; the whole stream is read before returning. */
async function once(t: (typeof targets)["direct"]): Promise<number> {
  const t0 = performance.now();
  const res = await fetch(t.url, { method: "POST", headers: { authorization: t.auth, "content-type": "application/json" }, body: t.body });
  const reader = res.body!.getReader();
  await reader.read();
  const ttfb = performance.now() - t0;
  let text = "";
  const decoder = new TextDecoder();
  for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value);
  if (res.status !== 200) throw new Error(`${t.url} answered ${res.status}: ${text.slice(0, 200)}`);
  return ttfb;
}

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!;
const show = (name: string, v: number[]) => console.log(`  ${name.padEnd(8)} p50 ${percentile(v, 0.5).toFixed(1)} ms   p95 ${percentile(v, 0.95).toFixed(1)} ms   (${v.length} streams)`);

for (let i = 0; i < 50; i++) await Promise.all([once(targets.direct), once(targets.gateway)]); // warm up

const sequential = { direct: [] as number[], gateway: [] as number[] };
for (let i = 0; i < 300; i++) {
  sequential.direct.push(await once(targets.direct));
  sequential.gateway.push(await once(targets.gateway));
}
const added = percentile(sequential.gateway, 0.5) - percentile(sequential.direct, 0.5);
console.log("One at a time:");
show("direct", sequential.direct);
show("gateway", sequential.gateway);
console.log(`  added p50 ${added.toFixed(1)} ms (limit ${MAX_ADDED_P50_MS} ms)`);

console.log(`${concurrency} at once, ${rounds} rounds:`);
for (const name of ["direct", "gateway"] as const) {
  const times: number[] = [];
  for (let r = 0; r < rounds; r++) times.push(...(await Promise.all(Array.from({ length: concurrency }, () => once(targets[name])))));
  show(name, times);
}
if (added >= MAX_ADDED_P50_MS) process.exitCode = 1;
export {};
