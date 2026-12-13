import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chunk, completion, sendJson, sendSse, startMockUpstream, toolCallStream, usageChunk, type MockUpstream } from "../helpers/mock-upstream.js";
import { startTestApp, TEST_KEY, type TestApp } from "../helpers/test-app.js";

// R-37 acceptance: the official SDKs work against Routy with only the base URL and key changed.

describe("official SDKs against Routy (R-37)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  let openai: OpenAI;
  let anthropic: Anthropic;

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({ upstreamUrl: upstream.url, routing: { safeDefaultModel: "nim-test", models: { "nim-test": { tier: "small" }, "oai-test": { tier: "large" } } } });
    openai = new OpenAI({ baseURL: `${app.baseUrl}/v1`, apiKey: TEST_KEY, maxRetries: 0 });
    anthropic = new Anthropic({ baseURL: app.baseUrl, apiKey: TEST_KEY, maxRetries: 0 });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });
  afterEach(() => {
    upstream.requests.length = 0;
  });

  const weatherStream = () => [
    chunk({ role: "assistant", content: null }),
    chunk({ tool_calls: [{ index: 0, id: "call_w", type: "function", function: { name: "get_weather", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"Oslo"}' } }] }),
    chunk({}, "tool_calls"),
    usageChunk(30, 10),
    "[DONE]",
  ];

  describe("openai: client.responses", () => {
    const tools: OpenAI.Responses.FunctionTool[] = [{ type: "function", name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }, strict: false }];

    it("create (non-streaming) with model auto", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Canberra" })));
      const r = await openai.responses.create({ model: "auto", instructions: "Be brief.", input: "Capital of Australia?" });
      expect(r.status).toBe("completed");
      expect(r.output_text).toBe("Canberra");
    });

    it("a multi-turn function-calling round trip", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Oslo"}' }] })));
      const first = await openai.responses.create({ model: "nim-test", input: "Weather in Oslo?", tools, store: false });
      const call = first.output.find((o): o is OpenAI.Responses.ResponseFunctionToolCall => o.type === "function_call")!;
      expect(call).toMatchObject({ name: "get_weather", call_id: "call_1", arguments: '{"city":"Oslo"}' });

      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "It is sunny in Oslo." })));
      const second = await openai.responses.create({
        model: "nim-test",
        tools,
        store: false,
        input: [{ role: "user", content: "Weather in Oslo?" }, ...first.output, { type: "function_call_output", call_id: call.call_id, output: "sunny" }] as OpenAI.Responses.ResponseInput,
      });
      expect(second.output_text).toBe("It is sunny in Oslo.");
      expect(upstream.requests[1]!.body.messages.slice(-2)).toEqual([
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
      ]);
    });

    it("streaming: text deltas and the final response", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "Hel" }), chunk({ content: "lo" }), chunk({}, "stop"), usageChunk(3, 2), "[DONE]"]));
      const stream = openai.responses.stream({ model: "nim-test", input: "hi" });
      let text = "";
      stream.on("response.output_text.delta", (e) => (text += e.delta));
      const final = await stream.finalResponse();
      expect(text).toBe("Hello");
      expect(final.output_text).toBe("Hello");
      expect(final.usage).toMatchObject({ input_tokens: 3, output_tokens: 2 });
    });

    it("streaming: a function call's arguments arrive as deltas", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, weatherStream()));
      const stream = await openai.responses.create({ model: "nim-test", input: "Weather?", tools, stream: true });
      let args = "";
      let done: OpenAI.Responses.ResponseCompletedEvent | undefined;
      for await (const e of stream) {
        if (e.type === "response.function_call_arguments.delta") args += e.delta;
        if (e.type === "response.completed") done = e;
      }
      expect(args).toBe('{"city":"Oslo"}');
      expect(done!.response.output[0]).toMatchObject({ type: "function_call", name: "get_weather", call_id: "call_w" });
    });

    it("errors surface as OpenAI SDK errors", async () => {
      await expect(openai.responses.create({ model: "nim-test", input: "x", previous_response_id: "resp_1" })).rejects.toMatchObject({ status: 400, code: "unsupported_parameter" });
    });
  });

  describe("anthropic: client.messages", () => {
    const tools: Anthropic.Tool[] = [{ name: "get_weather", description: "Weather for a city", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }];

    it("create (non-streaming) with model auto", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "Canberra", usage: { prompt_tokens: 12, completion_tokens: 2 } })));
      const m = await anthropic.messages.create({ model: "auto", max_tokens: 50, system: "Be brief.", messages: [{ role: "user", content: "Capital of Australia?" }] });
      expect(m.content).toEqual([{ type: "text", text: "Canberra" }]);
      expect(m.stop_reason).toBe("end_turn");
      expect(m.usage).toMatchObject({ input_tokens: 12, output_tokens: 2 });
    });

    it("a multi-turn tool-use round trip", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: null, toolCalls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Oslo"}' }] })));
      const first = await anthropic.messages.create({ model: "nim-test", max_tokens: 100, tools, messages: [{ role: "user", content: "Weather in Oslo?" }] });
      expect(first.stop_reason).toBe("tool_use");
      const use = first.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")!;
      expect(use.input).toEqual({ city: "Oslo" });

      upstream.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "It is sunny in Oslo." })));
      const second = await anthropic.messages.create({
        model: "nim-test",
        max_tokens: 100,
        tools,
        messages: [
          { role: "user", content: "Weather in Oslo?" },
          { role: "assistant", content: first.content },
          { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "sunny" }] },
        ],
      });
      expect(second.content).toEqual([{ type: "text", text: "It is sunny in Oslo." }]);
    });

    it("stream: text events and the final message", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, [chunk({ role: "assistant", content: "" }), chunk({ content: "Hel" }), chunk({ content: "lo" }), chunk({}, "stop"), usageChunk(3, 2), "[DONE]"]));
      const stream = anthropic.messages.stream({ model: "nim-test", max_tokens: 50, messages: [{ role: "user", content: "hi" }] });
      let text = "";
      stream.on("text", (t) => (text += t));
      const final = await stream.finalMessage();
      expect(text).toBe("Hello");
      expect(final.content[0]).toMatchObject({ type: "text", text: "Hello" });
      expect(final.stop_reason).toBe("end_turn");
      expect(final.usage.output_tokens).toBe(2);
    });

    it("stream: tool use is assembled from input_json_delta events", async () => {
      upstream.setHandlers((_r, res) => sendSse(res, weatherStream()));
      const final = await anthropic.messages.stream({ model: "nim-test", max_tokens: 50, tools, messages: [{ role: "user", content: "Weather?" }] }).finalMessage();
      expect(final.stop_reason).toBe("tool_use");
      expect(final.content).toEqual([{ type: "tool_use", id: "call_w", name: "get_weather", input: { city: "Oslo" } }]);
    });

    it("countTokens returns an estimate", async () => {
      const r = await anthropic.messages.countTokens({ model: "nim-test", messages: [{ role: "user", content: "hello world" }] });
      expect(r.input_tokens).toBeGreaterThan(0);
    });

    it("errors surface as Anthropic SDK errors", async () => {
      const bad = new Anthropic({ baseURL: app.baseUrl, apiKey: "wrong-key", maxRetries: 0 });
      await expect(bad.messages.create({ model: "nim-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] })).rejects.toBeInstanceOf(Anthropic.AuthenticationError);
      await expect(anthropic.messages.create({ model: "nope", max_tokens: 5, messages: [{ role: "user", content: "x" }] })).rejects.toBeInstanceOf(Anthropic.NotFoundError);
    });
  });
});
