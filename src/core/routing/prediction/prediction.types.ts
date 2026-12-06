import type { AnalyzedRoutingRequest, ModelCandidate } from "../routing.types.js";

export interface PredictionResult {
  modelId: string;
  /** Predicted probability that the model answers correctly, in [0,1]. */
  predictedCorrectness?: number;
  predictedOutputTokens?: number;
  confidence?: number;
  /** Version of the predictor model that produced this value (always recorded). */
  modelVersion: string;
}

export interface PredictorStatus {
  name: string;
  enabled: boolean;
  /** Why the predictor is disabled, or a short description when enabled. */
  detail: string;
}

/**
 * Optional learned predictor (e.g. the MF / FLARE research model). The
 * deterministic engine works without it. Implementations must never fabricate
 * values: return no prediction for a model rather than a guess.
 */
export interface RoutingPredictor {
  readonly name: string;
  readonly enabled: boolean;
  status(): PredictorStatus;
  predict(request: AnalyzedRoutingRequest, candidates: ModelCandidate[], signal?: AbortSignal): Promise<PredictionResult[]>;
}

export class PredictorUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PredictorUnavailableError";
  }
}
