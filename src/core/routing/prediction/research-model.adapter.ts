import { z } from "zod";
import type { AnalyzedRoutingRequest, ModelCandidate } from "../routing.types.js";
import { PredictorUnavailableError, type PredictionResult, type PredictorStatus, type RoutingPredictor } from "./prediction.types.js";

/**
 * Default predictor: the research model (MF / FLARE) is not deployed, so there is
 * nothing to call. See docs/RESEARCH_MODEL_INTEGRATION.md for what is needed.
 */
export class DisabledResearchPredictor implements RoutingPredictor {
  readonly name = "research-mf-flare";
  readonly enabled = false;
  constructor(private readonly reason = "research model not deployed: set RESEARCH_PREDICTOR_URL to a service implementing the routy.predictor.v1 contract") {}
  status(): PredictorStatus {
    return { name: this.name, enabled: false, detail: this.reason };
  }
  async predict(): Promise<PredictionResult[]> {
    throw new PredictorUnavailableError(this.reason);
  }
}

export const PREDICTOR_SCHEMA_VERSION = "routy.predictor.v1";

/** Response contract, validated strictly: malformed predictions are rejected, not repaired. */
const predictorResponseSchema = z.object({
  model_version: z.string().min(1).max(200),
  predictions: z
    .array(
      z.object({
        model_id: z.string().min(1),
        predicted_correctness: z.number().min(0).max(1).optional(),
        predicted_output_tokens: z.number().int().nonnegative().optional(),
        confidence: z.number().min(0).max(1).optional(),
      }),
    )
    .max(256),
});

export interface HttpResearchPredictorOptions {
  url: string;
  timeoutMs: number;
  /**
   * Send the latest user message text (truncated) to the predictor. Off by default:
   * the request features are derived counts/booleans only. Query-embedding models
   * (like MF / FLARE) need text; enabling this sends prompt text to that service.
   */
  sendText?: boolean;
  maxTextChars?: number;
  fetchImpl?: typeof fetch;
}

/**
 * HTTP boundary to an out-of-process predictor (the research code is Python).
 * POST {url} with routy.predictor.v1 JSON; see docs/RESEARCH_MODEL_INTEGRATION.md.
 */
export class HttpResearchPredictor implements RoutingPredictor {
  readonly name = "research-http";
  readonly enabled = true;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: HttpResearchPredictorOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  status(): PredictorStatus {
    return { name: this.name, enabled: true, detail: `HTTP predictor (${PREDICTOR_SCHEMA_VERSION}), text ${this.opts.sendText ? "sent" : "not sent"}` };
  }

  async predict(request: AnalyzedRoutingRequest, candidates: ModelCandidate[], signal?: AbortSignal): Promise<PredictionResult[]> {
    const { features, classification, complexity } = request.analysis;
    const body: Record<string, unknown> = {
      schema_version: PREDICTOR_SCHEMA_VERSION,
      request_id: request.requestId,
      task: {
        category: classification.primaryCategory,
        secondary_categories: classification.secondaryCategories,
        complexity: complexity.level,
        complexity_score: complexity.score,
      },
      features,
      candidates: candidates.map((c) => ({ model_id: c.modelId, provider_id: c.providerId, provider_model_id: c.model.providerModelId })),
    };
    if (this.opts.sendText) {
      const last = [...request.messages].reverse().find((m) => m.role === "user");
      const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((p) => (p.type === "text" ? p.text : "")).join("\n");
      body["text"] = text.slice(0, this.opts.maxTextChars ?? 8_000);
    }
    const timeout = AbortSignal.timeout(this.opts.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.opts.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      throw new PredictorUnavailableError("predictor request failed", { cause: err });
    }
    if (!res.ok) throw new PredictorUnavailableError(`predictor returned HTTP ${res.status}`);
    let json: unknown;
    try {
      json = await res.json();
    } catch (err) {
      throw new PredictorUnavailableError("predictor returned invalid JSON", { cause: err });
    }
    const parsed = predictorResponseSchema.safeParse(json);
    if (!parsed.success) throw new PredictorUnavailableError("predictor response does not match routy.predictor.v1");
    const ids = new Set(candidates.map((c) => c.modelId));
    // Predictions for models that are not candidates are dropped, never mapped by guesswork.
    return parsed.data.predictions
      .filter((p) => ids.has(p.model_id))
      .map((p) => ({
        modelId: p.model_id,
        ...(p.predicted_correctness !== undefined ? { predictedCorrectness: p.predicted_correctness } : {}),
        ...(p.predicted_output_tokens !== undefined ? { predictedOutputTokens: p.predicted_output_tokens } : {}),
        ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
        modelVersion: parsed.data.model_version,
      }));
  }
}
