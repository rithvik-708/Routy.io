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
    priorToolCalls: z.number().default(0.5),
    structuredOutput: z.number().default(0.5),
    fileReferences: z.number().default(0.75),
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
    /** Latency used until enough historical observations exist. */
    fallbackLatencyMs: z.number().positive().optional(),
  })
  .strict();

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

    safeDefaultModel: z.string().min(1).optional(),
    /** Bounds async routing work (strategy/predictor). Sync work is bounded by scan limits. */
    routingTimeoutMs: z.number().int().positive().default(250),

    fallback: z
      .object({
        enabled: z.boolean().default(true),
        /** Extra models to try after the selected one fails before any response bytes. */
        maxAttempts: z.number().int().min(0).max(3).default(1),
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
      })
      .strict()
      .prefault({}),

    stats: z
      .object({
        windowHours: z.number().positive().default(24 * 7),
        refreshMs: z.number().int().positive().default(60_000),
        minSamples: z.number().int().positive().default(5),
        inMemoryWindowSize: z.number().int().positive().default(500),
      })
      .strict()
      .prefault({}),

    health: z
      .object({
        /** A down model is excluded for this long after its last failure, then half-open. */
        cooldownMs: z.number().int().nonnegative().default(30_000),
        degradedLatencyFactor: z.number().min(1).default(1.25),
        downLatencyFactor: z.number().min(1).default(2.0),
      })
      .strict()
      .prefault({}),

    defaultFallbackLatencyMs: z.number().positive().default(8_000),
    models: z.record(z.string(), modelRoutingSchema).default({}),
  })
  .strict();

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
  return parseRoutingConfig(json, `routing configuration in ${abs}`);
}
