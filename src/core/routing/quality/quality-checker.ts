import { JUDGE_RUBRIC, JUDGE_RUBRIC_VERSION, parseJudgeReply, requestTextForJudge, textOf } from "../../../audit/replay/scoring.js";
import type { Logger } from "../../../observability/logger.js";
import type { InferenceRequest } from "../../inference/inference.service.js";
import type { NormalizedRequest, TokenUsage } from "../../inference/inference.types.js";
import type { ModelConfig } from "../../models/model.types.js";
import type { ModelRegistry } from "../../models/model-registry.js";
import type { ProviderRegistry } from "../../providers/provider-registry.js";
import type { RoutingConfig } from "../routing.config.js";
import { sampleFraction } from "../routing.service.js";
import type { QualityStore } from "./quality-store.js";

/**
 * Live quality checks (#139). A sample of routed requests is replayed on a baseline model OFF the
 * request path (after the client has its answer), a judge model scores the served answer against
 * the baseline's with the audit rubric (routy-judge-v1), and the pass/fail feeds the quality
 * store, so routing learns which models hold up on this deployment's own traffic.
 *
 * Content is held in memory only while a check runs and goes only to the configured baseline
 * and judge models. What is stored (QualityCheckRecord) is ids, the category and the score.
 */

export interface QualityCheckJob {
  requestId: string;
  decisionId: string | null;
  /** Public id of the model that served the request. */
  modelId: string;
  category: string;
  request: InferenceRequest;
  /** The served answer's text. */
  answer: string;
}

export interface QualityCheckRecord {
  requestId: string;
  decisionId: string | null;
  modelId: string;
  baselineModelId: string;
  judgeModelId: string;
  category: string;
  score: number;
  passed: boolean;
  rubricVersion: string;
  createdAt: Date;
}

export interface QualityCheckSink {
  record(r: QualityCheckRecord): void | Promise<void>;
}

/** Runs one non-streaming request on a public model and returns the answer text. */
export interface QualityAnswerer {
  answer(modelId: string, req: Pick<NormalizedRequest, "messages" | "params" | "tools" | "toolChoice">, signal: AbortSignal): Promise<string>;
}

export interface QualityJudge {
  score(input: { requestText: string; reference: string; candidate: string }, signal: AbortSignal): Promise<{ score: number; reason: string } | null>;
}

type LiveConfig = RoutingConfig["quality"]["live"];

/** Calls the model's provider directly (no routing, no telemetry row). `onUsage` lets the caller count the spend. */
export class ProviderAnswerer implements QualityAnswerer {
  constructor(
    private readonly models: ModelRegistry,
    private readonly providers: ProviderRegistry,
    private readonly onUsage?: (model: ModelConfig, usage: TokenUsage) => void,
  ) {}

  async answer(modelId: string, req: Pick<NormalizedRequest, "messages" | "params" | "tools" | "toolChoice">, signal: AbortSignal): Promise<string> {
    const { config: model } = this.models.resolve(modelId);
    const provider = this.providers.get(model.providerId);
    if (!provider) throw new Error(`provider '${model.providerId}' is not configured`);
    const res = await provider.generate({ ...req, providerModelId: model.providerModelId }, { signal, requestId: `quality-check-${Date.now()}` });
    this.onUsage?.(model, res.usage);
    return textOf(res.choices[0]?.message.content);
  }
}

/** The audit rubric, asked of a judge model. */
export class ModelJudge implements QualityJudge {
  constructor(
    private readonly answerer: QualityAnswerer,
    private readonly judgeModel: string,
  ) {}

  async score(input: { requestText: string; reference: string; candidate: string }, signal: AbortSignal) {
    const reply = await this.answerer.answer(
      this.judgeModel,
      {
        messages: [
          { role: "system", content: JUDGE_RUBRIC },
          { role: "user", content: `REQUEST:\n${input.requestText}\n\nREFERENCE:\n${input.reference}\n\nCANDIDATE:\n${input.candidate}` },
        ],
        params: { temperature: 0, maxTokens: 300, responseFormat: { type: "json_object" } },
      },
      signal,
    );
    return parseJudgeReply(reply);
  }
}

export class QualityChecker {
  private readonly queue: QualityCheckJob[] = [];
  private running: Promise<void> | null = null;
  private readonly abort = new AbortController();
  /** (model, category) pairs currently below alertBelow: warn once per drop, not per check. */
  private readonly alerted = new Set<string>();
  dropped = 0;

  constructor(
    private readonly deps: {
      config: LiveConfig;
      store: QualityStore;
      baseline: QualityAnswerer;
      judge: QualityJudge;
      sink?: QualityCheckSink | undefined;
      logger: Logger;
      /** Per-call limit for the baseline and the judge. */
      timeoutMs?: number;
      /** Test hook: the sampling draw for a request id (default: deterministic from the id). */
      draw?: (requestId: string) => number;
    },
  ) {}

  get enabled(): boolean {
    return this.deps.config.enabled;
  }

  /** Whether this request is checked: routed, without tools, not served by the baseline itself, and in the sample. */
  shouldSample(requestId: string): boolean {
    const c = this.deps.config;
    if (!c.enabled || c.sampleRate <= 0) return false;
    return (this.deps.draw ?? sampleFraction)(`quality:${requestId}`) < c.sampleRate;
  }

  /** Queue a check; never blocks or throws. Dropped when the queue is full. */
  submit(job: QualityCheckJob): void {
    const c = this.deps.config;
    if (!c.enabled || job.modelId === c.baselineModel || job.answer.trim() === "") return;
    if (this.queue.length >= c.maxQueue) {
      this.dropped++;
      return;
    }
    this.queue.push(job);
    this.running ??= this.drain().finally(() => (this.running = null));
  }

  /** Wait for queued checks (tests, shutdown). */
  async flush(): Promise<void> {
    while (this.running) await this.running;
  }

  stop(): void {
    this.queue.length = 0;
    this.abort.abort();
  }

  private async drain(): Promise<void> {
    // One check at a time: the checks are background work and must not compete with traffic.
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      try {
        await this.check(job);
      } catch (err) {
        this.deps.logger.warn({ model: job.modelId, err: err instanceof Error ? err.message : String(err) }, "quality check failed");
      }
    }
  }

  private async check(job: QualityCheckJob): Promise<void> {
    const c = this.deps.config;
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(this.deps.timeoutMs ?? 120_000)]);
    const req = { messages: job.request.messages, params: { ...job.request.params, temperature: 0 }, ...(job.request.tools ? { tools: job.request.tools } : {}) };
    const reference = await this.deps.baseline.answer(c.baselineModel!, req, signal);
    const verdict = await this.deps.judge.score({ requestText: requestTextForJudge(job.request.messages), reference, candidate: job.answer }, signal);
    if (!verdict) {
      this.deps.logger.warn({ model: job.modelId }, "quality check: the judge reply was not {score, reason} JSON");
      return;
    }
    const passed = verdict.score >= c.passScore;
    this.deps.store.recordLive(job.modelId, job.category, passed);
    await this.deps.sink?.record({
      requestId: job.requestId,
      decisionId: job.decisionId,
      modelId: job.modelId,
      baselineModelId: c.baselineModel!,
      judgeModelId: c.judgeModel!,
      category: job.category,
      score: verdict.score,
      passed,
      rubricVersion: JUDGE_RUBRIC_VERSION,
      createdAt: new Date(),
    });
    this.alertOnDrop(job.modelId, job.category);
  }

  private alertOnDrop(modelId: string, category: string): void {
    const c = this.deps.config;
    const counts = this.deps.store.liveFor(modelId, category);
    if (!counts || counts.total < c.minSamples) return;
    const rate = counts.passed / counts.total;
    const key = `${modelId}\u0000${category}`;
    if (rate < c.alertBelow && !this.alerted.has(key)) {
      this.alerted.add(key);
      this.deps.logger.warn({ model: modelId, category, passRate: Math.round(rate * 1000) / 1000, checks: counts.total, alertBelow: c.alertBelow }, "quality alert: live pass rate dropped below the threshold");
    } else if (rate >= c.alertBelow) this.alerted.delete(key);
  }
}
