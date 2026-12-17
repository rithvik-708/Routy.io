import type { SessionLease } from "../../sessions/session-manager.js";
import type { SessionTurn } from "../../sessions/session.types.js";
import { PROVIDER_FAILURE_CODES } from "../stats/routing-stats.js";
import type { SessionAffinityMode, TaskPhase } from "../routing.config.js";
import { COMPLEXITY_LEVELS, routingExecutes, type ComplexityLevel, type TaskCategory } from "../routing.types.js";

/**
 * Structured session context handed to the routing engine. Derived from session
 * telemetry only (counts, model ids, enum codes); never conversation content.
 */
export interface SessionRoutingContext {
  sessionId: string;
  affinity: SessionAffinityMode;
  /** This request's number within the session (1-based). */
  requestNumber: number;
  /** Finished requests so far. */
  completedRequests: number;
  currentModel: string | null;
  /** Requests routed since the current preferred model was chosen (excluding this one). */
  turnsOnCurrentModel: number;
  /** Requests since the last switch (excluding this one); null if never switched. */
  turnsSinceSwitch: number | null;
  /**
   * Consecutive most-recent failures of the current model in this session. Disconnects and
   * key-wide 429s are skipped: neither says anything about the model.
   */
  consecutiveFailuresCurrent: number;
  /** Latencies (ms) of the most recent finished turns on the current model, oldest first. */
  recentLatenciesCurrentMs: number[];
  /**
   * The current model's successful turns since it became the preferred model (requestNumber
   * >= currentModelSince), oldest first: each turn's own time and output tokens (R-53). A
   * latency breach counts only turns since the switch, and is judged against the output the
   * turn wrote. Absent in contexts built before it existed.
   */
  recentTurnsCurrent?: Array<{ latencyMs: number; outputTokens: number | null }>;
  /**
   * Prompt tokens of the current model's last successful turn: the prefix this request most
   * likely reads from that model's prompt cache. Null when unknown (#137).
   */
  cachedPrefixTokensCurrent?: number | null;
  recentLatencyP50Ms: number | null;
  avgOutputTokens: number | null;
  /** Recent turns with provider-reported output tokens (the sample behind avgOutputTokens). */
  outputSamples: number;
  /** Tool calls per finished request. */
  toolCallRate: number;
  modelSwitches: number;
  previousPhase: TaskPhase | null;
  /**
   * Task phases of the session's recent finished turns, oldest first, without turns whose
   * phase was null or unknown (R-51: a phase change must persist before it counts). Absent in
   * contexts built before it existed.
   */
  recentPhases?: TaskPhase[];
  /** Complexity level when the current model was chosen. */
  anchorComplexity: ComplexityLevel | null;
  /** Session-level per-turn latency limit (config), when set. */
  maxTurnLatencyMs?: number;
  /**
   * The session's most recent finished turn (disconnects excluded) ran on the current
   * preferred model and was cut off at max_tokens with no tool calls.
   */
  lastTurnTruncated?: boolean;
  /** Models with a cut-off agent turn in the recent window (not switch targets). */
  truncatedModels?: string[];
  /**
   * The current preferred model's most recent finished turn in the session (disconnects
   * excluded; turns on other models skipped) failed mid-stream for a provider reason
   * (isMidStreamFailure).
   */
  lastTurnMidStreamFailure?: boolean;
  /** Models with a mid-stream failure in the recent window (not switch targets). */
  midStreamFailedModels?: string[];
  /**
   * Models that failed before responding in the recent window (R-48): a provider failure (first-byte
   * timeout, 5xx, network error) or a per-model 429, whether a fallback then served the turn
   * (SessionTurn.failedAttempts) or the turn failed. Key-wide 429s, disconnects and mid-stream
   * failures (midStreamFailedModels) are not listed. Not adaptive switch targets.
   */
  failedModels?: string[];
  /** Models held after a per-model 429 with Retry-After: model -> epoch ms the hold ends (only holds not yet over). */
  heldModels?: Record<string, number>;
  /**
   * The session's task (R-52): its category from the first agent turn, the highest complexity
   * its agent turns reached, whether a context compaction happened, and what a compaction on
   * this request would look like (the largest provider-reported input of the recent turns and
   * whether a summarization turn followed it). Absent in contexts built before it existed.
   */
  task?: {
    category: TaskCategory | null;
    peakComplexity: { level: ComplexityLevel; score: number } | null;
    compacted: boolean;
    peakInputTokens: number | null;
    summarizedSincePeak: boolean;
  };
}

/** Error codes of a turn that failed before responding and says something about its model (R-48). */
const PRE_RESPONSE_FAILURE_CODES: ReadonlySet<string> = new Set([...PROVIDER_FAILURE_CODES, "provider_rate_limited"]);

/**
 * Models with a pre-response failure in these turns, and per-model 429 holds that are not over
 * at `now` (R-48). A model's own failed turn counts unless the client left, the 429 limited the
 * whole key, or the stream had already started (that is a mid-stream failure).
 */
export function preResponseFailures(recent: readonly SessionTurn[], now: number): { failedModels: string[]; heldModels: Record<string, number> } {
  const failed = new Set<string>();
  const held: Record<string, number> = {};
  for (const t of recent) {
    if (t.model !== null && !t.ok && !t.disconnected && !t.keyRateLimited && t.midStreamFailure !== true && t.errorCode !== null && PRE_RESPONSE_FAILURE_CODES.has(t.errorCode)) {
      failed.add(t.model);
    }
    for (const a of t.failedAttempts ?? []) {
      if (a.errorKind === "rate_limit" && a.rateLimitScope !== "model") continue;
      failed.add(a.model);
      if (a.holdUntil !== undefined && a.holdUntil > now) held[a.model] = Math.max(held[a.model] ?? 0, a.holdUntil);
    }
  }
  return { failedModels: [...failed], heldModels: held };
}

const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function buildSessionContext(lease: SessionLease, affinity: SessionAffinityMode, maxTurnLatencyMs?: number, now = Date.now()): SessionRoutingContext {
  const s = lease.state;
  const recent = s.recent;
  const current = s.currentModel;
  let consecutive = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const t = recent[i]!;
    if (t.disconnected || t.keyRateLimited || t.model !== current) continue;
    if (t.ok) break;
    consecutive++;
  }
  // Successful turns only: a slow failure (a timeout) is a failure, counted by
  // consecutiveFailuresCurrent, not evidence that the model's answers are slow.
  const latencies = recent.filter((t) => t.model === current && !t.disconnected && t.ok && current !== null).map((t) => t.latencyMs);
  const since = s.currentModelSince ?? Number.POSITIVE_INFINITY;
  const recentTurnsCurrent = recent
    .filter((t) => current !== null && t.model === current && !t.disconnected && t.ok && t.requestNumber >= since)
    .map((t) => ({ latencyMs: t.latencyMs, outputTokens: t.outputTokens }));
  // The output prior describes what the current model writes for this agent: its own
  // auto-routed turns, completed and not cut off at max_tokens (that length is the client's
  // cap, not the model's). Side requests on fixed models and other models' turns are left out.
  const outs = recent
    .filter((t) => current !== null && t.model === current && routingExecutes(t.mode) && t.ok && !t.disconnected && t.truncated !== true)
    .map((t) => t.outputTokens)
    .filter((x): x is number => x !== null);
  const last = [...recent].reverse().find((t) => !t.disconnected);
  const lastTurnTruncated = current !== null && last !== undefined && last.model === current && last.truncated === true;
  const truncatedModels = [
    ...new Set([
      ...recent.filter((t) => t.truncated === true && t.model !== null).map((t) => t.model!),
      // Cut-off replies discarded by the pre-response truncation fallback.
      ...recent.flatMap((t) => t.cutOffDiscarded ?? []),
    ]),
  ];
  // The current model's own latest turn: side requests on other models in between (title
  // or summary calls on a fixed small model) must not hide its failure.
  const lastOnCurrent = current === null ? undefined : [...recent].reverse().find((t) => !t.disconnected && t.model === current);
  const lastTurnMidStreamFailure = lastOnCurrent?.midStreamFailure === true;
  const midStreamFailedModels = [...new Set(recent.filter((t) => t.midStreamFailure === true && t.model !== null).map((t) => t.model!))];
  const { failedModels, heldModels } = preResponseFailures(recent, now);
  let peakAt = -1;
  for (let i = 0; i < recent.length; i++) {
    const n = recent[i]!.inputTokens;
    if (n != null && (peakAt < 0 || n > recent[peakAt]!.inputTokens!)) peakAt = i;
  }
  const a = s.affinity;
  return {
    sessionId: s.sessionId,
    affinity,
    requestNumber: lease.requestNumber,
    completedRequests: s.completedCount,
    currentModel: current,
    turnsOnCurrentModel: s.currentModelSince === null ? 0 : Math.max(0, lease.requestNumber - s.currentModelSince),
    turnsSinceSwitch: s.affinity.lastSwitchAt === null ? null : Math.max(0, lease.requestNumber - s.affinity.lastSwitchAt),
    consecutiveFailuresCurrent: consecutive,
    recentLatenciesCurrentMs: latencies,
    recentTurnsCurrent,
    cachedPrefixTokensCurrent:
      [...recent].reverse().find((t) => current !== null && t.model === current && t.ok && !t.disconnected)?.inputTokens ?? null,
    recentLatencyP50Ms: median(latencies),
    avgOutputTokens: outs.length ? Math.round(outs.reduce((a, b) => a + b, 0) / outs.length) : null,
    outputSamples: outs.length,
    toolCallRate: s.completedCount ? Math.round((s.toolCallCount / s.completedCount) * 1000) / 1000 : 0,
    modelSwitches: s.modelSwitches,
    previousPhase: s.currentPhase,
    recentPhases: recent.flatMap((t) => (t.phase && t.phase !== "unknown" ? [t.phase] : [])),
    anchorComplexity: s.affinity.anchorComplexity,
    ...(maxTurnLatencyMs !== undefined ? { maxTurnLatencyMs } : {}),
    lastTurnTruncated,
    truncatedModels,
    lastTurnMidStreamFailure,
    midStreamFailedModels,
    failedModels,
    heldModels,
    task: {
      category: a.taskCategory ?? null,
      peakComplexity: a.peakComplexity && (COMPLEXITY_LEVELS as readonly string[]).includes(a.peakComplexity.level) ? a.peakComplexity : null,
      compacted: a.compactedAt != null,
      peakInputTokens: peakAt >= 0 ? recent[peakAt]!.inputTokens! : null,
      summarizedSincePeak: peakAt >= 0 && recent.slice(peakAt).some((t) => t.category === "summarization"),
    },
  };
}

/** Compact, persistable view of the context (routing_decisions.session_context). */
export function summarizeContext(c: SessionRoutingContext): Record<string, unknown> {
  return {
    requestNumber: c.requestNumber,
    completedRequests: c.completedRequests,
    currentModel: c.currentModel,
    turnsOnCurrentModel: c.turnsOnCurrentModel,
    turnsSinceSwitch: c.turnsSinceSwitch,
    consecutiveFailuresCurrent: c.consecutiveFailuresCurrent,
    recentLatencyP50Ms: c.recentLatencyP50Ms,
    avgOutputTokens: c.avgOutputTokens,
    toolCallRate: c.toolCallRate,
    modelSwitches: c.modelSwitches,
    previousPhase: c.previousPhase,
    anchorComplexity: c.anchorComplexity,
    lastTurnTruncated: c.lastTurnTruncated ?? false,
    truncatedModels: c.truncatedModels ?? [],
    lastTurnMidStreamFailure: c.lastTurnMidStreamFailure ?? false,
    midStreamFailedModels: c.midStreamFailedModels ?? [],
    failedModels: c.failedModels ?? [],
    heldModels: c.heldModels ?? {},
    task: c.task ?? null,
  };
}
