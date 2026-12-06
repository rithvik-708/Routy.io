import { describe, expect, it } from "vitest";
import { ChunkSerializer, toChatCompletion } from "../../src/api/serializers/openai.js";
import { SseParser } from "../../src/core/streaming/stream-parser.js";

describe("SseParser", () => {
  it("parses events split at arbitrary boundaries", () => {
    const p = new SseParser();
    const input = 'data: {"a":1}\n\ndata: {"b":2}\r\n\r\n: keep-alive\n\ndata: [DONE]\n\n';
    const events = [];
    for (const ch of input) events.push(...p.push(ch));
    events.push(...p.end());
    expect(events.map((e) => e.data)).toEqual(['{"a":1}', '{"b":2}', "[DONE]"]);
  });

  it("joins multi-line data and reads event names", () => {
    const p = new SseParser();
    const events = p.push("event: error\ndata: line1\ndata: line2\n\n");
    expect(events).toEqual([{ event: "error", data: "line1\nline2" }]);
  });

  it("flushes a trailing event without blank line", () => {
    const p = new SseParser();
    expect(p.push("data: tail")).toEqual([]);
    expect(p.end()).toEqual([{ data: "tail" }]);
  });
});

describe("ChunkSerializer", () => {
  const ctx = { id: "chatcmpl-1", created: 1, model: "pub-model", includeUsage: true };

  it("emits a role chunk first, then deltas, finish and usage", () => {
    const s = new ChunkSerializer(ctx);
    const out = [
      ...s.serialize({ type: "start", upstreamStatus: 200 }),
      ...s.serialize({ type: "content_delta", choiceIndex: 0, text: "Hi" }),
      ...s.serialize({ type: "finish", choiceIndex: 0, finishReason: "stop" }),
      ...s.serialize({ type: "usage", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, source: "provider" } }),
    ] as any[];
    expect(out[0].choices[0].delta).toEqual({ role: "assistant", content: "" });
    expect(out[1].choices[0].delta).toEqual({ content: "Hi" });
    expect(out[2].choices[0].finish_reason).toBe("stop");
    expect(out[3]).toMatchObject({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } });
    for (const c of out) expect(c).toMatchObject({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "pub-model" });
  });

  it("serializes tool-call deltas in OpenAI shape", () => {
    const s = new ChunkSerializer(ctx);
    s.serialize({ type: "start", upstreamStatus: 200 });
    const [first] = s.serialize({ type: "tool_call_delta", choiceIndex: 0, index: 0, id: "c1", name: "f", argumentsDelta: "" }) as any[];
    const [next] = s.serialize({ type: "tool_call_delta", choiceIndex: 0, index: 0, argumentsDelta: '{"a"' }) as any[];
    expect(first.choices[0].delta.tool_calls).toEqual([{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "" } }]);
    expect(next.choices[0].delta.tool_calls).toEqual([{ index: 0, function: { arguments: '{"a"' } }]);
  });

  it("omits usage when not requested or unavailable", () => {
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3, source: "provider" as const };
    expect(new ChunkSerializer({ ...ctx, includeUsage: false }).serialize({ type: "usage", usage })).toEqual([]);
    expect(
      new ChunkSerializer(ctx).serialize({
        type: "usage",
        usage: { inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" },
      }),
    ).toEqual([]);
  });
});

describe("toChatCompletion", () => {
  it("returns usage null (not zeros) when the provider reported none", () => {
    const body = toChatCompletion(
      {
        providerModelId: "up",
        upstreamStatus: 200,
        usage: { inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" },
        choices: [{ index: 0, finishReason: "stop", message: { role: "assistant", content: "x" } }],
      },
      { id: "chatcmpl-1", created: 1, model: "pub" },
    );
    expect(body.usage).toBeNull();
    expect(body.model).toBe("pub");
    expect(body.object).toBe("chat.completion");
  });
});
