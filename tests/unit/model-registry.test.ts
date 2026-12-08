import { describe, expect, it } from "vitest";
import { loadModelsFile } from "../../src/config/models.js";
import { ModelRegistry } from "../../src/core/models/model-registry.js";
import type { ModelConfigInput } from "../../src/core/models/model.types.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { RoutyError } from "../../src/utils/errors.js";

const caps = { streaming: true, toolCalling: true, jsonMode: false };
const models: ModelConfigInput[] = [
  { id: "fast", aliases: ["quick"], providerId: "nvidia-nim", providerModelId: "meta/llama", capabilities: caps },
  { id: "off", providerId: "nvidia-nim", providerModelId: "x", capabilities: caps, enabled: false },
  { id: "gpt", providerId: "openai", providerModelId: "gpt-x", capabilities: caps },
];

const registry = () => new ModelRegistry(models, (p) => p === "nvidia-nim");

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as RoutyError).code;
  }
  return "no error";
}

describe("ModelRegistry", () => {
  it("resolves public ids and aliases to upstream ids", () => {
    const r = registry();
    expect(r.resolve("fast").config.providerModelId).toBe("meta/llama");
    const viaAlias = r.resolve("quick");
    expect(viaAlias.config.id).toBe("fast");
    expect(viaAlias.requested).toBe("quick");
  });

  it("does not resolve upstream model ids directly", () => {
    expect(codeOf(() => registry().resolve("meta/llama"))).toBe("model_not_found");
  });

  it("rejects unknown, disabled and provider-less models with distinct errors", () => {
    const r = registry();
    expect(codeOf(() => r.resolve("nope"))).toBe("model_not_found");
    expect(codeOf(() => r.resolve("off"))).toBe("model_disabled");
    expect(codeOf(() => r.resolve("gpt"))).toBe("model_unavailable");
  });

  it("lists only servable models", () => {
    expect(registry().listServable().map((m) => m.id)).toEqual(["fast"]);
  });

  it("defaults pricing to unknown (null)", () => {
    expect(registry().find("fast")!.pricing).toBeNull();
  });

  it("rejects duplicate ids and alias collisions", () => {
    expect(() => new ModelRegistry([models[0]!, models[0]!], () => true)).toThrow(/Duplicate/);
    expect(
      () => new ModelRegistry([models[0]!, { ...models[2]!, aliases: ["fast"] }], () => true),
    ).toThrow(/collides/);
  });

  it("validates configuration shape", () => {
    expect(() => new ModelRegistry([{ ...models[0]!, pricing: { inputPerMillionTokens: 1 } as never }], () => true)).toThrow();
  });
});

describe("ProviderRegistry", () => {
  it("resolves registered providers and rejects duplicates", () => {
    const fake = { id: "p1", kind: "fake", generate: async () => ({}) as never, stream: async function* () {} };
    const r = new ProviderRegistry().register(fake);
    expect(r.get("p1")).toBe(fake);
    expect(r.has("p2")).toBe(false);
    expect(() => r.register(fake)).toThrow(/already registered/);
  });
});

// Issue #3 (R-03): per-model upstream timeouts.
describe("per-model timeouts", () => {
  const base = { id: "m", providerId: "nvidia-nim", providerModelId: "x", capabilities: caps };

  it("accepts first-byte, idle and total limits and keeps them on the model", () => {
    const r = new ModelRegistry([{ ...base, timeouts: { firstByteMs: 120_000, idleMs: 30_000, totalMs: 300_000 } }], () => true);
    expect(r.resolve("m").config.timeouts).toEqual({ firstByteMs: 120_000, idleMs: 30_000, totalMs: 300_000 });
  });

  it("leaves timeouts undefined when not configured", () => {
    expect(new ModelRegistry([base], () => true).resolve("m").config.timeouts).toBeUndefined();
  });

  it.each([
    ["below 1 s", { firstByteMs: 999 }],
    ["above 900 s", { idleMs: 900_001 }],
    ["not an integer", { totalMs: 1_500.5 }],
    ["unknown key", { connectMs: 5_000 }],
  ])("rejects a limit %s", (_name, timeouts) => {
    expect(() => new ModelRegistry([{ ...base, timeouts } as ModelConfigInput], () => true)).toThrow();
  });

  it("ships 120 s first-byte limits for nemotron-ultra and minimax, and the default for the rest", () => {
    const shipped = loadModelsFile("config/models.json");
    const limits = Object.fromEntries(shipped.map((m) => [m.id, m.timeouts?.firstByteMs ?? null]));
    expect(limits).toMatchObject({
      "nim-nemotron-ultra": 120_000,
      "nim-minimax-m3.1-flash": 120_000,
      "nim-laguna-xs": null,
      "nim-nemotron-lightning": null,
    });
  });
});
