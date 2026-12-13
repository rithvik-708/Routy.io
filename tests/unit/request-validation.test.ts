import { describe, expect, it } from "vitest";
import {
  parseChatCompletionRequest,
  toModelParameters,
  toNormalizedMessages,
} from "../../src/api/schemas/chat-completion.schema.js";
import { RoutyError } from "../../src/utils/errors.js";

const valid = { model: "m", messages: [{ role: "user", content: "hi" }] };

function expectError(body: unknown, code: string, param?: string) {
  try {
    parseChatCompletionRequest(body);
  } catch (err) {
    expect(err).toBeInstanceOf(RoutyError);
    const e = err as RoutyError;
    expect(e.code).toBe(code);
    expect(e.status).toBe(400);
    if (param !== undefined) expect(e.param).toBe(param);
    return e;
  }
  throw new Error("expected validation error");
}

describe("chat completion request validation", () => {
  it("accepts a minimal request", () => {
    expect(parseChatCompletionRequest(valid).model).toBe("m");
  });

  it("accepts every supported parameter", () => {
    const req = parseChatCompletionRequest({
      ...valid,
      temperature: 0.7,
      top_p: 0.9,
      max_completion_tokens: 100,
      stop: ["\n\n"],
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: "function", function: { name: "f", parameters: { type: "object" } } }],
      tool_choice: { type: "function", function: { name: "f" } },
      parallel_tool_calls: false,
      response_format: { type: "json_object" },
      frequency_penalty: 0.5,
      presence_penalty: -0.5,
      seed: 42,
      user: "u1",
      n: 1,
    });
    expect(toModelParameters(req)).toEqual({
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 100,
      stop: ["\n\n"],
      frequencyPenalty: 0.5,
      presencePenalty: -0.5,
      seed: 42,
      parallelToolCalls: false,
      responseFormat: { type: "json_object" },
    });
  });

  it("rejects non-object bodies and missing fields", () => {
    expectError(null, "invalid_request");
    expectError([], "invalid_request");
    expectError({ messages: valid.messages }, "invalid_request", "model");
    expectError({ model: "m", messages: [] }, "invalid_request", "messages");
  });

  it("rejects out-of-range values", () => {
    expectError({ ...valid, temperature: 3 }, "invalid_request", "temperature");
    expectError({ ...valid, max_tokens: 0 }, "invalid_request", "max_tokens");
    expectError({ ...valid, stop: ["a", "b", "c", "d", "e"] }, "invalid_request", "stop");
  });

  it("rejects unknown parameters explicitly", () => {
    const e = expectError({ ...valid, frobnicate: true }, "unsupported_parameter", "frobnicate");
    expect(e.message).toContain("frobnicate");
  });

  it("rejects known-unsupported parameters but tolerates neutral values", () => {
    expectError({ ...valid, logprobs: true }, "unsupported_parameter", "logprobs");
    expectError({ ...valid, logit_bias: { "50256": -100 } }, "unsupported_parameter", "logit_bias");
    expectError({ ...valid, functions: [] }, "unsupported_parameter", "functions");
    expectError({ ...valid, n: 2 }, "unsupported_parameter", "n");
    expect(() => parseChatCompletionRequest({ ...valid, logprobs: false, store: false, logit_bias: {}, modalities: ["text"] })).not.toThrow();
  });

  it("accepts reasoning_effort without forwarding it (R-55)", () => {
    for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", null]) {
      const req = parseChatCompletionRequest({ ...valid, reasoning_effort: effort });
      expect(toModelParameters(req)).toEqual({});
    }
    expectError({ ...valid, reasoning_effort: "extreme" }, "invalid_request", "reasoning_effort");
  });

  it("maps max_tokens and rejects conflicting limits", () => {
    expect(toModelParameters(parseChatCompletionRequest({ ...valid, max_tokens: 50 })).maxTokens).toBe(50);
    expectError({ ...valid, max_tokens: 50, max_completion_tokens: 60 }, "invalid_request", "max_tokens");
  });

  it("normalizes a single stop string to an array", () => {
    expect(toModelParameters(parseChatCompletionRequest({ ...valid, stop: "END" })).stop).toEqual(["END"]);
  });

  it("validates tool_choice against tools", () => {
    expectError({ ...valid, tool_choice: "required" }, "invalid_request", "tool_choice");
    expectError(
      {
        ...valid,
        tools: [{ type: "function", function: { name: "a" } }],
        tool_choice: { type: "function", function: { name: "b" } },
      },
      "invalid_request",
      "tool_choice",
    );
  });

  it("requires tool results to reference earlier tool calls", () => {
    expectError(
      { model: "m", messages: [{ role: "user", content: "x" }, { role: "tool", tool_call_id: "nope", content: "r" }] },
      "invalid_request",
      "messages.1.tool_call_id",
    );
  });

  it("requires assistant messages to carry content or tool calls", () => {
    expectError({ model: "m", messages: [{ role: "assistant", content: null }] }, "invalid_request");
  });

  it("normalizes developer/system/assistant/tool messages", () => {
    const req = parseChatCompletionRequest({
      model: "m",
      messages: [
        { role: "developer", content: "rules" },
        { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:x" } }] },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    });
    expect(toNormalizedMessages(req)).toEqual([
      { role: "system", content: "rules" },
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", imageUrl: { url: "data:x" } }] },
      { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", toolCallId: "c1", content: "ok" },
    ]);
  });
});
