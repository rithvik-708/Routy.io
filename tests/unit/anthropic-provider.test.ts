import { describe, expect, it } from "vitest";
import { loadEnv } from "../../src/config/env.js";
import { providerEntrySchema } from "../../src/config/providers.js";
import { AnthropicProvider, anthropicFinishReason, toAnthropicMessages } from "../../src/core/providers/anthropic.provider.js";
import { createProviderRegistry } from "../../src/core/providers/provider-registry.js";

describe("toAnthropicMessages (#135)", () => {
  it("lifts system messages, merges tool results into one user turn and keeps roles alternating", () => {
    const out = toAnthropicMessages([
      { role: "system", content: "A" },
      { role: "system", content: [{ type: "text", text: "B" }] },
      { role: "user", content: "hi" },
      { role: "assistant", content: null, toolCalls: [
        { id: "t1", type: "function", function: { name: "f", arguments: '{"x":1}' } },
        { id: "t2", type: "function", function: { name: "g", arguments: "" } },
      ] },
      { role: "tool", toolCallId: "t1", content: "one" },
      { role: "tool", toolCallId: "t2", content: "two" },
      { role: "user", content: "and?" },
    ]);
    expect(out.system).toBe("A\n\nB");
    expect(out.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(out.messages[1]!.content).toEqual([
      { type: "tool_use", id: "t1", name: "f", input: { x: 1 } },
      { type: "tool_use", id: "t2", name: "g", input: {} },
    ]);
    expect(out.messages[2]!.content).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "two" },
      { type: "text", text: "and?" },
    ]);
  });

  it("maps data: and https: images to base64 and url sources", () => {
    const out = toAnthropicMessages([{ role: "user", content: [
      { type: "image_url", imageUrl: { url: "data:image/png;base64,AAAA" } },
      { type: "image_url", imageUrl: { url: "https://example.com/a.png" } },
    ] }]);
    expect(out.messages[0]!.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
    ]);
  });

  it("keeps unparseable tool arguments instead of dropping them", () => {
    const out = toAnthropicMessages([{ role: "assistant", content: "x", toolCalls: [{ id: "t", type: "function", function: { name: "f", arguments: "{bad" } }] }]);
    expect(out.messages[0]!.content[1]).toEqual({ type: "tool_use", id: "t", name: "f", input: { arguments: "{bad" } });
  });
});

describe("AnthropicProvider.buildBody (#135)", () => {
  const p = new AnthropicProvider({ id: "a", baseUrl: "https://api.anthropic.com/v1/", apiKey: "k", timeoutMs: 1000 });
  const tools = [{ type: "function" as const, function: { name: "f", parameters: { type: "object" } } }];

  it("defaults max_tokens, renames stop, maps tool_choice and parallel_tool_calls, drops unsupported params", () => {
    const body = p.buildBody(
      { providerModelId: "claude", messages: [{ role: "user", content: "hi" }], params: { stop: ["END"], seed: 1, frequencyPenalty: 1, parallelToolCalls: false }, tools, toolChoice: { type: "function", function: { name: "f" } }, user: "u1" },
      true,
    );
    expect(body).toMatchObject({ max_tokens: 4096, stop_sequences: ["END"], tool_choice: { type: "tool", name: "f", disable_parallel_tool_use: true }, metadata: { user_id: "u1" }, stream: true });
    expect(body).not.toHaveProperty("seed");
    expect(body).not.toHaveProperty("frequency_penalty");
    expect(body).not.toHaveProperty("stop");
  });

  it("clamps temperature to 1 and never sends temperature with top_p", () => {
    const b = (params: Record<string, number>) => p.buildBody({ providerModelId: "c", messages: [{ role: "user", content: "x" }], params }, false);
    expect(b({ temperature: 1.5, topP: 0.9 })).toMatchObject({ temperature: 1 });
    expect(b({ temperature: 1.5, topP: 0.9 })).not.toHaveProperty("top_p");
    expect(b({ topP: 0.9 })).toMatchObject({ top_p: 0.9 });
  });

  it("drops empty text blocks and normalizes image/jpg", () => {
    const out = toAnthropicMessages([
      { role: "user", content: [{ type: "text", text: " " }, { type: "image_url", imageUrl: { url: "data:image/jpg;base64,AA" } }] },
      { role: "assistant", content: "  ", toolCalls: [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }] },
    ]);
    expect(out.messages[0]!.content).toEqual([{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AA" } }]);
    expect(out.messages[1]!.content).toEqual([{ type: "tool_use", id: "t", name: "f", input: {} }]);
  });

  it("tool_choice none / auto / required", () => {
    const tc = (toolChoice: "none" | "auto" | "required") => p.buildBody({ providerModelId: "c", messages: [], params: {}, tools, toolChoice }, false)["tool_choice"];
    expect(tc("none")).toEqual({ type: "none" });
    expect(tc("auto")).toEqual({ type: "auto" });
    expect(tc("required")).toEqual({ type: "any" });
  });

  it("finish reasons", () => {
    expect(anthropicFinishReason("end_turn")).toBe("stop");
    expect(anthropicFinishReason("stop_sequence")).toBe("stop");
    expect(anthropicFinishReason("max_tokens")).toBe("length");
    expect(anthropicFinishReason("tool_use")).toBe("tool_calls");
    expect(anthropicFinishReason("refusal")).toBe("content_filter");
    expect(anthropicFinishReason("pause_turn")).toBe("unknown");
  });
});

describe("providers file kind: anthropic (#135)", () => {
  it("builds an AnthropicProvider; openai-compatible stays the default", () => {
    const env = loadEnv({ ROUTY_API_KEY: "k".repeat(32), TELEMETRY_SINK: "log" });
    const entries = [
      providerEntrySchema.parse({ id: "anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKeyEnv: "TEST_ANTHROPIC_KEY" }),
      providerEntrySchema.parse({ id: "other", baseUrl: "https://x.example/v1", apiKeyEnv: "TEST_OTHER_KEY" }),
    ];
    const { registry } = createProviderRegistry(env, entries, { TEST_ANTHROPIC_KEY: "a", TEST_OTHER_KEY: "b" });
    expect(registry.get("anthropic")).toBeInstanceOf(AnthropicProvider);
    expect(registry.get("anthropic")!.kind).toBe("anthropic");
    expect(registry.get("other")!.kind).toBe("openai-compatible");
  });
});
