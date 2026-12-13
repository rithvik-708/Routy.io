import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedRequest, NormalizedStreamEvent } from "../../src/core/inference/inference.types.js";
import { NvidiaNimProvider } from "../../src/core/providers/nvidia-nim.provider.js";
import { OpenAICompatibleProvider } from "../../src/core/providers/openai-compatible.provider.js";
import type { LLMProvider } from "../../src/core/providers/provider.interface.js";
import { ProviderError } from "../../src/utils/errors.js";
import {
  chunk,
  completion,
  sendJson,
  sendSse,
  holdUntilClosed,
  sleep,
  startMockUpstream,
  textStream,
  toolCallStream,
  type MockUpstream,
} from "../helpers/mock-upstream.js";

const API_KEY = "upstream-secret-key-123456";

const baseRequest: NormalizedRequest = {
  providerModelId: "vendor/model-x",
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "Hi" },
  ],
  params: { temperature: 0.2, maxTokens: 64 },
};

const opts = () => ({ signal: new AbortController().signal, requestId: "req_test_123456" });

async function collect(it: AsyncIterable<NormalizedStreamEvent>): Promise<NormalizedStreamEvent[]> {
  const out: NormalizedStreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

async function expectProviderError(p: Promise<unknown>, kind: string): Promise<ProviderError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe(kind);
    return err as ProviderError;
  }
  throw new Error(`expected ProviderError(${kind}) but call succeeded`);
}

let upstream: MockUpstream;
beforeAll(async () => {
  upstream = await startMockUpstream();
});
afterAll(async () => {
  await upstream.close();
});
beforeEach(() => {
  upstream.requests.length = 0;
});

const adapters: Array<{ name: string; make: (timeoutMs?: number, url?: string) => LLMProvider; maxTokensField: string }> = [
  {
    name: "OpenAICompatibleProvider",
    make: (timeoutMs = 2_000, url = upstream.url) =>
      new OpenAICompatibleProvider({ id: "openai", baseUrl: url, apiKey: API_KEY, timeoutMs, maxTokensField: "max_completion_tokens" }),
    maxTokensField: "max_completion_tokens",
  },
  {
    name: "NvidiaNimProvider",
    make: (timeoutMs = 2_000, url = upstream.url) => new NvidiaNimProvider({ baseUrl: url, apiKey: API_KEY, timeoutMs }),
    maxTokensField: "max_tokens",
  },
];

describe.each(adapters)("$name contract", ({ make, maxTokensField }) => {
  describe("successful completion", () => {
    it("sends a well-formed request and normalizes the response", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Hello!" })));
      const res = await make().generate(baseRequest, opts());

      const sent = upstream.requests[0]!;
      expect(sent.url).toBe("/v1/chat/completions");
      expect(sent.headers.authorization).toBe(`Bearer ${API_KEY}`);
      expect(sent.body).toMatchObject({
        model: "vendor/model-x",
        temperature: 0.2,
        [maxTokensField]: 64,
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Hi" },
        ],
      });
      expect(sent.body.stream).toBeUndefined();

      expect(res.choices[0]!.message.content).toBe("Hello!");
      expect(res.choices[0]!.finishReason).toBe("stop");
      expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 5, totalTokens: 17, source: "provider" });
      expect(res.upstreamStatus).toBe(200);
    });
  });

  describe("streaming completion", () => {
    it("normalizes deltas, finish and usage, even when frames are fragmented", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, textStream(), { fragment: 7, crlf: true }));
      const events = await collect(make().stream(baseRequest, opts()));

      expect(upstream.requests[0]!.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      expect(events[0]).toEqual({ type: "start", upstreamStatus: 200 });
      const text = events.filter((e) => e.type === "content_delta").map((e) => (e as { text: string }).text).join("");
      expect(text).toBe("Hello");
      expect(events).toContainEqual({ type: "finish", choiceIndex: 0, finishReason: "stop" });
      expect(events.at(-1)).toEqual({
        type: "usage",
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, source: "provider" },
      });
    });

    it("fails with network error when the stream ends prematurely", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, [chunk({ content: "partial" })]));
      await expectProviderError(collect(make().stream(baseRequest, opts())), "network");
    });

    it("surfaces an in-band upstream error event", async () => {
      upstream.setHandlers((_r, res) =>
        sendSse(res, [chunk({ content: "a" }), { error: { message: "model overloaded" } }]),
      );
      const err = await expectProviderError(collect(make().stream(baseRequest, opts())), "unavailable");
      expect(err.message).toContain("model overloaded");
    });
  });

  describe("tool calls", () => {
    const toolRequest: NormalizedRequest = {
      ...baseRequest,
      tools: [
        { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
        { type: "function", function: { name: "list_dir", parameters: { type: "object" } } },
      ],
      toolChoice: "auto",
      messages: [
        { role: "user", content: "Read a.ts" },
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "call_prev", type: "function", function: { name: "list_dir", arguments: '{"dir":"."}' } }],
        },
        { role: "tool", toolCallId: "call_prev", content: "a.ts\nb.ts" },
      ],
    };

    it("forwards tools, prior tool calls and tool results; returns multiple tool calls", async () => {
      upstream.setHandlers((_r, res) =>
        sendJson(
          res,
          200,
          completion({
            content: null,
            toolCalls: [
              { id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' },
              { id: "call_2", name: "read_file", arguments: '{"path":"b.ts"}' },
            ],
          }),
        ),
      );
      const res = await make().generate(toolRequest, opts());
      const sent = upstream.requests[0]!.body;
      expect(sent.tools).toHaveLength(2);
      expect(sent.tool_choice).toBe("auto");
      expect(sent.messages[1]).toEqual({
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_prev", type: "function", function: { name: "list_dir", arguments: '{"dir":"."}' } }],
      });
      expect(sent.messages[2]).toEqual({ role: "tool", tool_call_id: "call_prev", content: "a.ts\nb.ts" });

      expect(res.choices[0]!.finishReason).toBe("tool_calls");
      expect(res.choices[0]!.message.content).toBeNull();
      expect(res.choices[0]!.message.toolCalls).toEqual([
        { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
        { id: "call_2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
      ]);
    });

    it("streams tool-call deltas with ids, names and argument fragments", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, toolCallStream()));
      const events = await collect(make().stream(toolRequest, opts()));
      const deltas = events.filter((e) => e.type === "tool_call_delta");
      expect(deltas[0]).toMatchObject({ index: 0, id: "call_a", name: "read_file" });
      const args0 = deltas
        .filter((d) => d.type === "tool_call_delta" && d.index === 0)
        .map((d) => (d as { argumentsDelta?: string }).argumentsDelta ?? "")
        .join("");
      expect(args0).toBe('{"path":"a.ts"}');
      expect(deltas.find((d) => d.type === "tool_call_delta" && d.index === 1)).toMatchObject({
        id: "call_b",
        name: "list_dir",
        argumentsDelta: '{"dir":"."}',
      });
      expect(events).toContainEqual({ type: "finish", choiceIndex: 0, finishReason: "tool_calls" });
    });
  });

  describe("missing usage metadata", () => {
    it("reports usage as unavailable (never fabricated) for completions", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ usage: null })));
      const res = await make().generate(baseRequest, opts());
      expect(res.usage).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" });
    });

    it("emits no usage event for streams without usage", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, textStream(false)));
      const events = await collect(make().stream(baseRequest, opts()));
      expect(events.some((e) => e.type === "usage")).toBe(false);
    });
  });

  describe("error normalization", () => {
    it("maps 429 to rate_limit and honours Retry-After", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 429, { error: { message: "slow down" } }, { "retry-after": "7" }));
      const err = await expectProviderError(make().generate(baseRequest, opts()), "rate_limit");
      expect(err.status).toBe(429);
      expect(err.retryAfterSeconds).toBe(7);
      expect(err.retryable).toBe(true);
    });

    it("maps 401/403 to auth without leaking the upstream body", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 401, { error: { message: `bad key ${API_KEY}` } }));
      const err = await expectProviderError(make().generate(baseRequest, opts()), "auth");
      expect(err.status).toBe(502);
      expect(err.code).toBe("provider_authentication_failed");
      expect(err.message).not.toContain(API_KEY);
      expect(err.message).not.toContain("bad key");
    });

    it("maps 5xx to unavailable", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 503, "upstream maintenance"));
      const err = await expectProviderError(make().generate(baseRequest, opts()), "unavailable");
      expect(err.upstreamStatus).toBe(503);
    });

    it("maps 400 to invalid_request with a sanitized upstream message", async () => {
      upstream.setHandlers((_r, res) =>
        sendJson(res, 400, { error: { message: "context length exceeded (key nvapi-abcdefghijklmnop)" } }),
      );
      const err = await expectProviderError(make().generate(baseRequest, opts()), "invalid_request");
      expect(err.message).toContain("context length exceeded");
      expect(err.message).not.toContain("nvapi-abcdefghijklmnop");
    });

    it("handles problem+json error bodies (NIM style)", async () => {
      upstream.setHandlers((_r, res) =>
        sendJson(res, 422, { type: "about:blank", status: 422, title: "Unprocessable Entity", detail: "temperature too high" }),
      );
      const err = await expectProviderError(make().generate(baseRequest, opts()), "invalid_request");
      expect(err.message).toContain("temperature too high");
    });

    it("maps 404 to model_not_found (configuration problem)", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 404, { error: { message: "no such model" } }));
      const err = await expectProviderError(make().generate(baseRequest, opts()), "model_not_found");
      expect(err.status).toBe(502);
      expect(err.message).toContain("vendor/model-x");
    });
  });

  // Limits are a quarter of a second, not whole seconds, and a stalled upstream holds the
  // connection until the adapter gives up instead of sleeping in real time (T-30).
  describe("timeouts and cancellation", () => {
    const stall = async (_r: unknown, res: Parameters<typeof holdUntilClosed>[0]) => holdUntilClosed(res);

    it("times out a non-streaming call that never responds", async () => {
      upstream.setHandlers(stall);
      const started = Date.now();
      const err = await expectProviderError(make(200).generate(baseRequest, opts()), "timeout");
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(err.status).toBe(504);
    });

    it("times out a stream that goes idle mid-response", async () => {
      upstream.setHandlers(async (_r, res) => {
        await sendSse(res, [chunk({ content: "a" })], { end: false });
        await holdUntilClosed(res);
      });
      await expectProviderError(collect(make(200).stream(baseRequest, opts())), "timeout");
    });

    it("reports client cancellation as cancelled, not timeout", async () => {
      upstream.setHandlers(stall);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await expectProviderError(make(5_000).generate(baseRequest, { signal: ac.signal, requestId: "req_test_123456" }), "cancelled");
    });

    // Issue #3 (R-03): per-model timeouts instead of one global limit.
    describe("per-model timeouts (ProviderCallOptions.timeouts)", () => {
      const withTimeouts = (timeouts: { firstByteMs?: number; idleMs?: number; totalMs?: number }) => ({ ...opts(), timeouts });
      const sseHeadersThen = (delayMs: number, events: Array<object | string>) => async (_r: unknown, res: Parameters<typeof sendSse>[0]) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.flushHeaders();
        await sleep(delayMs);
        if (!res.destroyed) await sendSse(res, events);
      };
      /** Headers at once, then no body until the client gives up. */
      const sseHeadersThenHold = async (_r: unknown, res: Parameters<typeof sendSse>[0]) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.flushHeaders();
        await holdUntilClosed(res);
      };

      it("a shorter first-byte limit fires before the default and says which limit", async () => {
        upstream.setHandlers(stall);
        const started = Date.now();
        const err = await expectProviderError(collect(make(5_000).stream(baseRequest, withTimeouts({ firstByteMs: 250 }))), "timeout");
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(err.message).toBe("The upstream provider did not start responding within 250 ms.");
        expect(err.status).toBe(504);
      });

      it("a longer first-byte limit lets a slow model start after the default would have fired", async () => {
        upstream.setHandlers(async (_r, res) => {
          await sleep(100);
          await sendSse(res, textStream());
        });
        const events = await collect(make(50).stream(baseRequest, withTimeouts({ firstByteMs: 400 })));
        expect(events.some((e) => e.type === "content_delta")).toBe(true);
      });

      it("the first-byte deadline covers the headers and the first body chunk together", async () => {
        // Headers arrive at once, the body only after the limit: the headers do not restart the clock.
        upstream.setHandlers(sseHeadersThenHold);
        const err = await expectProviderError(collect(make(5_000).stream(baseRequest, withTimeouts({ firstByteMs: 250 }))), "timeout");
        expect(err.message).toContain("did not start responding");
        expect(err.upstreamStatus).toBe(200);
      });

      it("a first-byte timeout after the headers fires before any event, so the caller can still fall back", async () => {
        upstream.setHandlers(sseHeadersThenHold);
        const it = make(5_000).stream(baseRequest, withTimeouts({ firstByteMs: 250 }))[Symbol.asyncIterator]();
        // The very first next() fails: "start" is not yielded before the first body chunk.
        await expectProviderError(it.next(), "timeout");
      });

      it("headers then a body within the first-byte limit streams normally", async () => {
        upstream.setHandlers(sseHeadersThen(60, textStream()));
        const events = await collect(make(5_000).stream(baseRequest, withTimeouts({ firstByteMs: 250 })));
        expect(events[0]?.type).toBe("start");
        expect(events.some((e) => e.type === "content_delta")).toBe(true);
      });

      it("without a per-model first-byte limit, headers and the first chunk each get the default", async () => {
        // 150 ms to headers, then 150 ms to the first chunk: 300 ms in all, over one 250 ms
        // window, with 100 ms of slack on each step for a loaded CI runner.
        upstream.setHandlers(async (_r, res) => {
          await sleep(150);
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.flushHeaders();
          await sleep(150);
          await sendSse(res, textStream());
        });
        const events = await collect(make(250).stream(baseRequest, withTimeouts({ idleMs: 5_000 })));
        expect(events.some((e) => e.type === "content_delta")).toBe(true);
      });

      it("after the first chunk, the idle limit applies to gaps between chunks", async () => {
        upstream.setHandlers(async (_r, res) => {
          await sendSse(res, [chunk({ content: "a" })], { end: false });
          await holdUntilClosed(res);
        });
        const err = await expectProviderError(collect(make(5_000).stream(baseRequest, withTimeouts({ firstByteMs: 5_000, idleMs: 250 }))), "timeout");
        expect(err.message).toBe("The upstream provider stopped sending data for longer than 250 ms.");
      });

      it("a long first-byte limit does not loosen the idle limit", async () => {
        upstream.setHandlers(async (_r, res) => {
          await sendSse(res, [chunk({ content: "a" })], { end: false });
          await holdUntilClosed(res);
        });
        const started = Date.now();
        await expectProviderError(collect(make(150).stream(baseRequest, withTimeouts({ firstByteMs: 10_000 }))), "timeout");
        expect(Date.now() - started).toBeLessThan(1_000);
      });

      it("non-streaming: the total limit defaults to the larger of the default and the first-byte limit", async () => {
        upstream.setHandlers(async (_r, res) => {
          await sleep(100);
          sendJson(res, 200, completion({ content: "slow but fine" }));
        });
        const res = await make(50).generate(baseRequest, withTimeouts({ firstByteMs: 400 }));
        expect(res.choices[0]!.message.content).toBe("slow but fine");
      });

      it("non-streaming: an explicit total limit wins", async () => {
        upstream.setHandlers(stall);
        const err = await expectProviderError(make(5_000).generate(baseRequest, withTimeouts({ firstByteMs: 5_000, totalMs: 250 })), "timeout");
        expect(err.message).toBe("The upstream provider did not respond within 250 ms.");
      });

      it("without overrides the default applies, as before", async () => {
        upstream.setHandlers(stall);
        const err = await expectProviderError(make(250).generate(baseRequest, opts()), "timeout");
        expect(err.message).toBe("The upstream provider did not respond within 250 ms.");
      });
    });

    it("maps connection failures to network", async () => {
      const dead = make(1_000, "http://127.0.0.1:9/v1");
      await expectProviderError(dead.generate(baseRequest, opts()), "network");
    });
  });

  describe("malformed responses", () => {
    it("rejects non-JSON 200 responses", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, "<html>gateway</html>"));
      await expectProviderError(make().generate(baseRequest, opts()), "bad_response");
    });

    it("rejects JSON without choices", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, { id: "x", object: "chat.completion" }));
      await expectProviderError(make().generate(baseRequest, opts()), "bad_response");
    });

    it("rejects malformed stream chunks", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, [chunk({ content: "a" }), "{not json", "[DONE]"]));
      await expectProviderError(collect(make().stream(baseRequest, opts())), "bad_response");
    });
  });

  describe("health check", () => {
    it("reports healthy when /models responds", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, { data: [] }));
      const h = await make().healthCheck!();
      expect(h.status).toBe("healthy");
      expect(upstream.requests[0]!.url).toBe("/v1/models");
    });

    it("reports down when credentials are rejected", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 401, {}));
      expect((await make().healthCheck!()).status).toBe("down");
    });
  });
});
