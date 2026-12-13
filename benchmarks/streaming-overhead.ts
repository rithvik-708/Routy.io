/**
 * Measures the gateway's per-token streaming path in-process: upstream SSE bytes ->
 * SseParser -> provider chunk validation and normalization -> ChunkSerializer -> SseWriter
 * -> socket writes. No network, no provider: a synthetic upstream stream of N content
 * chunks, delivered in reads of several events each (some split mid-line), as a provider's
 * TCP reads arrive (one read per event-loop turn). Reports CPU time per event and the number
 * of socket writes.
 *
 *   pnpm bench:streaming [--events 20000] [--per-read 8] [--repeat 7]
 */
import { parseArgs } from "node:util";
import { OpenAICompatibleProvider } from "../src/core/providers/openai-compatible.provider.js";
import { SseWriter } from "../src/core/streaming/sse.js";
import { ChunkSerializer } from "../src/api/serializers/openai.js";

const { values: args } = parseArgs({
  options: {
    events: { type: "string", default: "20000" },
    "per-read": { type: "string", default: "8" },
    repeat: { type: "string", default: "7" },
  },
});
const EVENTS = Number(args.events);
const PER_READ = Number(args["per-read"]);
const REPEAT = Number(args.repeat);

/** Upstream bytes in reads of PER_READ events, every third read split in the middle of a line. */
function upstreamReads(): Uint8Array[] {
  const enc = new TextEncoder();
  const frames: string[] = [];
  for (let i = 0; i < EVENTS; i++) {
    frames.push(`data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", created: 1, model: "vendor/model", choices: [{ index: 0, delta: { content: `tok${i % 97} ` }, logprobs: null, finish_reason: null }] })}\n\n`);
  }
  frames.push(`data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", created: 1, model: "vendor/model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  frames.push(`data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", created: 1, model: "vendor/model", choices: [], usage: { prompt_tokens: 1000, completion_tokens: EVENTS, total_tokens: 1000 + EVENTS } })}\n\n`);
  frames.push("data: [DONE]\n\n");
  const reads: string[] = [];
  for (let i = 0; i < frames.length; i += PER_READ) reads.push(frames.slice(i, i + PER_READ).join(""));
  // Split some reads mid-line so the parser has to carry partial lines over.
  const split: string[] = [];
  reads.forEach((r, i) => {
    if (i % 3 === 0 && r.length > 40) split.push(r.slice(0, 37), r.slice(37));
    else split.push(r);
  });
  return split.map((s) => enc.encode(s));
}

/** The parts of a ServerResponse SseWriter uses; counts writes and bytes, never backpressures. */
class SinkResponse {
  writes = 0;
  bytes = 0;
  destroyed = false;
  writableEnded = false;
  writableNeedDrain = false;
  writeHead() {
    return this;
  }
  flushHeaders() {}
  write(chunk: string) {
    this.writes++;
    this.bytes += chunk.length;
    return true;
  }
  end() {
    this.writableEnded = true;
  }
  on() {
    return this;
  }
  once() {
    return this;
  }
  off() {
    return this;
  }
}

async function once(reads: Uint8Array[]): Promise<{ cpuMs: number; wallMs: number; writes: number; bytes: number; events: number }> {
  let i = 0;
  const fetchImpl = (async () =>
    new Response(
      // One upstream read per event-loop turn, as network reads arrive.
      new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise<void>((r) => setImmediate(r));
          const next = reads[i++];
          if (next) c.enqueue(next);
          else c.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as typeof fetch;
  const provider = new OpenAICompatibleProvider({ id: "p", baseUrl: "http://x/v1", apiKey: "k", timeoutMs: 60_000, fetchImpl });
  const res = new SinkResponse();
  const sse = new SseWriter(res as never);
  const serializer = new ChunkSerializer({ id: "chatcmpl-routy", created: 1, model: "m", includeUsage: true });
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  sse.open({});
  let events = 0;
  for await (const ev of provider.stream({ providerModelId: "m", messages: [{ role: "user", content: "hi" }], params: {} }, { signal: new AbortController().signal, requestId: "r" })) {
    events++;
    for (const chunk of serializer.serialize(ev)) await sse.send(chunk);
  }
  await sse.send("[DONE]");
  sse.end();
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  return { cpuMs: (cpu.user + cpu.system) / 1000, wallMs, writes: res.writes, bytes: res.bytes, events };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

const reads = upstreamReads();
await once(reads); // warm-up (JIT)
const runs = [];
for (let i = 0; i < REPEAT; i++) runs.push(await once(reads));
const cpu = median(runs.map((r) => r.cpuMs));
const wall = median(runs.map((r) => r.wallMs));
const r0 = runs[0]!;
console.log(
  JSON.stringify(
    {
      upstreamEvents: EVENTS,
      eventsPerRead: PER_READ,
      upstreamReads: reads.length,
      normalizedEvents: r0.events,
      cpuMsMedian: Math.round(cpu * 10) / 10,
      wallMsMedian: Math.round(wall * 10) / 10,
      cpuUsPerEvent: Math.round((cpu * 1000 * 100) / r0.events) / 100,
      socketWrites: r0.writes,
      bytesWritten: r0.bytes,
      node: process.version,
    },
    null,
    2,
  ),
);
