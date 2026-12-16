import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runReplay } from "../../src/audit/replay/replay.js";
import { fieldMatch, parseJudgeReply, stripFence } from "../../src/audit/replay/scoring.js";
import { PriceSheet } from "../../src/config/price-sheet.js";
import { OpenAICompatibleProvider } from "../../src/core/providers/openai-compatible.provider.js";
import { ProviderRegistry } from "../../src/core/providers/provider-registry.js";
import { completion, sendJson, startMockUpstream, type MockUpstream } from "../helpers/mock-upstream.js";

const SECRET_TEXT = "customer-sample-text-should-stay-in-the-out-folder";

function writeSamples(dir: string): string {
  const lines: string[] = [];
  for (let i = 0; i < 20; i++) {
    const extraction = i % 2 === 0;
    lines.push(
      JSON.stringify({
        id: `s${i}`,
        request: {
          model: "gpt-4o",
          temperature: 0.7,
          messages: [{ role: "user", content: extraction ? `Extract name and city as JSON. ${SECRET_TEXT} ${i}` : `Answer the support question ${SECRET_TEXT} ${i}` }],
        },
        baseline: { output: extraction ? JSON.stringify({ name: `Asha ${i}`, city: "Pune" }) : `Reset it from settings ${i}.` },
      }),
    );
  }
  const p = join(dir, "samples.jsonl");
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
}

const sheet = new PriceSheet([
  {
    provider: "cheap",
    model: "small-model",
    pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 2, currency: "USD", version: "t", source: "test", sourceUrl: "https://example.com/p", verifiedAt: "2026-12-16" },
  },
]);

describe("audit replay + judge (#132)", () => {
  let up: MockUpstream;
  let registry: ProviderRegistry;
  let dir: string;

  beforeAll(async () => {
    up = await startMockUpstream();
    up.setHandlers((req, res) => {
      const body = req.body as { model: string; messages: Array<{ content: string }> };
      if (body.model === "judge-model") return sendJson(res, 200, completion({ content: '{"score": 4, "reason": "close enough"}', usage: { prompt_tokens: 50, completion_tokens: 10 } }));
      const userText = body.messages.at(-1)!.content;
      const n = /(\d+)$/.exec(userText)![1];
      // Extraction: the small model gets the city right and the name wrong on every 4th sample.
      const content = userText.startsWith("Extract")
        ? "```json\n" + JSON.stringify({ name: Number(n) % 4 === 0 ? "Wrong" : `Asha ${n}`, city: "pune" }) + "\n```"
        : `Go to settings and reset ${n}.`;
      return sendJson(res, 200, completion({ content, usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    });
    registry = new ProviderRegistry()
      .register(new OpenAICompatibleProvider({ id: "cheap", baseUrl: up.url, apiKey: "cheap-key-0000000000", timeoutMs: 5_000 }))
      .register(new OpenAICompatibleProvider({ id: "judge", baseUrl: up.url, apiKey: "judge-key-0000000000", timeoutMs: 5_000 }));
    dir = mkdtempSync(join(tmpdir(), "routy-replay-"));
  });

  afterAll(async () => {
    await up?.close();
  });

  const run = (fresh = false) =>
    runReplay({
      samplesPath: join(dir, "samples.jsonl"),
      outDir: join(dir, "out"),
      candidates: [{ provider: "cheap", model: "small-model" }],
      judge: { provider: "judge", model: "judge-model" },
      providers: registry,
      sheet,
      fresh,
    });

  it("produces the CSV for 20 samples with tokens, cost, judge score and field match", async () => {
    writeSamples(dir);
    const log = vi.spyOn(console, "log");
    const { rows } = await run(true);
    expect(rows).toHaveLength(20);
    expect(rows.every((r) => r.error === null)).toBe(true);
    const s0 = rows.find((r) => r.sampleId === "s0")!; // extraction, wrong name
    const s2 = rows.find((r) => r.sampleId === "s2")!; // extraction, right
    const s1 = rows.find((r) => r.sampleId === "s1")!; // support reply
    expect(s0.fieldMatch).toBe(0.5);
    expect(s2.fieldMatch).toBe(1);
    expect(s1.fieldMatch).toBeNull();
    expect(s1).toMatchObject({ inputTokens: 1000, outputTokens: 100, judgeScore: 4 });
    expect(s1.costUsd).toBeCloseTo((1000 * 1 + 100 * 2) / 1e6, 12);
    const csv = readFileSync(join(dir, "out", "results.csv"), "utf8").split("\n");
    expect(csv[0]).toBe("sample_id,model,input_tokens,output_tokens,cost_usd,judge_score,field_match,error");
    expect(csv.filter(Boolean)).toHaveLength(21);
    // Candidates always run at temperature 0, whatever the sample asked for.
    expect(up.requests.filter((r) => r.body.model === "small-model").every((r) => r.body.temperature === 0)).toBe(true);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("a rerun gives the same scores without calling the models again", async () => {
    const before = up.requests.length;
    const first = JSON.parse(readFileSync(join(dir, "out", "replay.json"), "utf8")).rows;
    const { rows } = await run(false);
    expect(up.requests.length).toBe(before);
    expect(rows).toEqual(first);
  });

  it("writes sample text only inside the output folder", () => {
    for (const f of readdirSync(dir)) {
      if (f === "out" || f === "samples.jsonl") continue;
      expect(readFileSync(join(dir, f), "utf8")).not.toContain(SECRET_TEXT);
    }
    expect(readdirSync(join(dir, "out")).sort()).toEqual(["answers.jsonl", "outputs.jsonl", "replay.json", "results.csv"]);
    expect(readFileSync(join(dir, "out", "results.csv"), "utf8")).not.toContain(SECRET_TEXT);
  });

  it("records an unconfigured provider as an error row instead of failing the run", async () => {
    const { rows } = await runReplay({
      samplesPath: join(dir, "samples.jsonl"),
      outDir: join(dir, "out2"),
      candidates: [{ provider: "missing", model: "x" }],
      providers: registry,
      sheet,
    });
    expect(rows.every((r) => r.error?.includes("not configured"))).toBe(true);
  });
});

describe("scoring", () => {
  it("field match compares leaf values, case-insensitive strings, fenced JSON", () => {
    expect(fieldMatch('{"a":1,"b":{"c":"X"}}', '```json\n{"a":1,"b":{"c":"x"}}\n```')).toBe(1);
    expect(fieldMatch('{"a":1,"b":2}', '{"a":1}')).toBe(0.5);
    expect(fieldMatch('{"a":1}', "not json")).toBe(0);
    expect(fieldMatch("plain text", '{"a":1}')).toBeNull();
  });

  it("judge replies must be {score 1-5, reason}", () => {
    expect(parseJudgeReply('{"score": 5, "reason": "same"}')).toEqual({ score: 5, reason: "same" });
    expect(parseJudgeReply('{"score": 7}')).toBeNull();
    expect(parseJudgeReply("five")).toBeNull();
    expect(stripFence("```\n{}\n```")).toBe("{}");
  });
});
