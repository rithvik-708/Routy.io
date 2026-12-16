# ROUTY — PHASE 2 IMPLEMENTATION
# INTELLIGENT INFERENCE ROUTING ENGINE (IRE)

You are acting as a senior AI infrastructure engineer, backend architect, and machine learning systems engineer.

Your task is to extend the existing Routy inference gateway by implementing Phase 2: the Intelligent Inference Routing Engine.

This is an extension of an already working system.

DO NOT rewrite Phase 1.

DO NOT replace the existing gateway architecture.

DO NOT break existing OpenAI-compatible APIs, streaming, tool calls, provider integrations, telemetry persistence, or OpenCode compatibility.

Your responsibility is to build an intelligent, measurable, extensible routing system on top of the existing infrastructure.

The ultimate objective is to move Routy from explicit model selection to workload-aware inference optimization.

---

# 1. EXISTING SYSTEM CONTEXT

Routy Phase 1 is already implemented and committed.

Existing stack:

- TypeScript
- Node.js
- Fastify
- Zod
- Pino
- Drizzle ORM
- PostgreSQL
- Vitest
- pnpm

Existing functionality:

1. POST /v1/chat/completions.
2. Normal and streaming inference.
3. OpenAI-compatible API.
4. OpenAI-compatible provider adapter.
5. NVIDIA NIM provider adapter.
6. Model registry.
7. Provider registry.
8. Model aliases.
9. Capability checks.
10. API-key authentication.
11. Request validation.
12. Error normalization.
13. Upstream timeouts.
14. Client-disconnect cancellation.
15. Limited retries for non-streaming requests.
16. PostgreSQL telemetry persistence.
17. Token usage tracking.
18. Reasoning-token tracking where available.
19. Latency tracking.
20. Time-to-first-token tracking.
21. Tool-call tracking.
22. Estimated cost calculation.
23. GET /v1/models.
24. GET /health.
25. OpenCode integration.

The existing system has passed:

- Production build and typecheck.
- 139 automated tests.
- 12 live NVIDIA NIM smoke checks.
- Real OpenCode coding-agent integration.
- A real TypeScript coding task with 10 passing tests.

The existing repository is the source of truth.

Before implementing anything, inspect the actual source code, database schema, model configuration, provider interfaces, telemetry implementation, and tests.

Do not assume that this document describes every existing implementation detail.

---

# 2. PRODUCT OBJECTIVE

Routy is an intelligent inference infrastructure platform.

Its long-term goal is to optimize:

COST PER SUCCESSFULLY COMPLETED AI TASK.

Traditional LLM gateways route requests based on explicit model selection, availability, or static policies.

Routy should eventually make model-selection decisions based on:

- Predicted response correctness.
- Task complexity.
- Task category.
- Expected output length.
- Input context size.
- Tool-calling requirements.
- Model capabilities.
- Inference cost.
- Expected latency.
- Historical model performance.

The routing engine should select a model that offers the best expected outcome under the request's constraints.

A cheap model is not automatically a good choice.

A powerful model is not automatically the best choice.

The objective is to maximize expected task quality while controlling inference expenditure and latency.

For Phase 2, implement a deterministic routing foundation and an experimental intelligent routing interface.

Do not pretend that an untrained model can accurately predict correctness.

---

# 3. PHASE 2 HIGH-LEVEL SCOPE

Implement these major components:

1. Routing configuration.
2. Routing API and request policies.
3. Request feature extraction.
4. Task classification.
5. Request complexity estimation.
6. Model capability filtering.
7. Model candidate generation.
8. Cost estimation before inference.
9. Latency estimation.
10. Deterministic routing strategy.
11. Routing decision engine.
12. Research-model integration interface.
13. Routing decision telemetry.
14. Shadow routing mode.
15. Fallback and reliability policies.
16. Routing analytics.
17. Benchmarking infrastructure.
18. Tests and documentation.

Keep the existing inference gateway as the execution layer.

The routing engine should determine which model to use, then delegate inference to the existing orchestration and provider systems.

Do not duplicate provider execution logic.

---

# 4. CORE ARCHITECTURAL PRINCIPLE

Separate routing decisions from inference execution.

Introduce a new abstraction:

```typescript
interface RoutingStrategy {
  readonly name: string;

  route(
    request: RoutingRequest,
    candidates: ModelCandidate[]
  ): Promise<RoutingDecision>;
}
```

The routing engine must not make direct provider API calls.

Its responsibility ends when it produces a valid routing decision.

The existing inference orchestrator remains responsible for executing the selected model.

Recommended execution flow:

```text
Incoming API Request
        |
        v
Authentication
        |
        v
Request Validation
        |
        v
Routing Mode Resolution
        |
        v
Request Feature Extraction
        |
        v
Task Classification
        |
        v
Complexity Estimation
        |
        v
Model Candidate Generation
        |
        v
Capability Filtering
        |
        v
Routing Strategy
        |
        v
Routing Decision
        |
        v
Existing Inference Orchestrator
        |
        v
Selected Provider
        |
        v
Normalized Response
        |
        v
Routing and Usage Telemetry
```

Maintain backward compatibility.

If a request explicitly specifies a model, the existing behavior must continue unless the caller explicitly opts into automatic routing or an applicable routing policy overrides model selection.

Do not silently change existing model-selection semantics.

---

# 5. ROUTING MODES

Implement three routing modes.

## A. Fixed mode

Purpose: preserve existing Phase 1 behavior.

The user explicitly chooses a model.

Example:

```json
{
  "model": "routy/nim-model-a",
  "messages": [
    {
      "role": "user",
      "content": "Explain binary search"
    }
  ]
}
```

Routy uses the configured model directly.

No automatic model selection should occur.

## B. Intelligent mode

Purpose: allow Routy to select an appropriate model.

Expose a public routing model identifier:

```json
{
  "model": "routy/auto",
  "messages": [
    {
      "role": "user",
      "content": "Implement a concurrent job scheduler with retries"
    }
  ]
}
```

Routy must:

1. Analyze the request.
2. Generate candidate models.
3. Filter unsupported candidates.
4. Estimate candidate economics.
5. Execute the selected strategy.
6. Record the routing decision.
7. Execute inference.

The external response must remain compatible with the existing OpenAI-compatible API.

The response should identify the actual resolved model through the response model field.

## C. Shadow mode

Purpose: evaluate intelligent routing without affecting actual inference.

Example:

- User explicitly requests Model A.
- Routy executes Model A.
- The routing engine independently evaluates the request.
- It records that Model B would have been selected.
- The response still comes from Model A.

This mode is essential for validating routing quality before production deployment.

Implement:

```typescript
type RoutingMode =
  | "fixed"
  | "intelligent"
  | "shadow";
```

Make the mode configurable.

Support a global default and request-level configuration where appropriate.

Do not allow untrusted clients to override administrator-enforced policies.

---

# 6. ROUTING REQUEST REPRESENTATION

Create a normalized routing request independent of the external API format.

Example:

```typescript
interface RoutingRequest {
  requestId: string;

  messages: NormalizedMessage[];

  requestedModel?: string;

  stream: boolean;

  tools?: NormalizedTool[];

  constraints: RoutingConstraints;

  metadata?: Record<string, unknown>;
}
```

Constraints:

```typescript
interface RoutingConstraints {
  maxEstimatedCostUsd?: number;

  maxLatencyMs?: number;

  minQualityScore?: number;

  requireStreaming?: boolean;

  requireToolCalling?: boolean;

  requireJsonMode?: boolean;

  preferredProviderIds?: string[];

  excludedProviderIds?: string[];

  excludedModelIds?: string[];
}
```

The routing representation must be independent of OpenAI-specific API structures.

Do not persist raw prompts or private source code.

Feature extraction should operate in memory and persist only non-sensitive derived metadata.

---

# 7. REQUEST FEATURE EXTRACTION

Create a request feature extraction module.

Suggested location:

```text
src/core/routing/features/
  feature-extractor.ts
  feature.types.ts
  message-analyzer.ts
  context-analyzer.ts
  tool-analyzer.ts
```

Extract the following features:

## A. Request size

- Number of messages.
- Total input characters.
- Estimated input tokens.
- System message length.
- User message length.
- Assistant history length.
- Tool definition count.
- Tool schema size.

Use a proper tokenizer when practical.

If token estimation is heuristic, explicitly mark it as estimated.

Do not treat character counts as exact token counts.

## B. Context features

- Number of conversation turns.
- Whether conversation history exists.
- Whether tool outputs exist.
- Whether the request contains code.
- Whether the request includes long context.
- Whether the request includes structured data.

## C. Tool features

- Number of available tools.
- Whether tool calling is required.
- Number of previous tool calls in the conversation.
- Whether the latest assistant response contains tool calls.

## D. Request characteristics

- Contains code.
- Contains mathematical notation.
- Contains structured output requirements.
- Contains explicit reasoning instructions.
- Contains multiple subtasks.
- Contains references to external files.
- Contains debugging instructions.

Feature extraction must not require an external LLM call.

Avoid unnecessary latency and cost before inference.

---

# 8. TASK CLASSIFICATION

Implement a deterministic task classifier.

Supported initial categories:

```typescript
type TaskCategory =
  | "simple_qa"
  | "general_reasoning"
  | "coding"
  | "code_generation"
  | "code_debugging"
  | "code_review"
  | "mathematics"
  | "summarization"
  | "data_extraction"
  | "tool_orchestration"
  | "long_context"
  | "structured_output"
  | "unknown";
```

The classifier should use lightweight signals.

Examples:

- Code snippets and debugging instructions indicate coding.
- Requests to implement software indicate code generation.
- Multiple available tools and action-oriented requests indicate possible tool orchestration.
- Mathematical expressions and explicit calculations indicate mathematics.
- Large conversation histories indicate long-context workloads.

Allow multiple signals.

Do not rely entirely on individual keywords.

Use a confidence field:

```typescript
interface ClassificationResult {
  primaryCategory: TaskCategory;

  secondaryCategories: TaskCategory[];

  confidence: number;

  signals: string[];
}
```

The confidence score must be calibrated or explicitly described as a heuristic confidence score.

Do not represent arbitrary keyword counts as scientifically validated probabilities.

Keep classification fast and deterministic.

---

# 9. COMPLEXITY ESTIMATION

Implement a lightweight complexity estimator.

Initial levels:

```typescript
type ComplexityLevel =
  | "low"
  | "medium"
  | "high"
  | "very_high";
```

Signals should include:

- Number of subtasks.
- Input context size.
- Code complexity indicators.
- Tool requirements.
- Mathematical reasoning requirements.
- Multi-step instructions.
- Long-context requirements.
- Structured output constraints.

Produce:

```typescript
interface ComplexityResult {
  level: ComplexityLevel;

  score: number;

  confidence: number;

  reasons: string[];
}
```

Use a transparent heuristic scoring function.

Example:

- Simple factual question: low.
- Explain an algorithm: medium.
- Implement a multi-file feature: high.
- Complex debugging with multiple tools and architectural reasoning: very_high.

Make scoring weights configurable.

Keep the complexity estimator independent of provider-specific model selection.

---

# 10. MODEL CANDIDATE GENERATION

Create a candidate generator using the existing model registry.

Every eligible candidate should contain:

```typescript
interface ModelCandidate {
  modelId: string;

  providerId: string;

  capabilities: ModelCapabilities;

  pricing?: ModelPricing;

  estimatedInputTokens: number;

  estimatedOutputTokens?: number;

  estimatedCostUsd?: number;

  estimatedLatencyMs?: number;

  historicalQualityScore?: number;

  availability: "available" | "degraded" | "unavailable";
}
```

Candidate generation must consider:

1. Model enabled status.
2. Provider enabled status.
3. Required capabilities.
4. Tool-calling support.
5. Streaming support.
6. JSON mode requirements.
7. Provider exclusions.
8. Model exclusions.
9. Cost constraints.
10. Latency constraints.

A model that cannot satisfy a hard requirement must never be selected.

For example:

If tool calling is required, a model without verified tool-calling capability must be excluded.

If the request requires streaming, models without streaming support must be excluded.

Unknown pricing must remain unknown.

Never invent model prices.

Do not treat missing metadata as zero cost.

Provide an explicit candidate rejection reason for every excluded candidate.

---

# 11. COST ESTIMATION BEFORE INFERENCE

Implement candidate-level cost estimation.

Use existing model pricing metadata.

Formula:

```typescript
estimatedCostUsd =
  (estimatedInputTokens / 1_000_000) *
    inputPricePerMillion +
  (estimatedOutputTokens / 1_000_000) *
    outputPricePerMillion;
```

Expected output length should initially be estimated using:

- Task category.
- Complexity level.
- Input size.
- Output format.
- Historical observations where available.

Represent uncertainty.

Example:

```typescript
interface OutputLengthEstimate {
  expectedTokens: number;

  lowerBound: number;

  upperBound: number;

  confidence: number;

  source: "heuristic" | "historical" | "model";
}
```

Do not present a point estimate as guaranteed cost.

Where pricing is unavailable, represent the cost as unknown.

Provide a configurable strategy for unknown-cost models:

- Exclude them from cost-constrained routing.
- Allow them under unconstrained routing with an explicit unknown-cost penalty.
- Prefer models with verified pricing when other factors are comparable.

Never interpret unknown cost as free.

---

# 12. LATENCY ESTIMATION

Implement a basic latency estimation module.

Suggested inputs:

- Provider historical latency.
- Model historical latency.
- Task category.
- Estimated input size.
- Estimated output length.
- Provider health.

Track:

- Average latency.
- Median latency.
- P95 latency.
- Time to first token.
- Request count.

Use a configurable rolling observation window.

Avoid expensive database queries on every routing decision.

Use a lightweight cache or precomputed aggregates.

If there is insufficient historical data, use a configured fallback estimate and mark its source.

Never fabricate historical latency.

For Phase 2, latency estimates can be approximate.

---

# 13. ROUTING STRATEGIES

Create a pluggable strategy architecture.

Implement the following strategies.

## Strategy A: FixedModelStrategy

Preserves explicit model selection.

## Strategy B: CheapestEligibleStrategy

Selects the eligible candidate with the lowest estimated cost.

Only use this strategy when the candidate meets required capabilities and configured quality constraints.

If costs are unknown, handle them according to the unknown-cost policy.

## Strategy C: QualityFirstStrategy

Selects the eligible model with the highest available quality score.

When no reliable quality data exists, use configured model tiers only as a provisional heuristic.

Do not claim that a model tier equals measured correctness.

## Strategy D: BalancedStrategy

This is the initial default intelligent strategy.

It should balance:

- Expected quality.
- Estimated inference cost.
- Expected latency.
- Task complexity.
- Model capabilities.
- Historical reliability.

Introduce a configurable utility function.

Example:

```typescript
utility =
  qualityWeight * qualityScore -
  costWeight * normalizedCost -
  latencyWeight * normalizedLatency;
```

The implementation must normalize scores before combining them.

All weights must be configurable.

Hard constraints must be applied before calculating utility.

Missing or unknown values must be handled explicitly.

Do not assign arbitrary maximum quality scores to models with missing evaluations.

If no candidate has sufficient data, fall back to a documented safe strategy.

Record every score component contributing to the decision.

---

# 14. ROUTING DECISION OBJECT

Every routing decision must produce a structured object.

```typescript
interface RoutingDecision {
  decisionId: string;

  requestId: string;

  mode: RoutingMode;

  strategy: string;

  requestedModel?: string;

  selectedModel: string;

  selectedProvider: string;

  taskCategory: TaskCategory;

  complexity: ComplexityLevel;

  estimatedCostUsd?: number;

  estimatedLatencyMs?: number;

  qualityScore?: number;

  confidence: number;

  candidateModels: CandidateEvaluation[];

  reasons: string[];

  timestamp: Date;
}
```

Candidate evaluation:

```typescript
interface CandidateEvaluation {
  modelId: string;

  eligible: boolean;

  rejectionReasons: string[];

  estimatedCostUsd?: number;

  estimatedLatencyMs?: number;

  qualityScore?: number;

  utilityScore?: number;
}
```

The decision object should be suitable for:

- Database persistence.
- Debugging.
- Benchmark analysis.
- Future ML training datasets.
- Routing analytics.

Do not persist raw messages.

Persist the selected model and all relevant candidate metadata.

---

# 15. RESEARCH MODEL INTEGRATION

Routy has an existing research foundation involving:

- Low-rank query-model interaction representations.
- Matrix factorization.
- Fused MF + FLARE architecture.
- Correctness prediction.
- Expected output-length prediction.
- XGBoost baselines.
- Oracle routing baselines.

The research prototype has shown promising results in some metrics but has not consistently outperformed all baselines.

Do not exaggerate the research results.

Create an abstraction that allows the research model to participate in routing.

Example:

```typescript
interface RoutingPredictor {
  predict(
    request: RoutingRequest,
    candidates: ModelCandidate[]
  ): Promise<PredictionResult[]>;
}
```

Prediction result:

```typescript
interface PredictionResult {
  modelId: string;

  predictedCorrectness?: number;

  predictedOutputTokens?: number;

  confidence?: number;

  modelVersion: string;
}
```

Implementation requirements:

1. Inspect the existing research artifacts.
2. Identify the model input schema.
3. Identify the prediction output schema.
4. Identify preprocessing requirements.
5. Determine whether the model is deployable.
6. Document any compatibility problems.

If the existing research model can be integrated reliably, implement an adapter.

If the research prototype is Python-based, use a clearly defined HTTP or subprocess boundary only if justified by the actual deployment architecture.

Do not rewrite the research implementation in TypeScript merely for convenience.

Do not create fake predictions.

Do not substitute random scores or arbitrary correctness estimates.

If the research model cannot yet be integrated, implement a disabled adapter interface and document exactly what is needed.

The deterministic routing engine must remain fully functional without the research model.

---

# 16. ROUTING TELEMETRY

Extend the existing PostgreSQL telemetry system.

Phase 1 already has an existing metadata column.

Inspect whether it can support structured routing decisions safely.

Prefer a dedicated routing_decisions table if the existing metadata approach cannot support querying and analysis effectively.

Persist:

- Decision ID.
- Request ID.
- Routing mode.
- Routing strategy.
- Requested model.
- Selected model.
- Selected provider.
- Task category.
- Complexity.
- Feature metadata.
- Candidate evaluations.
- Predicted correctness, when available.
- Predicted output tokens, when available.
- Estimated cost.
- Actual reported usage.
- Actual cost when pricing is known.
- Selection reason.
- Decision latency.
- Fallback occurrence.
- Timestamp.

Important:

Do not store raw prompts, source code, or full responses.

Keep sensitive data out of the telemetry system.

Add database migrations and indexes.

Preserve Phase 1 telemetry compatibility.

---

# 17. SHADOW MODE IMPLEMENTATION

Shadow mode is a critical feature.

Example:

A developer sends a request with:

```json
{
  "model": "routy/nim-model-a"
}
```

Routy performs two operations:

1. Executes the actual request using nim-model-a.
2. Independently evaluates which model intelligent routing would have selected.

The actual response must still come from nim-model-a.

Record:

- Actual model.
- Shadow-selected model.
- Estimated cost difference.
- Estimated latency difference.
- Predicted quality difference.
- Routing decision confidence.

Shadow routing must never:

- Execute a second inference request.
- Generate an additional response.
- Change the actual selected provider.
- Delay the client response significantly.

If feature extraction or shadow scoring fails, the actual inference must continue normally.

Provide a configurable shadow sampling rate.

Default it conservatively.

---

# 18. FALLBACK AND RELIABILITY

Routing must never compromise gateway reliability.

Implement:

- No eligible candidate handling.
- Provider availability filtering.
- Selection fallback.
- Routing timeout.
- Safe default model configuration.
- Circuit-breaker-compatible provider health integration.

Fallback behavior:

1. Apply hard constraints.
2. Select the best eligible candidate.
3. If the selected provider fails before a response is started, allow a controlled fallback only where safe.
4. Never switch providers mid-stream.
5. Never retry partially delivered streaming responses automatically.
6. Preserve the original request ID.
7. Record fallback decisions.

A model that fails tool-calling capability checks must not be selected merely because it is cheaper.

The routing system must distinguish routing failure from inference failure.

---

# 19. API INTEGRATION

Preserve the existing:

POST /v1/chat/completions

Add automatic routing through the model identifier:

```json
{
  "model": "routy/auto",
  "messages": [
    {
      "role": "user",
      "content": "Explain how a red-black tree works"
    }
  ],
  "stream": false
}
```

Support optional routing controls through an explicitly documented request field or supported Routy-specific configuration.

Example conceptual configuration:

```json
{
  "routing": {
    "strategy": "balanced",
    "max_cost_usd": 0.01,
    "max_latency_ms": 5000,
    "min_quality_score": 0.75
  }
}
```

Do not accidentally expose unsupported parameters to upstream providers.

Keep Routy-specific parameters out of provider payloads.

Validate routing configuration with Zod.

Do not permit public clients to override hard administrative constraints.

Also support a route inspection endpoint if useful:

GET /v1/routing/strategies

GET /v1/routing/models

The endpoint must expose only appropriate model and strategy information.

Do not expose provider credentials or internal secrets.

---

# 20. ROUTING ANALYTICS

Create the foundation for understanding routing decisions.

Implement APIs for:

- Total routing decisions.
- Model selection frequency.
- Provider selection frequency.
- Task category distribution.
- Complexity distribution.
- Average predicted cost.
- Average actual cost when known.
- Average routing decision latency.
- Fallback rate.
- Unknown-pricing frequency.
- Shadow-mode selection comparisons.

Example conceptual endpoint:

GET /v1/analytics/routing/summary

GET /v1/analytics/routing/models

GET /v1/analytics/routing/decisions

These endpoints are primarily for development and internal evaluation.

Protect them with appropriate authentication.

Use pagination for decision history.

Do not build a full frontend dashboard in Phase 2.

A CLI or structured JSON output is sufficient.

---

# 21. BENCHMARKING INFRASTRUCTURE

This is one of the most important components.

Build a reproducible benchmarking framework.

It must compare:

A. Fixed-model routing.

B. Cheapest-eligible routing.

C. Balanced deterministic routing.

D. Research-model routing, if integrated.

Create a benchmark dataset with 20-30 initial tasks.

Categories should include:

- Simple questions.
- General reasoning.
- Code generation.
- Code debugging.
- Code review.
- Mathematical problems.
- Structured output.
- Tool-oriented coding tasks.
- Long-context tasks.

Use tasks with objective evaluation wherever possible.

For coding tasks:

- Create an isolated temporary workspace.
- Give the coding agent a task.
- Allow it to modify files.
- Run the task's tests.
- Record whether the tests pass.
- Record execution errors.
- Record model and provider selection.
- Record total inference cost.
- Record latency.
- Record retries and tool calls.

For non-coding tasks, use deterministic reference-based evaluation where appropriate.

Do not evaluate answer correctness solely through subjective LLM judging.

If an LLM judge is used, clearly label it as a separate evaluation signal.

## Metrics

Calculate:

1. Task completion rate.
2. Test pass rate.
3. Average inference cost.
4. Median inference cost.
5. P95 latency.
6. Time to first token.
7. Average input tokens.
8. Average output tokens.
9. Average tool calls.
10. Retry frequency.
11. Cost per successful task.

Formula:

Cost per successful task =
Total inference expenditure / Number of successfully completed tasks.

Also report:

- Number of failed tasks.
- Number of incomplete tasks.
- Number of invalid runs.
- Number of tasks with unknown cost.

Never exclude failures from reporting.

If the benchmark uses multiple runs, record the run count and variability.

Make benchmark datasets versioned.

Make benchmark execution reproducible with fixed task definitions, configuration, and recorded model versions.

Do not tune routing weights against the evaluation set and then report the same set as an unbiased test.

Separate development and holdout tasks.

---

# 22. PRICING AND SECOND PROVIDER VALIDATION

Phase 1 cost calculations are implemented, but live NVIDIA NIM pricing is currently unknown.

Do not assume that missing pricing means free inference.

Implement the following:

- Pricing metadata versioning.
- Model-specific input prices.
- Model-specific output prices.
- Provider-specific pricing metadata.
- Effective date.
- Source reference.
- Pricing verification status.

Example:

```typescript
interface VerifiedPricing {
  modelId: string;

  inputPerMillionTokens: number;

  outputPerMillionTokens: number;

  currency: "USD";

  sourceUrl: string;

  verifiedAt: Date;

  effectiveFrom: Date;
}
```

Add a second genuinely independent provider integration if credentials and access are available.

The integration should use the existing generic provider abstraction where possible.

Do not claim that pointing the generic adapter at NVIDIA NIM constitutes independent second-vendor validation.

If the required credentials are unavailable:

- Implement and test the adapter with mocks.
- Document the exact environment variables needed.
- Provide a smoke-test script.
- Clearly report that live validation remains incomplete.

Do not invent pricing.

Keep pricing unknown when no authoritative price is available.

---

# 23. PERFORMANCE REQUIREMENTS

The routing layer adds work before inference.

Keep it lightweight.

Requirements:

- No external LLM classification call in the default deterministic strategy.
- No unnecessary network calls during candidate evaluation.
- No full database scan for every request.
- Cache static model metadata.
- Use precomputed historical aggregates.
- Avoid serial provider health checks.
- Apply routing decision timeouts.
- Keep feature extraction deterministic.
- Measure routing overhead separately.

Record:

routingDecisionLatencyMs

Target an initial p95 routing overhead of less than 50 ms for the deterministic strategy under the local benchmark environment.

This is a target to measure, not a guaranteed claim.

Do not sacrifice correctness to achieve it.

---

# 24. SECURITY AND PRIVACY

Preserve Phase 1 privacy guarantees.

Requirements:

- Never store raw prompts by default.
- Never store raw source code.
- Never log API keys.
- Never expose upstream provider secrets.
- Do not expose internal routing metadata to unauthorized clients.
- Validate all client-provided routing controls.
- Enforce administrator-defined limits.
- Protect analytics endpoints.
- Limit metadata size.
- Avoid storing arbitrary user-controlled objects without validation.

Feature extraction should happen in memory.

Persist derived features only.

---

# 25. SUGGESTED PROJECT STRUCTURE

Adapt to the existing repository.

Do not move working Phase 1 modules unnecessarily.

Suggested structure:

src/
  core/
    routing/
      routing.engine.ts
      routing.service.ts
      routing.types.ts
      routing.config.ts

      features/
        feature-extractor.ts
        feature.types.ts
        message-analyzer.ts
        context-analyzer.ts
        tool-analyzer.ts

      classification/
        task-classifier.ts
        task.types.ts

      complexity/
        complexity-estimator.ts
        complexity.types.ts

      candidates/
        candidate-generator.ts
        candidate-filter.ts
        candidate.types.ts

      prediction/
        routing-predictor.interface.ts
        research-model.adapter.ts
        prediction.types.ts

      strategies/
        routing-strategy.interface.ts
        fixed.strategy.ts
        cheapest.strategy.ts
        quality-first.strategy.ts
        balanced.strategy.ts

      decision/
        decision-builder.ts
        decision.types.ts

      pricing/
        candidate-cost-estimator.ts

      latency/
        latency-estimator.ts

      shadow/
        shadow-router.ts

      reliability/
        routing-fallback.ts

  observability/
    routing-telemetry.service.ts

  analytics/
    routing-analytics.service.ts

  api/
    routes/
      routing.ts
      routing-analytics.ts

  database/
    schema/
      routing-decisions.ts

tests/
  unit/
    routing/
  integration/
    routing/
  benchmarks/
    tasks/
    evaluators/
    runners/

docs/
  ROUTING_ARCHITECTURE.md
  ROUTING_POLICIES.md
  BENCHMARKING.md
  RESEARCH_MODEL_INTEGRATION.md

This is a suggested layout, not an instruction to duplicate existing modules.

---

# 26. TESTING REQUIREMENTS

Add comprehensive tests.

## A. Feature extraction

Test:

- Empty request.
- Simple text request.
- Code request.
- Long-context request.
- Tool-heavy request.
- Mathematical request.
- Structured output request.

## B. Task classification

Test each supported category.

Test ambiguous requests.

Verify that confidence is not misrepresented as calibrated probability.

## C. Complexity estimation

Test low, medium, high, and very high requests.

Test boundary cases.

## D. Candidate filtering

Test:

- Disabled models.
- Disabled providers.
- Missing capabilities.
- Tool-calling requirements.
- Streaming requirements.
- Excluded providers.
- Excluded models.
- Unknown prices.
- Cost constraints.
- Latency constraints.

## E. Strategies

Test:

- Fixed strategy.
- Cheapest eligible.
- Quality first.
- Balanced strategy.
- Equal-score tie breaking.
- Missing quality data.
- Missing pricing.
- No eligible candidates.

## F. Shadow mode

Verify:

- Actual model remains unchanged.
- Shadow decision is persisted.
- No second inference call occurs.
- Shadow failure does not break inference.
- Sampling configuration works.

## G. Integration

Test:

- routy/auto.
- Fixed-model requests.
- Streaming automatic routing.
- Tool-call automatic routing.
- Provider failure and fallback.
- Routing telemetry persistence.
- Analytics endpoints.

## H. Regression

Run the complete Phase 1 suite.

All existing tests must continue to pass.

Do not remove tests to achieve a green test suite.

No paid API calls should be required for standard automated tests.

---

# 27. ACCEPTANCE CRITERIA

Phase 2 is complete only when:

[ ] Existing Phase 1 functionality remains operational.

[ ] Fixed-model behavior remains backward compatible.

[ ] routy/auto successfully selects a model.

[ ] Request features are extracted.

[ ] Task classification works.

[ ] Complexity estimation works.

[ ] Candidate models are filtered by capabilities.

[ ] Candidate costs are estimated where pricing exists.

[ ] Missing pricing is handled honestly.

[ ] At least three routing strategies are operational.

[ ] Balanced routing works.

[ ] Routing decisions are persisted.

[ ] Candidate evaluation metadata is available.

[ ] Shadow mode works without changing actual inference.

[ ] Routing failure does not unnecessarily break the gateway.

[ ] Streaming and tool calls still work.

[ ] Analytics endpoints work.

[ ] Benchmark runner works.

[ ] Benchmark results include failed tasks.

[ ] All Phase 1 tests pass.

[ ] All new Phase 2 tests pass.

[ ] Documentation is updated.

[ ] Research-model integration status is explicitly documented.

[ ] A reproducible comparison between fixed and intelligent routing exists.

---

# 28. IMPLEMENTATION ORDER

Do not implement everything in one massive change.

Use these milestones.

MILESTONE 1 — Routing foundations

- Repository audit.
- Routing types.
- Routing configuration.
- Routing modes.
- Strategy interface.
- Model candidate abstraction.

MILESTONE 2 — Request intelligence

- Feature extraction.
- Task classification.
- Complexity estimation.
- Candidate generation.
- Capability filtering.

MILESTONE 3 — Deterministic routing

- Fixed strategy.
- Cheapest eligible strategy.
- Quality-first strategy.
- Balanced strategy.
- Routing decision object.

MILESTONE 4 — Gateway integration

- routy/auto.
- Routing configuration.
- Intelligent inference execution.
- Streaming compatibility.
- Tool-call compatibility.
- Fallback handling.

MILESTONE 5 — Telemetry

- Routing decision persistence.
- Candidate evaluation persistence.
- Cost estimates.
- Decision latency.
- Shadow mode.

MILESTONE 6 — Research integration

- Inspect research artifacts.
- Implement adapter if feasible.
- Verify prediction schema.
- Add model version tracking.
- Test prediction behavior.
- Keep research routing optional.

MILESTONE 7 — Benchmarking

- Benchmark task definitions.
- Fixed-model baseline.
- Cheapest baseline.
- Balanced routing.
- Research routing where available.
- Evaluation reports.

MILESTONE 8 — Validation and documentation

- Full test suite.
- Regression testing.
- Build and typecheck.
- Performance testing.
- Documentation.
- Final implementation report.

Commit each logical milestone separately.

Do not leave the repository in a broken state between milestones.

---

# 29. FINAL IMPLEMENTATION REPORT

At completion, provide:

1. Architecture changes.
2. New modules.
3. Modified Phase 1 modules.
4. Database migrations.
5. Routing strategies implemented.
6. Task classifier implementation.
7. Complexity estimator implementation.
8. Candidate filtering logic.
9. Research-model integration status.
10. Shadow-mode verification.
11. Routing analytics.
12. Benchmark results.
13. Phase 1 regression results.
14. Performance measurements.
15. Known limitations.
16. Outstanding issues.
17. Commands to run.
18. Recommended Phase 3 implementation.

Be explicit about what is implemented, what is tested with mocks, what is tested with real providers, and what remains experimental.

Never claim that intelligent routing improves correctness, cost, or latency unless benchmark evidence demonstrates it.

---

# 30. FINAL ENGINEERING PRINCIPLE

Routy must evolve from:

"Send requests to different LLM providers."

Into:

"Select the most appropriate inference model for each request, based on measurable workload characteristics and expected outcomes."

The central metric remains:

COST PER SUCCESSFULLY COMPLETED AI TASK.

The routing engine should become an independently testable component, not a collection of conditionals inside the existing API handler.

Start by auditing the current repository and presenting the implementation plan.

Do not begin with a rewrite. Preserve the working Phase 1 gateway.