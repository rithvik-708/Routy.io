import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type RoutyApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import { loadProvidersFile } from "../../src/config/providers.js";
import { createProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { createLoggerOptions } from "../../src/observability/logger.js";
import { InMemoryTelemetrySink } from "../../src/observability/telemetry.service.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../helpers/mock-upstream.js";

const ROUTY_KEY = "routy-multi-provider-test-key";
const KEY_A = "sk-deepinfra-secret-AAAAAAAAAAAA";
const KEY_B = "together-secret-BBBBBBBBBBBB";
const caps = { streaming: true, toolCalling: true, jsonMode: true };

function writeProvidersFile(a: string, b: string): string {
  const dir = mkdtempSync(join(tmpdir(), "routy-providers-"));
  const path = join(dir, "providers.json");
  writeFileSync(
    path,
    JSON.stringify({
      providers: [
        { id: "deepinfra", baseUrl: a, apiKeyEnv: "TEST_DEEPINFRA_KEY", limits: { requestsPerMinute: 0, maxConcurrent: 4 } },
        { id: "together", baseUrl: b, apiKeyEnv: "TEST_TOGETHER_KEY", maxTokensField: "max_tokens" },
        { id: "unkeyed", baseUrl: b, apiKeyEnv: "TEST_UNSET_KEY" },
      ],
    }),
  );
  return path;
}

describe("several upstream providers (PROVIDERS_CONFIG_PATH, #130)", () => {
  let a: MockUpstream;
  let b: MockUpstream;
  let routy: RoutyApp;
  let base: string;
  const logLines: string[] = [];

  beforeAll(async () => {
    a = await startMockUpstream();
    b = await startMockUpstream();
    a.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "from A" })));
    b.setHandlers((_r, res) => sendJson(res, 200, completion({ content: "from B" })));
    const env = loadEnv({ ROUTY_API_KEY: ROUTY_KEY, TELEMETRY_SINK: "log", PROVIDERS_CONFIG_PATH: writeProvidersFile(a.url, b.url) });
    const entries = loadProvidersFile(env.PROVIDERS_CONFIG_PATH!);
    const { registry, skipped } = createProviderRegistry(env, entries, { TEST_DEEPINFRA_KEY: KEY_A, TEST_TOGETHER_KEY: KEY_B });
    expect(registry.ids().sort()).toEqual(["deepinfra", "together"]);
    expect(skipped).toEqual([{ id: "unkeyed", apiKeyEnv: "TEST_UNSET_KEY" }]);
    const sink = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(String(chunk));
        cb();
      },
    });
    routy = await buildApp({
      logger: pino(createLoggerOptions({ level: "trace", pretty: false }), sink),
      routyApiKey: ROUTY_KEY,
      providers: registry,
      models: [
        { id: "llama-a", providerId: "deepinfra", providerModelId: "meta-llama/a", capabilities: caps },
        { id: "qwen-b", providerId: "together", providerModelId: "Qwen/b", capabilities: caps },
      ],
      telemetrySink: new InMemoryTelemetrySink(),
      maxRetries: 0,
      retryBaseDelayMs: 10,
      firstDataHoldMs: 4_000,
    });
    await routy.app.listen({ host: "127.0.0.1", port: 0 });
    const addr = routy.app.server.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await routy?.app.close();
    await a?.close();
    await b?.close();
  });

  const ask = (model: string) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ROUTY_KEY}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });

  it("sends each model to its own upstream with its own key", async () => {
    const ra = await ask("llama-a");
    const rb = await ask("qwen-b");
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(((await ra.json()) as any).choices[0].message.content).toBe("from A");
    expect(((await rb.json()) as any).choices[0].message.content).toBe("from B");
    expect(a.requests.at(-1)!.headers.authorization).toBe(`Bearer ${KEY_A}`);
    expect(a.requests.at(-1)!.body.model).toBe("meta-llama/a");
    expect(b.requests.at(-1)!.headers.authorization).toBe(`Bearer ${KEY_B}`);
    expect(b.requests.at(-1)!.body.model).toBe("Qwen/b");
    expect(b.requests.at(-1)!.body).not.toHaveProperty("max_completion_tokens");
  });

  it("never writes a key value to the logs", async () => {
    await ask("llama-a");
    const all = logLines.join("\n");
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(KEY_A);
    expect(all).not.toContain(KEY_B);
    expect(all).not.toContain(ROUTY_KEY);
  });
});

describe("providers file validation", () => {
  const write = (body: unknown) => {
    const p = join(mkdtempSync(join(tmpdir(), "routy-providers-")), "p.json");
    writeFileSync(p, JSON.stringify(body));
    return p;
  };

  it("rejects a key written into the file, without echoing it", () => {
    const p = write({ providers: [{ id: "x", baseUrl: "https://x.example/v1", apiKeyEnv: "X_KEY", apiKey: "sk-should-not-be-here-123" }] });
    expect(() => loadProvidersFile(p)).toThrow(/Unrecognized key/);
    try {
      loadProvidersFile(p);
    } catch (e) {
      expect((e as Error).message).not.toContain("sk-should-not-be-here-123");
    }
  });

  it("rejects a key value in apiKeyEnv", () => {
    const p = write({ providers: [{ id: "x", baseUrl: "https://x.example/v1", apiKeyEnv: "sk-live-abcdef" }] });
    expect(() => loadProvidersFile(p)).toThrow(/environment variable NAME/);
  });

  it("refuses Routy's own secrets as a provider key variable", () => {
    const p = write({ providers: [{ id: "x", baseUrl: "https://x.example/v1", apiKeyEnv: "ROUTY_API_KEY" }] });
    expect(() => loadProvidersFile(p)).toThrow(/Routy's own secrets/);
  });

  it("does not quote the file in a JSON error", () => {
    const p = join(mkdtempSync(join(tmpdir(), "routy-providers-")), "p.json");
    writeFileSync(p, '{"providers": [{"apiKey": "sk-pasted-secret-999"');
    expect(() => loadProvidersFile(p)).toThrow(/not valid JSON$/);
  });

  it("rejects duplicate ids", () => {
    const e = { id: "x", baseUrl: "https://x.example/v1", apiKeyEnv: "X_KEY" };
    expect(() => loadProvidersFile(write({ providers: [e, e] }))).toThrow(/duplicate provider id/);
  });
});

describe("legacy single-provider .env", () => {
  it("still boots with only OPENAI_* / NVIDIA_NIM_* variables", () => {
    const env = loadEnv({ ROUTY_API_KEY: ROUTY_KEY, TELEMETRY_SINK: "log", OPENAI_API_KEY: "sk-legacy-0000000000", NVIDIA_NIM_API_KEY: "nvapi-legacy-000000" });
    const { registry, skipped } = createProviderRegistry(env);
    expect(registry.ids().sort()).toEqual(["nvidia-nim", "openai"]);
    expect(skipped).toEqual([]);
  });

  it("a file entry with a legacy id replaces the legacy provider", () => {
    const env = loadEnv({ ROUTY_API_KEY: ROUTY_KEY, TELEMETRY_SINK: "log", OPENAI_API_KEY: "sk-legacy-0000000000" });
    const { registry } = createProviderRegistry(
      env,
      [{ id: "openai", kind: "openai-compatible", baseUrl: "https://proxy.example/v1", apiKeyEnv: "PROXY_KEY", maxTokensField: "max_tokens", supportsStreamUsage: true, rateLimitScope: "key" as const }],
      { PROXY_KEY: "proxy-key-000000" },
    );
    expect(registry.ids()).toEqual(["openai"]);
  });
});
