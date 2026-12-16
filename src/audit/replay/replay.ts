import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseChatCompletionRequest, toModelParameters, toNormalizedMessages, toToolChoice, toToolDefinitions } from "../../api/schemas/chat-completion.schema.js";
import type { PriceSheet } from "../../config/price-sheet.js";
import type { ChatMessage, MessageContent, NormalizedRequest, TokenUsage } from "../../core/inference/inference.types.js";
import type { ProviderRegistry } from "../../core/providers/provider-registry.js";
import { priceTokens } from "../../pricing/cost-calculator.js";
import { toCsv } from "../csv.js";
import { resolvePrice } from "../import/summarize.js";
import { JUDGE_RUBRIC, JUDGE_RUBRIC_VERSION, fieldMatch, parseJudgeReply } from "./scoring.js";

/** One sample: an OpenAI Chat Completions request body and the answer the application shipped. */
export interface ReplaySample {
  id: string;
  request: Record<string, unknown>;
  baseline: { output: string; model?: string };
}

/** "provider:model", e.g. deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo. */
export interface ModelRef {
  provider: string;
  model: string;
}

export function parseModelRef(s: string): ModelRef {
  const i = s.indexOf(":");
  if (i <= 0 || i === s.length - 1) throw new Error(`'${s}' is not provider:model`);
  return { provider: s.slice(0, i), model: s.slice(i + 1) };
}

export interface ReplayOptions {
  samplesPath: string;
  outDir: string;
  candidates: ModelRef[];
  /** Judge model; omitted = no LLM judge (field match only). */
  judge?: ModelRef | undefined;
  providers: ProviderRegistry;
  sheet: PriceSheet;
  /** Ignore cached answers and call the models again. */
  fresh?: boolean;
  timeoutMs?: number;
}

export interface ReplayRow {
  sampleId: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  judgeScore: number | null;
  fieldMatch: number | null;
  error: string | null;
}

export function readSamples(path: string): ReplaySample[] {
  const lines = readFileSync(resolve(path), "utf8").split("\n").filter((l) => l.trim() !== "");
  const ids = new Set<string>();
  return lines.map((l, i) => {
    let v: ReplaySample;
    try {
      v = JSON.parse(l) as ReplaySample;
    } catch {
      throw new Error(`samples line ${i + 1}: not valid JSON`);
    }
    if (typeof v?.id !== "string" || !v.id) throw new Error(`samples line ${i + 1}: "id" must be a non-empty string`);
    if (ids.has(v.id)) throw new Error(`samples line ${i + 1}: duplicate id '${v.id}'`);
    ids.add(v.id);
    if (!v.request || typeof v.request !== "object") throw new Error(`samples line ${i + 1}: "request" must be a Chat Completions request object`);
    if (typeof v.baseline?.output !== "string") throw new Error(`samples line ${i + 1}: "baseline.output" must be a string`);
    return v;
  });
}

const textOf = (c: MessageContent | null | undefined): string =>
  c == null ? "" : typeof c === "string" ? c : c.map((p) => (p.type === "text" ? p.text : "")).join("");

function toRequest(sample: ReplaySample, model: string): NormalizedRequest {
  const body = parseChatCompletionRequest({ ...sample.request, model, stream: false });
  const req: NormalizedRequest = {
    providerModelId: model,
    messages: toNormalizedMessages(body),
    // Temperature 0 for every candidate: the comparison should not depend on sampling luck.
    params: { ...toModelParameters(body), temperature: 0 },
  };
  const tools = toToolDefinitions(body);
  const toolChoice = toToolChoice(body);
  if (tools) req.tools = tools;
  if (toolChoice) req.toolChoice = toolChoice;
  return req;
}

/** The conversation as plain text, given to the judge as the request. */
function requestTextForJudge(messages: ChatMessage[]): string {
  return messages.map((m) => `${m.role.toUpperCase()}: ${m.role === "tool" ? textOf(m.content) : textOf(m.content as MessageContent)}`).join("\n\n");
}

interface CachedAnswer {
  output: string;
  usage: TokenUsage;
  error: string | null;
}

/**
 * Answers are cached in the output folder (answers.jsonl), keyed by a hash of the model and the
 * request, so a rerun reproduces the same outputs and scores instead of sampling again.
 */
class AnswerCache {
  private readonly map = new Map<string, CachedAnswer>();
  constructor(private readonly path: string, fresh: boolean) {
    if (!fresh && existsSync(path)) {
      for (const l of readFileSync(path, "utf8").split("\n")) {
        if (!l.trim()) continue;
        const v = JSON.parse(l) as { key: string } & CachedAnswer;
        this.map.set(v.key, v);
      }
    } else writeFileSync(path, "");
  }
  get(key: string) {
    return this.map.get(key);
  }
  set(key: string, a: CachedAnswer) {
    this.map.set(key, a);
    appendFileSync(this.path, JSON.stringify({ key, ...a }) + "\n");
  }
}

const keyOf = (ref: ModelRef, req: NormalizedRequest) => createHash("sha256").update(JSON.stringify([ref.provider, ref.model, req])).digest("hex");

async function ask(opts: ReplayOptions, cache: AnswerCache, ref: ModelRef, req: NormalizedRequest): Promise<CachedAnswer> {
  const key = keyOf(ref, req);
  const hit = cache.get(key);
  if (hit) return hit;
  const provider = opts.providers.get(ref.provider);
  let answer: CachedAnswer;
  if (!provider) {
    answer = { output: "", usage: { inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" }, error: `provider '${ref.provider}' is not configured` };
  } else {
    try {
      const res = await provider.generate(req, { signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000), requestId: `replay-${randomUUID()}` });
      answer = { output: textOf(res.choices[0]?.message.content), usage: res.usage, error: null };
    } catch (err) {
      answer = { output: "", usage: { inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" }, error: (err as Error).message.slice(0, 200) };
    }
  }
  // Errors are not cached: a rerun retries them.
  if (!answer.error) cache.set(key, answer);
  return answer;
}

/**
 * Replay each sample on each candidate (temperature 0, the user's own keys), score it against
 * the shipped answer, and write the results into outDir. Nothing leaves the machine except the
 * calls to the providers the user configured. The console only ever shows counts.
 */
export async function runReplay(opts: ReplayOptions): Promise<{ rows: ReplayRow[]; outDir: string }> {
  const samples = readSamples(opts.samplesPath);
  const outDir = resolve(opts.outDir);
  mkdirSync(outDir, { recursive: true });
  const cache = new AnswerCache(join(outDir, "answers.jsonl"), opts.fresh ?? false);
  const rows: ReplayRow[] = [];
  const outputs: unknown[] = [];

  for (const sample of samples) {
    for (const cand of opts.candidates) {
      const name = `${cand.provider}:${cand.model}`;
      let req: NormalizedRequest;
      try {
        req = toRequest(sample, cand.model);
      } catch (err) {
        rows.push({ sampleId: sample.id, model: name, inputTokens: null, outputTokens: null, costUsd: null, judgeScore: null, fieldMatch: null, error: `invalid request: ${(err as Error).message.slice(0, 150)}` });
        continue;
      }
      const a = await ask(opts, cache, cand, req);
      const entry = resolvePrice(opts.sheet, cand.provider, cand.model);
      const cost =
        entry && a.usage.inputTokens !== null && a.usage.outputTokens !== null
          ? Math.round(priceTokens({ inputTokens: a.usage.inputTokens, outputTokens: a.usage.outputTokens, cachedInputTokens: a.usage.cachedInputTokens, cacheWriteInputTokens: a.usage.cacheWriteInputTokens }, entry.pricing).usd * 1e10) / 1e10
          : null;
      let judgeScore: number | null = null;
      let judgeReason: string | null = null;
      let error = a.error;
      if (!a.error && opts.judge) {
        const judgeReq: NormalizedRequest = {
          providerModelId: opts.judge.model,
          messages: [
            { role: "system", content: JUDGE_RUBRIC },
            {
              role: "user",
              content: `REQUEST:\n${requestTextForJudge(req.messages)}\n\nREFERENCE:\n${sample.baseline.output}\n\nCANDIDATE:\n${a.output}`,
            },
          ],
          params: { temperature: 0, maxTokens: 300, responseFormat: { type: "json_object" } },
        };
        const j = await ask(opts, cache, opts.judge, judgeReq);
        const parsed = j.error ? null : parseJudgeReply(j.output);
        if (parsed) {
          judgeScore = parsed.score;
          judgeReason = parsed.reason;
        } else error = j.error ? `judge: ${j.error}` : "judge reply was not {score, reason} JSON";
      }
      const fm = a.error ? null : fieldMatch(sample.baseline.output, a.output);
      rows.push({ sampleId: sample.id, model: name, inputTokens: a.usage.inputTokens, outputTokens: a.usage.outputTokens, costUsd: cost, judgeScore, fieldMatch: fm, error });
      outputs.push({ sampleId: sample.id, model: name, baseline: sample.baseline.output, candidate: a.output, judgeScore, judgeReason, fieldMatch: fm, error });
    }
  }

  writeFileSync(
    join(outDir, "results.csv"),
    toCsv(
      ["sample_id", "model", "input_tokens", "output_tokens", "cost_usd", "judge_score", "field_match", "error"],
      rows.map((r) => [r.sampleId, r.model, r.inputTokens, r.outputTokens, r.costUsd, r.judgeScore, r.fieldMatch, r.error]),
    ),
  );
  // The diff sheet: baseline and candidate side by side, for a human to read.
  writeFileSync(join(outDir, "outputs.jsonl"), outputs.map((o) => JSON.stringify(o)).join("\n") + (outputs.length ? "\n" : ""));
  writeFileSync(
    join(outDir, "replay.json"),
    JSON.stringify(
      {
        kind: "routy.audit.replay.v1",
        rubricVersion: JUDGE_RUBRIC_VERSION,
        judge: opts.judge ? `${opts.judge.provider}:${opts.judge.model}` : null,
        candidates: opts.candidates.map((c) => `${c.provider}:${c.model}`),
        samples: samples.length,
        rows,
      },
      null,
      2,
    ) + "\n",
  );
  return { rows, outDir };
}
