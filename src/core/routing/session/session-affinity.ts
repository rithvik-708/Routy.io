import type { SessionConfig, TaskPhase } from "../routing.config.js";
import {
  COMPLEXITY_LEVELS,
  type AnalyzedRoutingRequest,
  type CandidateEvaluation,
  type ModelCandidate,
  type RankedCandidate,
  type StrategySelection,
} from "../routing.types.js";
import type { SessionAction } from "../../sessions/session.types.js";
import type { SessionRoutingContext } from "./session-context.js";

/** Explanation of what session affinity did for one decision (persisted, shown in explain). */
export interface SessionRoutingOutcome {
  action: SessionAction;
  affinity: SessionRoutingContext["affinity"];
  previousModel: string | null;
  /** The model the strategy alone ranked first. */
  strategyTopModel: string;
  selectedModel: string;
  /** Machine-readable reason (e.g. retain_within_margin, repeated_failures, model_down). */
  reasonCode: string;
  explanation: string;
  /** Strategy-utility advantage of the best alternative over the current model, when comparable. */
  advantage: number | null;
  /** Margin the advantage had to exceed (after phase/complexity adjustment). */
  threshold: number | null;
  /** Whether the result should be committed as the session's preferred model. */
  commit: boolean;
}

export interface AffinityInput {
  selection: StrategySelection;
  candidates: ModelCandidate[];
  evaluations: CandidateEvaluation[];
  request: AnalyzedRoutingRequest;
  ctx: SessionRoutingContext;
  cfg: SessionConfig;
  /** Requested strategy name (balanced, cheapest, quality_first, research). */
  strategy: string;
  phase?: { phase: TaskPhase; confidence: number } | undefined;
}

const levelIndex = (l: string | null) => (l === null ? -1 : (COMPLEXITY_LEVELS as readonly string[]).indexOf(l));

/** The agent loop: reading, editing, testing and fixing code. Moves inside it are not task changes (R-51). */
const AGENT_LOOP_PHASES: ReadonlySet<TaskPhase> = new Set(["code_analysis", "implementation", "testing", "debugging"]);

/**
 * The phase change that reduces the switching margin on this request, or null (R-51). The
 * request's phase must be known, confident enough, and have held for phaseChangeMinTurns turns
 * in a row (this request and the previous finished turns); the phase before that run is the
 * one it changed from. With ignoreAgentLoopPhaseChanges, a move between two agent-loop phases
 * does not count. So a change reduces the margin on one turn, once it has persisted, not on
 * every turn the label flickers.
 */
export function persistentPhaseChange(
  phase: { phase: TaskPhase; confidence: number } | undefined,
  ctx: Pick<SessionRoutingContext, "previousPhase" | "recentPhases">,
  sw: Pick<SessionConfig["switching"], "phaseChangeMinConfidence" | "phaseChangeMinTurns" | "ignoreAgentLoopPhaseChanges">,
): { from: TaskPhase; to: TaskPhase } | null {
  if (!phase || phase.phase === "unknown" || phase.confidence < sw.phaseChangeMinConfidence) return null;
  // Phases of the finished turns, newest last; a context without the list has only the last one.
  const history = ctx.recentPhases ?? (ctx.previousPhase && ctx.previousPhase !== "unknown" ? [ctx.previousPhase] : []);
  const held = sw.phaseChangeMinTurns - 1; // previous turns that must already be in the new phase
  if (history.length < held + 1) return null;
  const run = history.slice(history.length - held);
  if (!run.every((p) => p === phase.phase)) return null;
  const from = history[history.length - held - 1]!;
  if (from === phase.phase) return null;
  if (sw.ignoreAgentLoopPhaseChanges && AGENT_LOOP_PHASES.has(from) && AGENT_LOOP_PHASES.has(phase.phase)) return null;
  return { from, to: phase.phase };
}

/**
 * Strategy-specific advantage of `alt` over `cur`, in the strategy's own units:
 * balanced/research use their utility; quality_first the quality estimate;
 * cheapest the relative saving on verified prices, else on the declared relative cost
 * when neither model is priced. Null when not comparable (e.g. unknown cost, mixed
 * bases, safe-order fallback without utilities): no quality-driven switch then.
 */
export function strategyAdvantage(strategy: string, alt: RankedCandidate, cur: RankedCandidate, cands: Map<string, ModelCandidate>): number | null {
  if (strategy === "quality_first") {
    const a = cands.get(alt.modelId)?.quality?.score;
    const c = cands.get(cur.modelId)?.quality?.score;
    return a !== undefined && c !== undefined ? round(a - c) : null;
  }
  if (strategy === "cheapest") {
    const a = cands.get(alt.modelId);
    const c = cands.get(cur.modelId);
    // Relative saving on the same cost basis the strategy ranked by: verified prices, else
    // the declared relative cost when neither model has a price. Never across bases.
    if (a?.cost.known && c?.cost.known && a.cost.expectedUsd !== undefined && c.cost.expectedUsd !== undefined && c.cost.expectedUsd > 0) {
      return round((c.cost.expectedUsd - a.cost.expectedUsd) / c.cost.expectedUsd);
    }
    if (a && c && !a.cost.known && !c.cost.known && a.costProxy && c.costProxy && c.costProxy.units > 0) {
      return round((c.costProxy.units - a.costProxy.units) / c.costProxy.units);
    }
    return null;
  }
  if (alt.utility !== undefined && cur.utility !== undefined) return round(alt.utility - cur.utility);
  return null;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const round10 = (n: number) => Math.round(n * 1e10) / 1e10;

/**
 * The prompt-cache cost of a voluntary switch (#137). Staying, the cached prefix is read at the
 * current model's cache-read price; switching, the new model has no cache for it. Candidate
 * estimates price every input token at full price, so the current model really costs its
 * estimate minus
 *   switching cost = cachedTokens × (current input price − current cache-read price).
 * The switch is worth it only if the alternative is still cheaper after that.
 * Null (no opinion) when it cannot be judged: no cached prefix, no cache-read price on the
 * current model, or an unknown cost on either side. Also null when the alternative is not
 * cheaper: a switch for quality or latency is not a cost decision, so the cache loss does not
 * veto it.
 */
export function cacheSwitchCheck(
  cachedTokens: number | null,
  cur: ModelCandidate | undefined,
  alt: ModelCandidate | undefined,
): { worthIt: boolean; switchingCostUsd: number; projectedSavingUsd: number; reason: string } | null {
  if (!cachedTokens || cachedTokens <= 0 || !cur || !alt) return null;
  const p = cur.model.pricing;
  if (!p || p.cacheReadPerMillionTokens === undefined) return null;
  if (!cur.cost.known || !alt.cost.known || cur.cost.expectedUsd === undefined || alt.cost.expectedUsd === undefined) return null;
  const cached = Math.min(cachedTokens, cur.estimatedInputTokens);
  const switchingCostUsd = round10((cached * Math.max(0, p.inputPerMillionTokens - p.cacheReadPerMillionTokens)) / 1_000_000);
  const grossSavingUsd = round10(cur.cost.expectedUsd - alt.cost.expectedUsd);
  if (grossSavingUsd <= 0) return null;
  const projectedSavingUsd = round10(grossSavingUsd - switchingCostUsd);
  return {
    worthIt: projectedSavingUsd > 0,
    switchingCostUsd,
    projectedSavingUsd,
    reason: `switching would lose ${cached} cached prompt tokens on ${cur.modelId}: projected saving USD ${grossSavingUsd} does not beat the cache loss USD ${switchingCostUsd}`,
  };
}

function moveToFront(ranking: RankedCandidate[], modelId: string): RankedCandidate[] {
  const i = ranking.findIndex((r) => r.modelId === modelId);
  if (i <= 0) return ranking;
  return [ranking[i]!, ...ranking.slice(0, i), ...ranking.slice(i + 1)];
}

/**
 * Apply session affinity to a strategy's ranking. Only re-orders the ELIGIBLE
 * ranking, so hard constraints (capabilities, exclusions, cost/latency/quality
 * limits, health) can never be overridden: a current model that is no longer
 * eligible always yields a forced switch.
 */
export function applySessionAffinity(input: AffinityInput): { ranking: RankedCandidate[]; outcome: SessionRoutingOutcome } {
  const { selection, ctx, cfg } = input;
  const ranking = selection.ranking;
  const top = ranking[0]!;
  const base: Pick<SessionRoutingOutcome, "affinity" | "previousModel" | "strategyTopModel" | "advantage" | "threshold"> = {
    affinity: ctx.affinity,
    previousModel: ctx.currentModel,
    strategyTopModel: top.modelId,
    advantage: null,
    threshold: null,
  };
  type Base = typeof base;
  const out = (o: Omit<SessionRoutingOutcome, keyof Base> & Partial<Base>, r = ranking) => ({
    ranking: r,
    outcome: { ...base, ...o } as SessionRoutingOutcome,
  });

  if (ctx.affinity === "disabled") {
    return out({ action: "no_affinity", selectedModel: top.modelId, reasonCode: "affinity_disabled", explanation: "session affinity disabled: request-level routing", commit: false });
  }

  if (ctx.currentModel === null) {
    if (cfg.anchorRequiresTools && !(input.request.tools && input.request.tools.length > 0)) {
      return out({
        action: "no_anchor",
        selectedModel: top.modelId,
        reasonCode: "anchor_requires_tools",
        explanation: "no preferred model yet and this request carries no tools (side request): routed per request, not anchoring the session",
        commit: false,
      });
    }
    return out({ action: "initial", selectedModel: top.modelId, reasonCode: "initial_selection", explanation: `session's first preferred model: ${top.modelId} (strategy choice)`, commit: true });
  }

  const cur = ctx.currentModel;
  const curRanked = ranking.find((r) => r.modelId === cur);
  if (!curRanked) {
    const ev = input.evaluations.find((e) => e.modelId === cur);
    let reasonCode = "model_unavailable";
    if (ev && ev.rejectionReasons.length > 0) {
      reasonCode = ev.rejectionReasons.includes("model_down") ? "model_down" : `hard_constraint:${ev.rejectionReasons.join("+")}`;
    }
    return out({
      action: "forced_switch",
      selectedModel: top.modelId,
      reasonCode,
      explanation: `preferred model ${cur} cannot serve this request (${reasonCode}); switched to ${top.modelId}`,
      commit: true,
    });
  }

  const retained = moveToFront(ranking, cur);
  // Only avoided as targets when the truncation switch is on (it is the same opt-out).
  const truncatedModels = new Set(cfg.switching.switchOnTruncation ? (ctx.truncatedModels ?? []) : []);

  // The current model's previous agent turn was cut off at max_tokens: the reply was
  // already streamed, so the only recovery is a different model on this turn. Applies
  // to strict too (a forced switch, like a fallback). Never to a model that was itself
  // cut off in the recent window.
  if (cfg.switching.switchOnTruncation && ctx.lastTurnTruncated) {
    const target = ranking.find((r) => r.modelId !== cur && !truncatedModels.has(r.modelId));
    if (target) {
      return out(
        {
          action: "forced_switch",
          selectedModel: target.modelId,
          reasonCode: "length_truncation",
          explanation: `${cur}'s previous turn in this session was cut off at max_tokens with no tool calls; switched to ${target.modelId}`,
          commit: true,
        },
        moveToFront(ranking, target.modelId),
      );
    }
    return out(
      {
        action: "retain",
        selectedModel: cur,
        reasonCode: "length_truncation_no_alternative",
        explanation: `${cur}'s previous turn was cut off at max_tokens, but no other eligible model that wasn't also cut off in this session; keeping ${cur}`,
        commit: false,
      },
      retained,
    );
  }

  // The current model's previous turn failed after output had reached the client (for
  // example a stalled stream). That response could not be recovered in place, so the
  // client's retry must not go back to the same model. Strict too, like a fallback.
  const midStreamFailed = new Set(cfg.switching.switchOnMidStreamFailure ? (ctx.midStreamFailedModels ?? []) : []);
  if (cfg.switching.switchOnMidStreamFailure && ctx.lastTurnMidStreamFailure) {
    const target = ranking.find((r) => r.modelId !== cur && !midStreamFailed.has(r.modelId) && !truncatedModels.has(r.modelId));
    if (target) {
      return out(
        {
          action: "forced_switch",
          selectedModel: target.modelId,
          reasonCode: "mid_stream_failure",
          explanation: `${cur}'s previous turn in this session failed after its response had started streaming; switched to ${target.modelId}`,
          commit: true,
        },
        moveToFront(ranking, target.modelId),
      );
    }
    return out(
      {
        action: "retain",
        selectedModel: cur,
        reasonCode: "mid_stream_failure_no_alternative",
        explanation: `${cur}'s previous turn failed mid-stream, but no other eligible model that hasn't also failed in this session; keeping ${cur}`,
        commit: false,
      },
      retained,
    );
  }

  // R-48: the preferred model answered 429 for this model with a Retry-After that is not over.
  // Calling it again would only be refused, so this turn goes to another model; the preferred
  // model is kept (no commit) and used again once the hold ends. Strict too, like a fallback.
  const held = cfg.switching.avoidFailedModels ? (ctx.heldModels ?? {}) : {};
  const heldUntil = held[cur];
  if (heldUntil !== undefined) {
    const target = ranking.find((r) => r.modelId !== cur && held[r.modelId] === undefined && !midStreamFailed.has(r.modelId) && !truncatedModels.has(r.modelId));
    if (target) {
      return out(
        {
          action: "forced_switch",
          selectedModel: target.modelId,
          reasonCode: "preferred_rate_limited",
          explanation: `${cur} is rate-limited (per model) for about ${Math.max(1, Math.ceil((heldUntil - Date.now()) / 1000))} s more (Retry-After); this turn goes to ${target.modelId}, and ${cur} stays the preferred model`,
          commit: false,
        },
        moveToFront(ranking, target.modelId),
      );
    }
  }

  if (ctx.affinity === "strict") {
    return out(
      { action: "retain", selectedModel: cur, reasonCode: "strict_affinity", explanation: `strict affinity: keeping ${cur} (eligible)${top.modelId !== cur ? `; strategy preferred ${top.modelId}` : ""}`, commit: false },
      retained,
    );
  }

  // ---- adaptive ----
  const sw = cfg.switching;
  // A model that failed mid-stream in this session is no switch target for any reason.
  const switchable = ranking.filter((r) => r.modelId !== cur && !midStreamFailed.has(r.modelId));
  // R-48: nor, for an adaptive switch, is a model that failed before responding (or is held) in
  // the recent window: switching back to it is what made sessions oscillate.
  const failedModels = new Set(sw.avoidFailedModels ? [...(ctx.failedModels ?? []), ...Object.keys(held)] : []);
  const alternatives = switchable.filter((r) => !failedModels.has(r.modelId));
  if (switchable.length === 0) {
    return out({ action: "retain", selectedModel: cur, reasonCode: "no_alternative", explanation: `keeping ${cur}: no other eligible model`, commit: false }, retained);
  }
  const cands = new Map(input.candidates.map((c) => [c.modelId, c]));

  if (ctx.consecutiveFailuresCurrent >= sw.maxConsecutiveFailures) {
    // The current model keeps failing: leave it, preferably for a model that has not failed too.
    const target = alternatives[0] ?? switchable[0]!;
    return out(
      {
        action: "switch",
        selectedModel: target.modelId,
        reasonCode: "repeated_failures",
        explanation: `${cur} failed ${ctx.consecutiveFailuresCurrent} consecutive turns in this session (limit ${sw.maxConsecutiveFailures}); switched to ${target.modelId}`,
        commit: true,
      },
      moveToFront(ranking, target.modelId),
    );
  }

  // R-50: the anchor was taken from the prompt's wording on turn 1. If, within the first agent
  // turns and before any switch, the task turned out harder than that (its complexity level
  // rose, e.g. once the agent read the spec the prompt points at), follow the strategy's
  // choice now, without dwell or margin: once anchored, switching back up needs the margin.
  const level = input.request.analysis.complexity.level;
  if (
    sw.provisionalAnchorTurns > 0 &&
    ctx.turnsSinceSwitch === null &&
    ctx.turnsOnCurrentModel <= sw.provisionalAnchorTurns &&
    ctx.anchorComplexity !== null &&
    levelIndex(level) > levelIndex(ctx.anchorComplexity) &&
    top.modelId !== cur &&
    alternatives.some((a) => a.modelId === top.modelId)
  ) {
    return out(
      {
        action: "switch",
        selectedModel: top.modelId,
        reasonCode: "provisional_anchor",
        explanation: `the anchor on ${cur} was provisional (turn ${ctx.turnsOnCurrentModel} of ${sw.provisionalAnchorTurns}); complexity rose ${ctx.anchorComplexity} -> ${level}, so the session re-anchors on the strategy's choice ${top.modelId}`,
        commit: true,
      },
      ranking,
    );
  }

  // Absolute limit (request, then session config); otherwise a multiple of the current
  // model's own history, so a session does not stay on a model that has become much slower
  // than usual without the client having to set a limit.
  //
  // R-53: the relative limit judges what a turn's time says about the model, not how much it
  // wrote. In an agent session, writing a file is the slow turn by nature: 2,094 tokens at the
  // model's usual 51 tokens/s take 40 s, and that is not slowness. So, when the model has a
  // measured decode rate and every judged turn reported its output tokens, a turn's time
  // beyond decoding its output at that rate (time to first token, plus any slowdown) is
  // compared with the factor x the model's own time to first token (at least the floor).
  // Without that data, the whole turn is compared with the factor x its typical turn, as
  // before. The base is never this request's estimate: a small max_tokens on the next
  // request must not shrink the limit the earlier turns are judged against. An absolute
  // limit is a limit on the whole turn, as the client set it.
  //
  // Only turns since the model became current count (not its turns before a switch away and
  // back, nor the turn on which it was switched to and judged immediately).
  const absoluteLimit = input.request.constraints.maxLatencyMs ?? ctx.maxTurnLatencyMs ?? sw.maxTurnLatencyMs;
  const curCand = cands.get(cur);
  const curLatency = curCand?.latency;
  const turns = ctx.recentTurnsCurrent ?? ctx.recentLatenciesCurrentMs.map((latencyMs) => ({ latencyMs, outputTokens: null as number | null }));
  const lastTurns = turns.slice(-sw.latencyBreachTurns);
  const decode = curLatency?.source === "historical" ? curLatency.decodeMsPerToken : undefined;
  const byOutput =
    absoluteLimit === undefined && decode !== undefined && curLatency?.ttftMs !== undefined && lastTurns.length > 0 && lastTurns.every((t) => t.outputTokens !== null);
  const relativeBase = byOutput
    ? curLatency!.ttftMs!
    : curLatency && curLatency.source !== "config_fallback"
      ? (curLatency.typicalTurnMs ?? curLatency.expectedMs / (curLatency.healthPenaltyFactor || 1))
      : undefined;
  const scaledLimit = relativeBase !== undefined ? Math.round(relativeBase * sw.relativeTurnLatencyFactor) : undefined;
  const relativeLimit =
    absoluteLimit === undefined && sw.relativeTurnLatencyFactor > 0 && scaledLimit !== undefined ? Math.max(sw.relativeTurnLatencyFloorMs, scaledLimit) : undefined;
  const limitIsFloor = relativeLimit !== undefined && scaledLimit !== undefined && scaledLimit < sw.relativeTurnLatencyFloorMs;
  const latencyLimit = absoluteLimit ?? relativeLimit;
  if (latencyLimit !== undefined && turns.length >= sw.latencyBreachTurns) {
    const judged = lastTurns.map((t) => (byOutput ? Math.max(0, Math.round(t.latencyMs - t.outputTokens! * decode!)) : t.latencyMs));
    // The alternative must be faster on the same expected output as the current model's (its
    // own estimate may be for a much shorter reply, e.g. the category default).
    const curOut = curCand?.estimatedOutputTokens;
    const estAtCurOutput = (id: string): number | undefined => {
      const c = cands.get(id);
      if (!c) return undefined;
      const l = c.latency;
      if (curOut === undefined || c.estimatedOutputTokens === undefined || l.decodeMsPerToken === undefined) return l.expectedMs;
      return Math.round(l.expectedMs + (curOut - c.estimatedOutputTokens) * l.decodeMsPerToken * (l.healthPenaltyFactor || 1));
    };
    const curEst = curLatency?.expectedMs;
    const fasterAlt = alternatives.find((a) => {
      const e = estAtCurOutput(a.modelId);
      return e !== undefined && curEst !== undefined && e < curEst;
    });
    if (judged.every((l) => l > latencyLimit) && fasterAlt) {
      const what = absoluteLimit !== undefined ? "" : limitIsFloor ? " (the relative limit's floor)" : byOutput ? ` (${sw.relativeTurnLatencyFactor}x its time to first token)` : ` (${sw.relativeTurnLatencyFactor}x its typical turn latency)`;
      const measured = byOutput
        ? `beyond decoding their output at its usual rate (${judged.join(", ")} ms of ${lastTurns.map((t) => t.latencyMs).join(", ")} ms for ${lastTurns.map((t) => t.outputTokens).join(", ")} output tokens)`
        : `(${judged.join(", ")} ms)`;
      return out(
        {
          action: "switch",
          selectedModel: fasterAlt.modelId,
          reasonCode: "latency_exceeded",
          explanation: `${cur} exceeded the ${latencyLimit} ms turn latency limit${what} on its last ${sw.latencyBreachTurns} turns ${measured}; switched to ${fasterAlt.modelId} (estimated ${estAtCurOutput(fasterAlt.modelId)} ms vs ${curEst} ms${curOut !== undefined ? ` for ${curOut} output tokens` : ""})`,
          commit: true,
        },
        moveToFront(ranking, fasterAlt.modelId),
      );
    }
  }

  if (top.modelId === cur) {
    return out({ action: "retain", selectedModel: cur, reasonCode: "strategy_agrees", explanation: `keeping ${cur}: strategy also ranks it first`, commit: false }, retained);
  }

  const advantage = strategyAdvantage(input.strategy, top, curRanked, cands);
  let threshold = sw.margins[input.strategy as keyof typeof sw.margins] ?? sw.margins.balanced;
  const adjust: string[] = [];
  const change = persistentPhaseChange(input.phase, ctx, sw);
  if (change) adjust.push(`phase ${change.from} -> ${change.to}${sw.phaseChangeMinTurns > 1 ? ` (held ${sw.phaseChangeMinTurns} turns)` : ""}`);
  const jump = ctx.anchorComplexity === null ? 0 : Math.abs(levelIndex(input.request.analysis.complexity.level) - levelIndex(ctx.anchorComplexity));
  if (jump >= sw.complexityJumpLevels) adjust.push(`complexity ${ctx.anchorComplexity} -> ${input.request.analysis.complexity.level}`);
  if (adjust.length) threshold = round(threshold * sw.phaseChangeMarginFactor);

  const blockedBy: string[] = [];
  if (cfg.switching.switchOnTruncation && truncatedModels.has(top.modelId)) blockedBy.push(`${top.modelId} was cut off at max_tokens earlier in this session`);
  if (midStreamFailed.has(top.modelId)) blockedBy.push(`${top.modelId} failed mid-stream earlier in this session`);
  else if (failedModels.has(top.modelId)) blockedBy.push(`${top.modelId} failed before responding earlier in this session (recent window)`);
  if (advantage === null) blockedBy.push("advantage not comparable for this strategy");
  else if (advantage <= threshold) blockedBy.push(`advantage ${advantage} <= margin ${threshold}`);
  // Stay-only (#137): adds a reason to keep the current model on a voluntary switch; forced
  // switches (failures, model down, latency, cut-offs) returned above and are never blocked.
  if (cfg.cacheAwareSwitching) {
    const cache = cacheSwitchCheck(ctx.cachedPrefixTokensCurrent ?? null, cands.get(cur), cands.get(top.modelId));
    if (cache && !cache.worthIt) blockedBy.push(cache.reason);
  }
  if (ctx.turnsOnCurrentModel < sw.minDwellTurns) blockedBy.push(`dwell ${ctx.turnsOnCurrentModel} < ${sw.minDwellTurns} turns`);
  if (ctx.turnsSinceSwitch !== null && ctx.turnsSinceSwitch < sw.cooldownTurns) blockedBy.push(`cooldown: ${ctx.turnsSinceSwitch} < ${sw.cooldownTurns} turns since last switch`);

  if (blockedBy.length === 0) {
    return out(
      {
        action: "switch",
        selectedModel: top.modelId,
        reasonCode: "quality_advantage",
        explanation: `switched ${cur} -> ${top.modelId}: ${input.strategy} advantage ${advantage} > margin ${threshold}${adjust.length ? ` (margin reduced: ${adjust.join(", ")})` : ""}`,
        advantage,
        threshold,
        commit: true,
      },
      ranking,
    );
  }
  return out(
    {
      action: "retain",
      selectedModel: cur,
      reasonCode: "retain_hysteresis",
      explanation: `keeping ${cur} over ${top.modelId}: ${blockedBy.join("; ")}${adjust.length ? ` (margin reduced: ${adjust.join(", ")})` : ""}`,
      advantage,
      threshold,
      commit: false,
    },
    retained,
  );
}
