import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../../src/core/providers/openai-compatible.provider.js";
import { ProviderError } from "../../src/utils/errors.js";

const req = { providerModelId: "m", messages: [{ role: "user" as const, content: "hi" }], params: {} };
const enc = new TextEncoder();
const frame = (delta: object, finish: string | null = null) =>
  enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Source = { start(c: ReadableStreamDefaultController<Uint8Array>): void };

/** Like real fetch: aborting the request's signal errors the response body. */
function provider(source: Source) {
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        source.start(c);
      },
    });
    init?.signal?.addEventListener("abort", () => ctrl.error(init.signal!.reason), { once: true });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return new OpenAICompatibleProvider({ id: "p", baseUrl: "http://x/v1", apiKey: "k", timeoutMs: 5_000, fetchImpl });
}
const opts = { signal: new AbortController().signal, requestId: "r", timeouts: { firstByteMs: 1_000, idleMs: 100 } };

describe("idle timer and slow consumers (R-23)", () => {
  it("does not time out while the consumer is slow and the upstream already sent everything", async () => {
    const body: Source = {
      start(c) {
        // Separate chunks, all available at once: the upstream is never idle.
        for (const t of ["a", "b", "c", "d"]) c.enqueue(frame({ content: t }));
        c.enqueue(frame({}, "stop"));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    };
    const text: string[] = [];
    for await (const ev of provider(body).stream(req, opts)) {
      if (ev.type === "content_delta") text.push(ev.text);
      await sleep(250); // each pause is longer than idleMs (100 ms)
    }
    expect(text.join("")).toBe("abcd");
  });

  it("still times out when the upstream itself stalls", async () => {
    const body: Source = {
      start(c) {
        c.enqueue(frame({ content: "partial" }));
        // ...then nothing, connection open.
      },
    };
    const seen: string[] = [];
    const t0 = Date.now();
    const err = await (async () => {
      for await (const ev of provider(body).stream(req, opts)) if (ev.type === "content_delta") seen.push(ev.text);
    })().catch((e: unknown) => e);
    expect(seen).toEqual(["partial"]);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: "timeout" });
    expect((err as Error).message).toMatch(/stopped sending data/);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});
