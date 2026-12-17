/**
 * Agent-session state kept by Routy. Structured telemetry only: ids, counts,
 * model names, enum codes and bounded client labels. Never prompts, code,
 * completions or tool arguments.
 */
import type { TenantIds } from "../../observability/tenant-ids.js";
import type { SessionAffinityMode, TaskPhase } from "../routing/routing.config.js";
import type { ComplexityLevel, TaskCategory } from "../routing/routing.types.js";

export type { SessionAffinityMode } from "../routing/routing.config.js";

export type SessionStatus = "active" | "expired" | "terminated";

/** Where the session id came from. */
export type SessionSource = "routy_body" | "routy_header" | `client_header:${string}`;

export interface SessionRef {
  /** The session's key: cache, store and telemetry. Cloud: `{environment_id}:{client id}`. */
  id: string;
  source: SessionSource;
  /** Routy Cloud: the id the client sent, shown back in x-routy-session-id. Absent = `id`. */
  clientId?: string;
  /** Routy Cloud: whose session this is (stored in the row's tenant columns). */
  tenant?: TenantIds;
}

/**
 * What session-aware routing did for one request:
 * - initial: first preferred model chosen for the session
 * - retain: the preferred model was kept
 * - switch: adaptive affinity switched for a stated benefit
 * - forced_switch: the preferred model could not be used (health, hard constraint, fallback),
 *   or its previous agent turn was cut off at max_tokens (reason length_truncation), or its
 *   previous turn failed after the stream started (reason mid_stream_failure)
 * - no_affinity: affinity disabled, or the request is not auto-routed
 * - no_anchor: the request may not set the session's first model (see anchorRequiresTools)
 * - unavailable: the session subsystem could not be used; request-level routing applied
 */
export type SessionAction = "initial" | "retain" | "switch" | "forced_switch" | "no_affinity" | "no_anchor" | "unavailable";

/**
 * An attempt of a turn that failed before responding, after which a fallback model was
 * tried (R-47). Ids and codes only. Cut-off replies discarded by the truncation fallback are
 * not listed here (see SessionTurn.cutOffDiscarded).
 */
export interface FailedAttempt {
  model: string;
  /** Routy error code, e.g. provider_timeout, provider_rate_limited, provider_unavailable. */
  errorCode: string;
  /** Provider error kind, e.g. timeout, rate_limit, unavailable. */
  errorKind: string;
  /** How long the attempt took before it failed (ms). Absent when it was not timed. */
  latencyMs?: number;
  /** A 429 only: what it limited. A key-wide 429 says nothing about the model (R-43). */
  rateLimitScope?: "key" | "model";
  /**
   * A per-model 429 with Retry-After: until when (epoch ms) the model is held, i.e. not
   * routed to by this session (R-48).
   */
  holdUntil?: number;
}

export interface SessionTurn {
  requestNumber: number;
  mode: "fixed" | "intelligent" | "shadow";
  model: string | null;
  ok: boolean;
  errorCode: string | null;
  /** Client went away; never counted as a model failure. */
  disconnected: boolean;
  /**
   * Failed with a 429 that limits the provider's whole API key (rateLimitScope "key"): says
   * nothing about the model, so it is not counted as one of its failures (R-43). A per-model
   * 429 is a failure of that model. Optional: absent in rows written before this field existed.
   */
  keyRateLimited?: boolean;
  /**
   * The served (or last) attempt's own turn time: its upstream call's start to its end (R-47).
   * Attempts that failed before a fallback are not included: their time is the failed
   * model's (failedAttempts), not this turn's model's. Rows written before R-47 hold the
   * whole request time.
   */
  latencyMs: number;
  outputTokens: number | null;
  toolCalls: number;
  phase: TaskPhase | null;
  action: SessionAction | null;
  /**
   * An agent turn (the request carried tools) whose reply was cut off at max_tokens
   * with no tool calls. Optional: absent in rows written before this field existed.
   */
  truncated?: boolean;
  /**
   * A streaming turn that failed for a provider reason after output had reached the
   * client (isMidStreamFailure). Optional: absent in rows written before this field existed.
   */
  midStreamFailure?: boolean;
  /**
   * Models whose cut-off reply to this turn was discarded before responding (the
   * pre-response truncation fallback). Optional: absent when there were none.
   */
  cutOffDiscarded?: string[];
  /**
   * Attempts of this turn that failed before responding, before the model in `model` served it
   * (R-47). Optional: absent when there were none, and in rows written before it existed.
   */
  failedAttempts?: FailedAttempt[];
  /** Provider-reported input tokens of the turn (compaction detection, R-52). Optional: absent in older rows. */
  inputTokens?: number | null;
  /** The turn's task category as classified (R-52: a summarization turn marks a compaction). Optional. */
  category?: TaskCategory;
}

export interface ModelSegment {
  model: string;
  provider: string | null;
  fromRequest: number;
  toRequest: number;
  requests: number;
  errors: number;
}

/** Internal affinity bookkeeping (persisted as jsonb). */
export interface AffinityState {
  /** Complexity level when the current preferred model was chosen. */
  anchorComplexity: ComplexityLevel | null;
  /** Request number of the last switch (any kind). */
  lastSwitchAt: number | null;
  /**
   * The session's task category, from its first agent turn (R-52). The session's quality
   * estimates use it on every request, and after a compaction its agent turns keep it.
   * Optional: absent in rows written before it existed.
   */
  taskCategory?: TaskCategory | null;
  /** The highest complexity the session's agent turns have reached (R-52). Optional. */
  peakComplexity?: { level: ComplexityLevel; score: number } | null;
  /** Request number at which a context compaction was detected (R-52). Optional. */
  compactedAt?: number | null;
}

export interface InitialRouting {
  strategy: string | null;
  affinity: SessionAffinityMode | null;
  /** Names of the constraints set on the first request (values are not needed for analytics). */
  constraints: string[];
}

export interface SessionState {
  sessionId: string;
  /** Routy Cloud: set when the session is created, never changed. */
  tenant?: TenantIds;
  source: SessionSource;
  status: SessionStatus;
  /** Incremented when an expired/terminated session id is used again. */
  generation: number;
  createdAt: Date;
  lastActivityAt: Date;
  expiresAt: Date;
  endedAt: Date | null;
  endReason: string | null;

  initialRouting: InitialRouting | null;
  currentStrategy: string | null;
  affinityMode: SessionAffinityMode | null;

  currentModel: string | null;
  currentProvider: string | null;
  /** Request number at which the current preferred model was chosen. */
  currentModelSince: number | null;
  currentPhase: TaskPhase | null;
  affinity: AffinityState;

  /** Requests started in this session (assigns request numbers). */
  requestCount: number;
  /** Requests finished (all aggregates below count finished requests). */
  completedCount: number;
  autoRequestCount: number;
  modelSwitches: number;
  forcedSwitches: number;
  errorCount: number;
  fallbackCount: number;
  toolCallCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  totalLatencyMs: number;

  modelHistory: ModelSegment[];
  recent: SessionTurn[];
  taskMetadata: Record<string, string> | null;
  /** Bumped on every persisted change. */
  version: number;
}

export const MAX_MODEL_SEGMENTS = 50;
