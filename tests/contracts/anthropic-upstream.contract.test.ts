import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ModelConfigInput } from "../../src/core/models/model.types.js";
import { AnthropicProvider } from "../../src/core/providers/anthropic.provider.js";
import { anthropicError, anthropicMessage, anthropicTextStream, anthropicToolStream, sendAnthropicSse } from "../helpers/mock-anthropic.js";
import { sendJson, startMockUpstream, type MockUpstream } from "../helpers/mock-upstream.js";
import { settled, startTestApp, TEST_KEY, TEST_MODELS, type TestApp } from "../helpers/test-app.js";

// #135: the official SDKs through Routy to a native Anthropic upstream (a mock of api.anthropic.com).

const UPSTREAM_KEY = "sk-ant-upstream-key-zzz";
const caps = { streaming: true, toolCalling: true, jsonMode: true };
const CLAUDE: ModelConfigInput = {
  id: "claude-test",
  providerId: "anthropic-up",
  providerModelId: "claude-haiku-test",
  capabilities: caps,
  pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 5, cacheReadPerMillionTokens: 0.1, cacheWritePerMillionTokens: 1.25, currency: "USD", version: "t", source: "test" },
};

describe("native Anthropic upstream through Routy (#135)", () => {
  let upstream: MockUpstream;
  let app: TestApp;
  let anthropic: Anthropic;
  let openai: OpenAI;

  beforeAll(async () => {
    upstream = await startMockUpstream();
    app = await startTestApp({
      upstreamUrl: "http://127.0.0.1:9", // nvidia-nim / openai: unused here
      models: [...TEST_MODELS, CLAUDE],
      extraProviders: [new AnthropicProvider({ id: "anthropic-up", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, timeoutMs: 2_000 })],
    });
    anthropic = new Anthropic({ baseURL: app.baseUrl, apiKey: TEST_KEY, maxRetries: 0 });
    openai = new OpenAI({ baseURL: `${app.baseUrl}/v1`, apiKey: TEST_KEY, maxRetries: 0 });
  });
  afterAll(async () => {
    await app?.close();
    await upstream?.close();
  });
  afterEach(() => {
    upstream.requests.length = 0;
    app.memory!.records.length = 0;
  });

  const tools: Anthropic.Tool[] = [{ name: "get_weather", description: "Weather for a city", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }];

  it("create: Messages wire format upstream, cache usage kept in both directions", async () => {
    upstream.setHandlers((_r, res) =>
      sendJson(res, 200, anthropicMessage({ text: "Canberra", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } })),
    );
    const m = await anthropic.messages.create({ model: "claude-test", max_tokens: 50, system: "Be brief.", messages: [{ role: "user", content: "Capital of Australia?" }] });
    expect(m.content).toEqual([{ type: "text", text: "Canberra" }]);
    expect(m.stop_reason).toBe("end_turn");
    // Anthropic semantics back to the client: input_tokens excludes cache reads and writes.
    expect(m.usage).toMatchObject({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 });

    const up = upstream.requests[0]!;
    expect(up.url).toBe("/v1/messages");
    expect(up.headers["x-api-key"]).toBe(UPSTREAM_KEY);
    expect(up.headers["anthropic-version"]).toBe("2023-06-01");
    expect(up.headers["authorization"]).toBeUndefined();
    expect(up.body).toMatchObject({ model: "claude-haiku-test", max_tokens: 50, system: "Be brief.", messages: [{ role: "user", content: [{ type: "text", text: "Capital of Australia?" }] }] });
    expect(up.body.stream).toBeUndefined();

    await settled(app);
    // Routy semantics in telemetry: inputTokens includes cache reads and writes.
    expect(app.memory!.records[0]).toMatchObject({ status: "success", usage: { inputTokens: 1210, outputTokens: 5, cachedInputTokens: 1000, cacheWriteInputTokens: 200 } });
  });

  it("a tool-use round trip", async () => {
    upstream.setHandlers((_r, res) => sendJson(res, 200, anthropicMessage({ toolUse: { id: "toolu_1", name: "get_weather", input: { city: "Oslo" } } })));
    const first = await anthropic.messages.create({ model: "claude-test", max_tokens: 100, tools, messages: [{ role: "user", content: "Weather in Oslo?" }] });
    expect(first.stop_reason).toBe("tool_use");
    const use = first.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")!;
    expect(use).toMatchObject({ name: "get_weather", input: { city: "Oslo" } });
    expect(upstream.requests[0]!.body.tools).toEqual([{ name: "get_weather", description: "Weather for a city", input_schema: tools[0]!.input_schema }]);

    upstream.setHandlers((_r, res) => sendJson(res, 200, anthropicMessage({ text: "It is sunny in Oslo." })));
    const second = await anthropic.messages.create({
      model: "claude-test",
      max_tokens: 100,
      tools,
      messages: [
        { role: "user", content: "Weather in Oslo?" },
        { role: "assistant", content: first.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "sunny" }] },
      ],
    });
    expect(second.content).toEqual([{ type: "text", text: "It is sunny in Oslo." }]);
    expect(upstream.requests[1]!.body.messages.slice(-2)).toEqual([
      { role: "assistant", content: [{ type: "tool_use", id: use.id, name: "get_weather", input: { city: "Oslo" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "sunny" }] },
    ]);
  });

  it("stream: text events, final message and usage", async () => {
    upstream.setHandlers((_r, res) => sendAnthropicSse(res, anthropicTextStream(["Hel", "lo"], { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 40 })));
    const stream = anthropic.messages.stream({ model: "claude-test", max_tokens: 50, messages: [{ role: "user", content: "hi" }] });
    let text = "";
    stream.on("text", (t) => (text += t));
    const final = await stream.finalMessage();
    expect(text).toBe("Hello");
    expect(final.content[0]).toMatchObject({ type: "text", text: "Hello" });
    expect(final.stop_reason).toBe("end_turn");
    expect(final.usage.output_tokens).toBe(2);
    expect(upstream.requests[0]!.body.stream).toBe(true);
    await settled(app);
    expect(app.memory!.records[0]).toMatchObject({ streaming: true, status: "success", usage: { inputTokens: 43, outputTokens: 2, cachedInputTokens: 40 } });
  });

  it("stream: tool use assembled from input_json_delta events", async () => {
    upstream.setHandlers((_r, res) => sendAnthropicSse(res, anthropicToolStream()));
    const final = await anthropic.messages.stream({ model: "claude-test", max_tokens: 50, tools, messages: [{ role: "user", content: "Weather?" }] }).finalMessage();
    expect(final.stop_reason).toBe("tool_use");
    expect(final.content).toEqual([
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "toolu_w", name: "get_weather", input: { city: "Oslo" } },
    ]);
  });

  it("the OpenAI SDK reaches the same Anthropic upstream (streamed tool call)", async () => {
    upstream.setHandlers((_r, res) => sendAnthropicSse(res, anthropicToolStream()));
    const stream = await openai.chat.completions.create({
      model: "claude-test",
      stream: true,
      messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Weather?" }],
      tools: [{ type: "function", function: { name: "get_weather", parameters: tools[0]!.input_schema as Record<string, unknown> } }],
      tool_choice: "required",
    });
    let content = "";
    let args = "";
    let finish: string | null = null;
    for await (const c of stream) {
      const ch = c.choices[0];
      content += ch?.delta.content ?? "";
      args += ch?.delta.tool_calls?.[0]?.function?.arguments ?? "";
      finish = ch?.finish_reason ?? finish;
    }
    expect(content).toBe("Checking.");
    expect(JSON.parse(args)).toEqual({ city: "Oslo" });
    expect(finish).toBe("tool_calls");
    expect(upstream.requests[0]!.body).toMatchObject({ system: "Be brief.", tool_choice: { type: "any" }, max_tokens: 4096 });
  });

  it("a streamed zero-argument tool call ends with arguments {} (OpenAI SDK)", async () => {
    upstream.setHandlers((_r, res) =>
      sendAnthropicSse(res, [
        { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_n", name: "now", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      ]),
    );
    const stream = await openai.chat.completions.create({ model: "claude-test", stream: true, messages: [{ role: "user", content: "time?" }], tools: [{ type: "function", function: { name: "now", parameters: { type: "object", properties: {} } } }] });
    let args = "";
    for await (const c of stream) args += c.choices[0]?.delta.tool_calls?.[0]?.function?.arguments ?? "";
    expect(args).toBe("{}");
  });

  describe("errors", () => {
    it("upstream 400 surfaces as a BadRequestError with Anthropic's message", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 400, anthropicError("invalid_request_error", "prompt is too long: 300000 tokens > 200000 maximum")));
      const err = await anthropic.messages.create({ model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Anthropic.BadRequestError);
      expect(String((err as Error).message)).toContain("prompt is too long");
    });

    it("upstream 429 surfaces as a RateLimitError with Retry-After", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 429, anthropicError("rate_limit_error", "slow down"), { "retry-after": "7" }));
      const err = await anthropic.messages.create({ model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Anthropic.RateLimitError);
      expect((err as InstanceType<typeof Anthropic.RateLimitError>).headers?.get("retry-after")).toBe("7");
    });

    it("upstream 529 overloaded surfaces as a server error, without leaking the key", async () => {
      upstream.setHandlers((_r, res) => sendJson(res, 529, anthropicError("overloaded_error", "Overloaded")));
      const err = await anthropic.messages.create({ model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Anthropic.APIError);
      expect((err as InstanceType<typeof Anthropic.APIError>).status).toBeGreaterThanOrEqual(500);
      expect(JSON.stringify((err as InstanceType<typeof Anthropic.APIError>).error)).not.toContain(UPSTREAM_KEY);
    });

    it("an error event before the first token fails the request before it is committed", async () => {
      upstream.setHandlers((_r, res) =>
        sendAnthropicSse(res, [
          { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 3, output_tokens: 1 } } },
          { type: "ping" },
          anthropicError("overloaded_error", "Overloaded"),
        ]),
      );
      const err = await anthropic.messages
        .stream({ model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] })
        .finalMessage()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Anthropic.APIError);
      expect((err as InstanceType<typeof Anthropic.APIError>).status).toBeGreaterThanOrEqual(500);
    });

    it("a stream cut off before message_stop is an error, not a silent success", async () => {
      upstream.setHandlers((_r, res) => sendAnthropicSse(res, anthropicTextStream(["Hel"]).slice(0, 4)));
      await expect(anthropic.messages.stream({ model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "x" }] }).finalMessage()).rejects.toBeInstanceOf(Error);
      await settled(app);
      expect(app.memory!.records[0]!.status).not.toBe("success");
    });
  });
});
