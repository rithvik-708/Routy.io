import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ConfigError } from "../../config/env.js";
import { COMPLEXITY_LEVELS, TASK_CATEGORIES } from "./routing.types.js";

const categoryRecord = <T extends z.ZodType>(value: T) => z.partialRecord(z.enum(TASK_CATEGORIES), value);
const levelRecord = (fallback: Record<(typeof COMPLEXITY_LEVELS)[number], number>) =>
  z
    .object({
      low: z.number().nonnegative(),
      medium: z.number().nonnegative(),
      high: z.number().nonnegative(),
      very_high: z.number().nonnegative(),
    })
    .strict()
    .default(fallback);

export const STRATEGY_NAMES = ["balanced", "cheapest", "quality_first", "fixed", "research"] as const;
export type StrategyName = (typeof STRATEGY_NAMES)[number];

/** Weights of the transparent complexity score. Every contribution is reported as a reason. */
const complexityWeightsSchema = z
  .object({
    codeGeneration: z.number().default(2.0),
    containsCode: z.number().default(1.0),
    debugging: z.number().default(1.5),
    codeReview: z.number().default(1.0),
    advancedTopic: z.number().default(1.5),
    generalReasoning: z.number().default(1.5),
    reasoningInstructions: z.number().default(0.75),
    mathematics: z.number().default(1.5),
    perExtraSubtask: z.number().default(0.75),
    maxSubtaskContribution: z.number().default(3.0),
    toolsAvailable: z.number().default(1.0),
    /**
     * Every agent turn after the first has prior tool calls, so this said nothing about the
     * task: at 0.5 it took the field test's 3.0 tasks to exactly the high threshold on turn 2,
     * and an easy task moved to the reasoning model on a signal every agent turn has (R-50).
     * 0 by default; what the agent reads (conversation size, failing tests, a referenced spec)
     * carries the task's difficulty instead.
     */
    priorToolCalls: z.number().default(0),
    structuredOutput: z.number().default(0.5),
    fileReferences: z.number().default(0.75),
    /** The latest tool results report failing tests (R-41). */
    toolOutputFailingTests: z.number().default(0.75),
    inputOver2kTokens: z.number().default(0.5),
    inputOver8kTokens: z.number().default(1.5),
    inputOver32kTokens: z.number().default(2.5),
  })
  .strict()
  .prefault({});

const modelRoutingSchema = z
  .object({
    /** Provisional tier; maps to tierScores. A heuristic prior, not measured correctness. */
    tier: z.string().min(1).optional(),
    /**
     * Latency used until enough historical observations exist, for a small prompt: the
     * prompt-size term (fallbackPerInputTokenMs x input tokens) is added to it.
     */
    fallbackLatencyMs: z.number().positive().optional(),
    /** Per-input-token time added to fallbackLatencyMs (prefill). Default: see defaultFallbackPerInputTokenMs. */
    fallbackPerInputTokenMs: z.number().nonnegative().optional(),
    /**
     * Operator-declared relative cost per token (unitless, compared only between models),
     * for models without verified pricing. A declared proxy, never a price: the cheapest
     * strategy ranks by it when no eligible model has a verified price, and it is never
     * reported as money.
     */
    relativeCost: z.number().positive().optional(),
  })
  .strict();

export const SESSION_AFFINITY_MODES = ["strict", "adaptive", "disabled"] as const;
export type SessionAffinityMode = (typeof SESSION_AFFINITY_MODES)[number];

export const TASK_PHASES = [
  "planning",
  "repository_exploration",
  "code_analysis",
  "implementation",
  "debugging",
  "testing",
  "review",
  "completion",
  "unknown",
] as const;
export type TaskPhase = (typeof TASK_PHASES)[number];

/**
 * Session-aware routing. Thresholds are set from first principles (documented in
 * docs/SESSION_ROUTING.md), not tuned on benchmark holdout data.
 */
const sessionConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /**
     * Client headers accepted as a session id after routing.session_id and
     * X-Routy-Session-ID, in order. Lower-case names. Only headers known to carry a
     * stable per-conversation id belong here:
     * - x-opencode-session-id: OpenCode 2.x and 1.19.x (checked with 2.2.6, 2.4.5, 1.19.6);
     * - x-session-affinity, x-session-id: OpenCode 1.18.x sends its session id only in these
     *   two to a provider that is not its own (checked with 1.18.18). OpenCode fills them with
     *   parentID ?? fork.sessionID ?? id, so a subagent shares its parent's session there.
     */
    clientHeaders: z
      .array(z.string().regex(/^[a-z0-9-]{1,64}$/))
      .max(8)
      .default(["x-opencode-session-id", "x-session-affinity", "x-session-id"]),
    defaultAffinity: z.enum(SESSION_AFFINITY_MODES).default("adaptive"),
    /**
     * Optional affinity for chat sessions (auto requests without tools) when the client sets none,
     * e.g. "strict" to keep a conversation, and its prompt-cache prefix, on one model (#137).
     * Unset: chat uses defaultAffinity, as before.
     */
    chatDefaultAffinity: z.enum(SESSION_AFFINITY_MODES).optional(),
    /**
     * Keep the current model when a voluntary switch would not save more than the prompt-cache
     * loss (#137). Only ever adds a reason to stay; never blocks a forced switch, and only acts
     * when the current model has a cache-read price and the alternative is cheaper. Off by default:
     * opt in per deployment.
     */
    cacheAwareSwitching: z.boolean().default(false),
    /**
     * Only a request that carries tool definitions (an agent turn) may set a
     * session's first preferred model. Side requests (e.g. a client's title
     * generation sharing the session id) are routed per request until then.
     */
    anchorRequiresTools: z.boolean().default(true),
    idleTimeoutMs: z.number().int().positive().default(30 * 60_000),
    maxLifetimeMs: z.number().int().positive().default(24 * 3_600_000),
    /** Bound on a session lookup that misses the in-process cache (DB read). */
    lookupTimeoutMs: z.number().int().positive().default(50),
    cacheMaxEntries: z.number().int().positive().default(10_000),
    /**
     * Sessions held in memory at most. A new session first evicts idle cached ones (they are
     * persisted); only when this many have a request in flight or a write pending is it
     * routed per request (capacity).
     */
    maxActiveSessions: z.number().int().positive().default(10_000),
    sweepIntervalMs: z.number().int().nonnegative().default(60_000),
    /** Sessions that ended more than this many days ago are deleted (by the sweeper, about once per cleanupIntervalMs). */
    retentionDays: z.number().int().positive().default(30),
    cleanupIntervalMs: z.number().int().positive().default(24 * 3_600_000),
    /** Turns kept in the per-session ring buffer (structured telemetry only). */
    recentWindow: z.number().int().min(2).max(50).default(8),
    /**
     * Once the session has this many recent turns with provider-reported output tokens,
     * their average is the expected output length for its next request (before model x
     * category history and the category default). 0 disables.
     */
    outputPriorMinTurns: z.number().int().nonnegative().default(3),
    /** After this many consecutive store failures, skip store reads for breakerCooldownMs. */
    breakerFailures: z.number().int().positive().default(3),
    breakerCooldownMs: z.number().int().nonnegative().default(30_000),
    switching: z
      .object({
        /** Minimum advantage of the best alternative over the current model, per strategy (strategy utility units). */
        margins: z
          .object({
            balanced: z.number().nonnegative().default(0.15),
            quality_first: z.number().nonnegative().default(0.05),
            /** Relative known-cost saving (0.2 = 20% cheaper). */
            cheapest: z.number().nonnegative().default(0.2),
            research: z.number().nonnegative().default(0.1),
          })
          .strict()
          .prefault({}),
        /** Turns on the current model before a non-forced switch is considered. */
        minDwellTurns: z.number().int().nonnegative().default(2),
        /** Turns after a switch during which no further non-forced switch happens. */
        cooldownTurns: z.number().int().nonnegative().default(3),
        /** Consecutive in-session failures of the current model that justify switching (adaptive). */
        maxConsecutiveFailures: z.number().int().positive().default(2),
        /**
         * When the session's previous agent turn on the preferred model was cut off at
         * max_tokens (finish_reason=length, no tool calls), move to another eligible model
         * on the next turn as a forced switch (strict and adaptive), and don't switch back
         * to a model that was cut off while it is in the recent window. Boolean on purpose:
         * no tuned threshold.
         */
        switchOnTruncation: z.boolean().default(true),
        /**
         * When the session's previous turn on the preferred model failed mid-stream for a
         * provider reason (stall, network error, upstream error after output had reached
         * the client), move to another eligible model on the next turn as a forced switch
         * (strict and adaptive), and don't switch back to a model that failed mid-stream
         * while it is in the recent window. A mid-stream failure cannot be recovered
         * inside the response, so this is what makes the client's retry land elsewhere.
         */
        switchOnMidStreamFailure: z.boolean().default(true),
        /**
         * Remember pre-response failures in the session (R-48). A model that failed before
         * responding (first-byte timeout, 5xx, network error, per-model 429) in the recent
         * window is no adaptive switch target (latency_exceeded, quality_advantage), the same
         * rule cut-off and mid-stream-failed models follow. A model held by a per-model 429's
         * Retry-After is not routed to until the hold ends, even when it is the preferred
         * model: that turn goes to another model and the preferred model is kept. Boolean on
         * purpose: no tuned threshold.
         */
        avoidFailedModels: z.boolean().default(true),
        /** Consecutive turns above the latency limit that justify switching (adaptive). */
        latencyBreachTurns: z.number().int().positive().default(2),
        /** Session-level per-turn latency limit; the request's max_latency_ms takes precedence. */
        maxTurnLatencyMs: z.number().int().positive().optional(),
        /**
         * Without an absolute limit (request max_latency_ms or maxTurnLatencyMs), a turn
         * breaches when it takes more than this many times the current model's expected
         * latency from its own history (not from the config fallback). 0 disables.
         */
        relativeTurnLatencyFactor: z.number().nonnegative().default(2),
        /**
         * The relative limit is never below this: turns that are a few seconds long vary by
         * more than 2x on their own, and that noise must not switch models.
         */
        relativeTurnLatencyFloorMs: z.number().int().nonnegative().default(10_000),
        /**
         * The session's first anchor is provisional for this many requests (R-50). It is taken
         * on turn 1 from the prompt's wording, before the agent has read the workspace; if the
         * task's complexity level has risen above the anchor's by then (a spec read, a large
         * conversation), the session re-anchors once on the strategy's choice, with no dwell
         * or margin (action switch, reason provisional_anchor). Only before the session's
         * first switch. 0 disables.
         */
        provisionalAnchorTurns: z.number().int().nonnegative().default(3),
        /** A complexity change of at least this many levels counts as a task change. */
        complexityJumpLevels: z.number().int().positive().default(2),
        /** Margin multiplier when the task phase or complexity changes meaningfully. */
        phaseChangeMarginFactor: z.number().min(0).max(1).default(0.5),
        /** Minimum heuristic phase confidence for a phase change to count. */
        phaseChangeMinConfidence: z.number().min(0).max(1).default(0.5),
        /**
         * A phase change counts (reduces the margin) only once the new phase has held for this
         * many turns in a row, this request included (R-51): the phase label changed on 70% of
         * agent turns, so without it the margin was halved most of the time. 1 = any change.
         */
        phaseChangeMinTurns: z.number().int().min(1).max(8).default(2),
        /**
         * Moves between the agent loop's phases (code_analysis, implementation, testing,
         * debugging) are not task changes: an agent reads, edits, tests and fixes in a loop.
         * Only transitions in or out of the loop (planning -> implementation, testing ->
         * completion, review ...) reduce the margin (R-51).
         */
        ignoreAgentLoopPhaseChanges: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .prefault({});

/** Deterministic agent task-phase classification (no model calls). */
const lifecycleConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Tool-name patterns (case-insensitive substrings or exact names) per tool kind. */
    toolKinds: z
      .object({
        search: z.array(z.string().min(1)).default(["glob", "grep", "list", "ls", "find", "search", "list_files", "codesearch"]),
        read: z.array(z.string().min(1)).default(["read", "read_file", "view", "cat", "open"]),
        write: z.array(z.string().min(1)).default(["write", "edit", "patch", "apply_patch", "multiedit", "write_file", "replace", "create_file"]),
        exec: z.array(z.string().min(1)).default(["bash", "shell", "run", "run_tests", "exec", "terminal", "command"]),
        plan: z.array(z.string().min(1)).default(["todowrite", "todoread", "todo", "plan", "task"]),
      })
      .strict()
      .prefault({}),
    /**
     * Per-phase multiplier on the quality term of balanced routing. Ships neutral
     * (1.0 everywhere): "phase X favours model Y" is a hypothesis to evaluate, not a fact.
     */
    phaseQualityMultiplier: z.partialRecord(z.enum(TASK_PHASES), z.number().min(0).max(4)).default({}),
  })
  .strict()
  .prefault({});

export const routingConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Public model ids that mean "let Routy choose". The first one is listed in GET /v1/models. */
    autoModelIds: z.array(z.string().min(1)).min(1).default(["auto", "routy/auto"]),
    defaultStrategy: z.enum(["balanced", "cheapest", "quality_first", "research"]).default("balanced"),
    /** Mode for requests naming an explicit model. "shadow" evaluates routing without changing execution. */
    explicitModelMode: z.enum(["fixed", "shadow"]).default("fixed"),
    shadowSampleRate: z.number().min(0).max(1).default(0.1),

    policy: z
      .object({
        allowClientStrategy: z.boolean().default(true),
        allowedStrategies: z.array(z.enum(["balanced", "cheapest", "quality_first", "research"])).default(["balanced", "cheapest", "quality_first"]),
        allowClientConstraints: z.boolean().default(true),
        allowClientShadow: z.boolean().default(true),
        /** Clients may set routing.session_affinity. */
        allowClientAffinity: z.boolean().default(true),
        /**
         * Clients may send routing.fallback_models with an explicit model: an opt-in list
         * of models to try when the requested one fails before responding.
         */
        allowClientFallbackModels: z.boolean().default(true),
        /** Administrator limits. Client constraints can only tighten these. */
        hardLimits: z
          .object({
            maxEstimatedCostUsd: z.number().positive().optional(),
            maxLatencyMs: z.number().positive().optional(),
            minQualityScore: z.number().min(0).max(1).optional(),
            excludedProviderIds: z.array(z.string()).default([]),
            excludedModelIds: z.array(z.string()).default([]),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),

    /** Routy Cloud only. */
    cloud: z
      .object({
        /**
         * Mode auto, a request that names a model: how much lower than the named model's another
         * model's estimated quality may be (0-1 scale) and still be served in its place. 0 = not at all.
         */
        maxQualityDrop: z.number().min(0).max(1).default(0),
        /**
         * The same: only replace a named model when both qualities are measured (benchmark scores or
         * live checks), not guessed from the models' tiers. Tiers give every "large" model one score,
         * so without this every request for one goes to the cheapest "large" model.
         */
        requireMeasuredQuality: z.boolean().default(true),
      })
      .strict()
      .prefault({}),

    safeDefaultModel: z.string().min(1).optional(),
    /** Bounds async routing work (strategy/predictor). Sync work is bounded by scan limits. */
    routingTimeoutMs: z.number().int().positive().default(250),

    fallback: z
      .object({
        enabled: z.boolean().default(true),
        /** Extra models to try after the selected one fails before any response bytes. */
        maxAttempts: z.number().int().min(0).max(3).default(1),
        /**
         * Non-streaming automatic routing only: an agent turn whose reply was cut off at
         * the token limit (finish_reason=length, no tool calls) is discarded and the next
         * ranked model is tried, within maxAttempts. Nothing has reached the client yet.
         * Streaming replies are already delivered and cannot be replaced. The client's
         * max_tokens is never changed.
         */
        onTruncation: z.boolean().default(true),
        /**
         * Streaming agent turns (the request carries tools) while another model can still be
         * tried: reasoning deltas are held back, not sent, until the first content or
         * tool-call delta, so a stall or a reasoning-only cut-off before that point can still
         * fall back (R-40). A reply that has only reasoned for this long is abandoned and the
         * next model tried: a per-turn cap on reasoning without output. 0 sends reasoning at
         * once, as before (no hold, no cap).
         */
        reasoningHoldMs: z.number().int().nonnegative().default(120_000),
        /**
         * Automatic routing, agent turns (R-54): a reply that writes its tool call as text (tool-call
         * markup in the content, no structured tool call) is discarded and the next ranked model
         * tried, within maxAttempts, while nothing has reached the client: a non-streaming reply,
         * or a streamed one while its start is still held (reasoningHoldMs > 0: content that
         * starts with tool-call markup is held to the end of the reply). Otherwise it is served
         * and recorded as a failed turn.
         */
        onTextToolCall: z.boolean().default(true),
      })
      .strict()
      .prefault({}),

    unknownCost: z
      .object({
        /** exclude_when_constrained: unknown-cost models are rejected when a cost limit applies. */
        whenCostConstrained: z.enum(["exclude"]).default("exclude"),
        /** Utility penalty for unknown cost in balanced routing when some candidates have known cost. */
        penalty: z.number().min(0).max(1).default(0.05),
      })
      .strict()
      .prefault({}),

    balanced: z
      .object({
        qualityWeight: z.number().nonnegative().default(1.0),
        costWeight: z.number().nonnegative().default(0.3),
        latencyWeight: z.number().nonnegative().default(0.2),
        reliabilityWeight: z.number().nonnegative().default(0.2),
        preferredProviderBonus: z.number().nonnegative().default(0.05),
        /** Quality weight multiplier per complexity: simple tasks favour speed/cost. */
        complexityQualityMultiplier: levelRecord({ low: 0.25, medium: 1.0, high: 2.5, very_high: 4.0 }),
      })
      .strict()
      .prefault({}),

    complexity: z
      .object({
        weights: complexityWeightsSchema,
        thresholds: z
          .object({ medium: z.number().default(1.5), high: z.number().default(3.5), very_high: z.number().default(6.0) })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),

    outputLength: z
      .object({
        baseTokensByCategory: categoryRecord(z.number().int().positive()).default({}),
        complexityMultiplier: levelRecord({ low: 0.6, medium: 1.0, high: 1.6, very_high: 2.2 }),
        lowerBoundFactor: z.number().positive().default(0.3),
        upperBoundFactor: z.number().positive().default(3.0),
      })
      .strict()
      .prefault({}),

    features: z
      .object({
        /** Characters scanned per message (head + tail) for pattern signals. Totals still count everything. */
        maxScanCharsPerMessage: z.number().int().positive().default(8_000),
        /** Characters scanned across the whole request for context-wide signals. */
        maxScanCharsTotal: z.number().int().positive().default(64_000),
        charsPerToken: z.number().positive().default(4),
        longContextTokens: z.number().int().positive().default(16_000),
      })
      .strict()
      .prefault({}),

    quality: z
      .object({
        tierScores: z.record(z.string(), z.number().min(0).max(1)).default({ small: 0.55, medium: 0.65, large: 0.75 }),
        minSamples: z.number().int().positive().default(3),
        /** Pseudo-count pulling benchmark pass rates toward the tier prior. */
        priorStrength: z.number().nonnegative().default(2),
        /**
         * Scale each candidate's quality by (1 - cut-off rate) of its recent agent turns:
         * a reply cut off at the token limit is not a usable answer. Uses the rate for the
         * request's task category when it has stats.minSamples samples, else the model's
         * overall rate, else no adjustment. Boolean on purpose: no tuned threshold.
         */
        truncationAdjustment: z.object({ enabled: z.boolean().default(true) }).strict().prefault({}),
        /**
         * Live quality checks (#139). Off by default. When on, a sample of routed requests without
         * tools is replayed off the request path on `baselineModel`, a `judgeModel` scores the
         * served answer against the baseline's (the audit rubric), and the pass counts feed routing:
         * a model's live pass rate for a category (once it has `minSamples` checks) is used before
         * benchmark scores. Sampled content goes to the baseline and judge models only; just the
         * scores are stored (quality_checks table). Their calls count toward the daily spend cap.
         */
        live: z
          .object({
            enabled: z.boolean().default(false),
            /** Share of eligible requests checked (0.01-0.05 is typical). */
            sampleRate: z.number().min(0).max(1).default(0.02),
            /** Public model ids. Both are required when enabled. */
            baselineModel: z.string().min(1).optional(),
            judgeModel: z.string().min(1).optional(),
            /** A judge score (1-5) at or above this passes. */
            passScore: z.number().int().min(1).max(5).default(4),
            minSamples: z.number().int().positive().default(5),
            /** Checks waiting at once; more are dropped (never queued without bound). */
            maxQueue: z.number().int().positive().default(20),
            /** Warn in the log when a model's pass rate for a category falls below this. */
            alertBelow: z.number().min(0).max(1).default(0.6),
          })
          .strict()
          .refine((l) => !l.enabled || (l.baselineModel !== undefined && l.judgeModel !== undefined), "quality.live needs baselineModel and judgeModel when enabled")
          .prefault({}),
      })
      .strict()
      .prefault({}),

    stats: z
      .object({
        /** Long window: output-length priors and cut-off rates. */
        windowHours: z.number().positive().default(24 * 7),
        /**
         * Recent window: success rate and latency. Short, so a failure in the last hour
         * moves routing within minutes and an old outage stops counting after a few hours.
         */
        recentWindowHours: z.number().positive().default(6),
        /** How often the recent part is recomputed (Postgres). */
        refreshMs: z.number().int().positive().default(60_000),
        /** How often the long-window part is recomputed (Postgres). */
        longRefreshMs: z.number().int().positive().default(900_000),
        minSamples: z.number().int().positive().default(5),
        inMemoryWindowSize: z.number().int().positive().default(500),
        /** TELEMETRY_SINK=log: rebuild the in-memory stats snapshot at most this often (0 = after every change). */
        inMemoryRebuildMs: z.number().int().nonnegative().default(1_000),
      })
      .strict()
      .prefault({}),

    health: z
      .object({
        /**
         * A down model is excluded for this long after its last failure, then half-open: one
         * probe request at a time. Each failed probe doubles the cooldown, up to maxCooldownMs.
         */
        cooldownMs: z.number().int().nonnegative().default(30_000),
        maxCooldownMs: z.number().int().nonnegative().default(300_000),
        /** A probe claim that has not been resolved by an outcome within this long lapses. */
        probeTimeoutMs: z.number().int().positive().default(180_000),
        /**
         * A model whose recent success rate (stats.minSamples or more calls) is below this
         * is excluded while a model above it is eligible. 0 disables the floor.
         */
        minSuccessRate: z.number().min(0).max(1).default(0.5),
        degradedLatencyFactor: z.number().min(1).default(1.25),
        downLatencyFactor: z.number().min(1).default(2.0),
      })
      .strict()
      .prefault({}),

    defaultFallbackLatencyMs: z.number().positive().default(8_000),
    /**
     * Prefill time per input token added to a model's configured fallback latency, so an
     * estimate without history grows with the prompt like a measured one does (R-39). Used
     * when the model sets no fallbackPerInputTokenMs and no model with history has a
     * prompt-size fit (otherwise the median of the measured slopes is used). 0.1 ms/token:
     * the 2026-12-06 OpenCode validation on NIM averaged 2.2 s to first token at about
     * 17.6K input tokens.
     */
    defaultFallbackPerInputTokenMs: z.number().nonnegative().default(0.1),
    models: z.record(z.string(), modelRoutingSchema).default({}),

    // ---- Phase 3: session-aware routing ----
    session: sessionConfigSchema,
    lifecycle: lifecycleConfigSchema,
  })
  .strict();

export type SessionConfig = RoutingConfig["session"];
export type LifecycleConfig = RoutingConfig["lifecycle"];

export type RoutingConfig = z.infer<typeof routingConfigSchema>;
export type RoutingConfigInput = z.input<typeof routingConfigSchema>;

export const DEFAULT_OUTPUT_TOKENS: Record<(typeof TASK_CATEGORIES)[number], number> = {
  simple_qa: 150,
  general_reasoning: 500,
  coding: 600,
  code_generation: 900,
  code_debugging: 700,
  code_review: 600,
  mathematics: 500,
  summarization: 300,
  data_extraction: 300,
  tool_orchestration: 250,
  long_context: 500,
  structured_output: 300,
  unknown: 400,
};

export function parseRoutingConfig(input: unknown, source = "routing config"): RoutingConfig {
  const parsed = routingConfigSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`Invalid ${source}:\n${lines.join("\n")}`);
  }
  return parsed.data;
}

/** Load config/routing.json. A missing file means "all defaults". */
export function loadRoutingConfigFile(path: string): RoutingConfig {
  const abs = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch {
    return parseRoutingConfig({});
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`Routing configuration file ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  // A top-level "$comment" documents the file; it is not a setting.
  if (json && typeof json === "object" && !Array.isArray(json) && "$comment" in json) {
    const { $comment: _comment, ...rest } = json as Record<string, unknown>;
    json = rest;
  }
  return parseRoutingConfig(json, `routing configuration in ${abs}`);
}
