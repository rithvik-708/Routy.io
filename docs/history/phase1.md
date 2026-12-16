# ROUTY — PHASE 1 IMPLEMENTATION
## Core Multi-Provider Inference Gateway

You are acting as a senior backend infrastructure engineer responsible for implementing Phase 1 of Routy.

Your task is to inspect the existing repository, understand its current architecture, and implement a robust, extensible, production-minded LLM inference gateway.

Do not blindly rewrite existing code. Preserve working functionality and build on the current architecture wherever possible.

---

# 1. PRODUCT CONTEXT

Routy is an intelligent inference infrastructure company.

Its long-term objective is to optimize the cost of successfully completing AI tasks by intelligently selecting LLMs based on:

- Predicted response correctness.
- Task complexity.
- Expected output length.
- Inference cost.
- Latency.
- Model capabilities.

However, Phase 1 is exclusively focused on building the underlying inference gateway.

Routy must eventually support multiple AI applications and model providers without requiring applications to fundamentally change their integration.

The initial target integration is OpenCode, an AI coding agent.

The gateway should establish the infrastructure needed for subsequent intelligent routing.

# 2. PHASE 1 OBJECTIVES

Implement the following:

1. OpenAI-compatible inference API.
2. Multi-provider abstraction layer.
3. At least two working LLM provider integrations.
4. Normal and streaming inference.
5. Model registry and configuration.
6. Authentication and API key management.
7. Request validation and error normalization.
8. Tool/function calling support.
9. Request-level telemetry.
10. Cost and token usage tracking.
11. Provider health and timeout handling.
12. Structured logging.
13. Integration tests.
14. OpenCode integration verification.

The implementation must be modular enough to support future Anthropic Messages API and OpenAI Responses API compatibility.

Do not implement those additional protocols unless explicitly required by existing code. Establish clean boundaries for adding them later.

# 3. INITIAL TECHNOLOGY STACK

First inspect the existing repository and preserve its established language and framework.

Preferred stack if the project has not already committed to alternatives:

- TypeScript.
- Node.js.
- Fastify or the existing HTTP framework.
- PostgreSQL for persistent data.
- Drizzle ORM if PostgreSQL is used.
- Zod for request validation.
- Pino for structured logging.
- Native fetch or an established HTTP client.
- Vitest for testing.

Do not introduce unnecessary infrastructure.

Avoid requiring Kubernetes, Kafka, distributed workers, or Redis in this phase.

The gateway should be runnable locally with a simple development command.

# 4. SYSTEM ARCHITECTURE

Implement a layered architecture.

## Layer A: HTTP API

Responsible for:

- Incoming HTTP requests.
- Authentication.
- Request validation.
- Response serialization.
- Streaming responses.
- HTTP error handling.

## Layer B: Inference Orchestration

Responsible for:

- Resolving requested models.
- Selecting configured providers.
- Translating normalized requests.
- Executing inference.
- Handling provider errors.
- Collecting usage information.

## Layer C: Provider Abstraction

Responsible for:

- Provider-specific request formatting.
- Provider-specific authentication.
- Provider-specific response parsing.
- Streaming event normalization.
- Tool-call normalization.
- Usage extraction.

## Layer D: Observability

Responsible for:

- Request lifecycle tracking.
- Latency measurement.
- Token usage.
- Estimated inference costs.
- Provider health.
- Error tracking.

Keep these concerns separated.

# 5. PROVIDER ABSTRACTION

Implement a common provider interface.

Every provider must implement a consistent contract.

Conceptual interface:

```typescript
interface LLMProvider {
  readonly id: string;

  generate(
    request: NormalizedRequest
  ): Promise<NormalizedResponse>;

  stream(
    request: NormalizedRequest
  ): AsyncIterable<NormalizedStreamEvent>;

  healthCheck?(): Promise<ProviderHealth>;
}
```

You may adapt the interface to the existing architecture.

Define normalized types for:

- Chat messages.
- System messages.
- User messages.
- Assistant messages.
- Tool messages.
- Tool definitions.
- Tool calls.
- Model parameters.
- Token usage.
- Finish reasons.
- Streaming events.
- Provider errors.

The normalized representation must not depend on any single provider's SDK.

Avoid leaking provider-specific response objects into the API layer.

## Provider 1: OpenAI-compatible provider

Implement an adapter capable of connecting to OpenAI-compatible inference endpoints.

Requirements:

- Configurable base URL.
- Configurable API key.
- Configurable model identifiers.
- Normal completion.
- Streaming completion.
- Tool calls.
- Usage extraction.
- Timeout handling.
- Error normalization.

This adapter should allow integration with providers exposing OpenAI-compatible APIs.

## Provider 2: NVIDIA NIM

Implement NVIDIA NIM as an initial concrete provider.

Requirements:

- NVIDIA NIM API base URL configurable through environment variables.
- Secure API key handling.
- Model configuration.
- Chat completions.
- Streaming.
- Usage extraction where available.
- Error normalization.
- Timeout handling.

Use the provider's supported API format.

Do not hardcode credentials or model names.

The architecture must make adding additional providers straightforward.

# 6. MODEL REGISTRY

Implement a model registry.

The registry should contain information about available models.

Example:

```typescript
interface ModelConfig {
  id: string;
  providerId: string;
  providerModelId: string;

  capabilities: {
    streaming: boolean;
    toolCalling: boolean;
    jsonMode: boolean;
  };

  pricing?: {
    inputPerMillionTokens: number;
    outputPerMillionTokens: number;
    currency: "USD";
  };

  enabled: boolean;
}
```

Requirements:

- Register multiple models.
- Associate each model with a provider.
- Resolve public model IDs.
- Validate model availability.
- Support model aliases.
- Support enabled/disabled status.
- Store pricing metadata where known.

Model identifiers exposed by Routy should be independent of upstream provider model identifiers.

Never fabricate pricing data. If pricing is unknown, represent it as unknown and do not claim an accurate cost.

Support configuration through environment variables or a configuration file initially.

Do not build an elaborate admin dashboard.

# 7. OPENAI-COMPATIBLE API

Implement:

POST /v1/chat/completions

This is the primary endpoint for Phase 1.

Support:

- model
- messages
- temperature
- top_p
- max_tokens or max_completion_tokens where supported
- stop sequences
- stream
- tools
- tool_choice
- response_format where supported
- frequency_penalty
- presence_penalty

Validate requests using Zod.

Unsupported parameters must be handled explicitly rather than silently pretending they work.

## Non-streaming behavior

Expected lifecycle:

1. Receive request.
2. Authenticate API key.
3. Validate request.
4. Resolve model.
5. Resolve provider.
6. Execute generation.
7. Normalize result.
8. Record telemetry.
9. Return an OpenAI-compatible response.

Response structure should follow the OpenAI Chat Completions response format.

Include:

- id
- object
- created
- model
- choices
- usage

Preserve tool-call information and finish reasons.

## Streaming behavior

Implement Server-Sent Events (SSE).

Requirements:

- Correct Content-Type.
- Correct cache-control headers.
- OpenAI-compatible chunk structure.
- Incremental content delivery.
- Tool-call delta support.
- Usage information where supported.
- [DONE] termination.
- Proper handling of upstream errors.
- Cleanup when the downstream client disconnects.

Do not buffer the complete response before sending it to the client.

Use an abort mechanism to cancel upstream requests when the client disconnects, wherever supported.

Ensure errors after streaming begins are handled without attempting to send a second HTTP response.

# 8. TOOL CALLING SUPPORT

Coding agents depend heavily on tool calls.

Implement normalized tool-call support.

The gateway must preserve:

- Tool names.
- Tool IDs.
- Tool arguments.
- Multiple tool calls.
- Tool-call streaming deltas.
- Assistant messages containing tool calls.
- Tool responses in subsequent requests.

Do not execute tools inside Routy.

The client application remains responsible for executing tools.

Routy must transparently forward and return tool-call information.

Test the complete request/response cycle with a mocked provider.

# 9. AUTHENTICATION

Implement basic API-key authentication.

Requirements:

- Support ROUTY_API_KEY through environment configuration.
- Accept Authorization: Bearer <key>.
- Reject invalid credentials.
- Never log raw API keys.
- Keep upstream provider credentials separate from Routy client credentials.
- Return standardized 401 errors.

Design authentication so that future user-specific API keys can be added without rewriting the middleware.

Do not build a complete multi-tenant billing or organization-management system in Phase 1.

# 10. ERROR HANDLING

Create a unified error-handling system.

Handle:

- Invalid API keys.
- Invalid requests.
- Unknown models.
- Disabled models.
- Provider authentication failures.
- Provider rate limits.
- Provider timeouts.
- Provider unavailability.
- Malformed upstream responses.
- Network failures.
- Client disconnections.

Normalize errors into a predictable API response.

Maintain appropriate HTTP status codes.

Include:

- error message
- error type
- error code
- request ID

Never expose upstream secrets, stack traces, or sensitive provider information to clients.

# 11. TELEMETRY AND OBSERVABILITY

This is particularly important because Routy will eventually need to evaluate routing decisions.

Every inference request must have a unique request ID.

Record the following fields:

```typescript
interface RequestTelemetry {
  requestId: string;

  requestedModel: string;
  resolvedModel: string;
  providerId: string;

  streaming: boolean;

  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;

  latencyMs: number;

  estimatedCostUsd?: number;

  status: "success" | "error";

  errorCode?: string;

  timestamp: Date;
}
```

Also track:

- Request start time.
- Time to first token for streaming.
- Total generation time.
- Provider response status.
- Number of retries, initially zero unless retries are implemented.
- Whether the response was streamed.

Distinguish provider-reported token usage from estimated token usage.

Never fabricate exact token counts when the upstream provider does not return them.

For streamed requests, aggregate usage from upstream metadata when available.

Do not calculate output tokens by treating arbitrary character counts as exact token counts.

## Persistence

Persist inference request metadata.

Use PostgreSQL and Drizzle if that matches the existing project.

Create an inference_requests table with appropriate indexes.

Keep the schema extensible for future routing experiments.

Do not store raw prompts, private source code, or full model responses by default.

Provide a configurable option for local debugging if existing functionality requires request content logging, disabled by default.

# 12. COST TRACKING

Implement an initial pricing-based cost estimator.

Formula:

```typescript
estimatedCostUsd =
  (inputTokens / 1_000_000) * inputPrice +
  (outputTokens / 1_000_000) * outputPrice;
```

Requirements:

- Use model-specific pricing metadata.
- Record input and output token counts separately.
- Store the pricing version or snapshot used for calculation.
- Handle missing pricing safely.
- Keep costs in USD internally.
- Do not confuse estimated cost with the provider's actual billed amount.

The eventual objective is to compare inference economics across providers and models.

# 13. PROVIDER RELIABILITY

Implement sensible reliability controls.

Requirements:

- Configurable request timeout.
- Abort upstream calls on timeout.
- Respect client cancellation.
- Normalize provider failures.
- Basic provider health state.
- No infinite retry loops.

Do not automatically retry non-idempotent or partially completed streaming requests.

If implementing retries for non-streaming requests, keep them conservative, configurable, and limited to appropriate transient errors.

Record every retry.

# 14. CONFIGURATION

Create a clean environment configuration system.

Example:

```env
NODE_ENV=development
PORT=4000

ROUTY_API_KEY=your-local-gateway-key

DATABASE_URL=postgresql://...

NVIDIA_NIM_API_KEY=your-key
NVIDIA_NIM_BASE_URL=https://integrate.api.nvidia.com/v1

OPENAI_API_KEY=your-key
OPENAI_BASE_URL=https://api.openai.com/v1

REQUEST_TIMEOUT_MS=60000
LOG_LEVEL=info
```

Do not require every provider credential to exist.

Validate required configuration during startup.

Fail with readable error messages when essential configuration is missing.

Never commit actual secrets.

Provide a complete .env.example.

# 15. DEVELOPER EXPERIENCE

Create:

- README.md
- .env.example
- API documentation.
- Local setup instructions.
- Provider configuration instructions.
- Example curl requests.
- Example streaming requests.
- OpenCode integration guide.

Provide a simple health endpoint:

GET /health

It should report gateway status and basic service health without exposing credentials.

Also consider:

GET /v1/models

Return the enabled models available through Routy in an OpenAI-compatible format.

Only expose models the gateway can actually serve.

# 16. OPEN CODE INTEGRATION

OpenCode is the first target application.

Provide a documented configuration that allows a developer to use Routy as an OpenAI-compatible provider.

The configuration should:

- Point to the Routy base URL.
- Use the Routy API key.
- Expose configured Routy models.
- Allow OpenCode to stream responses.
- Preserve tool calls.

Use the current OpenCode configuration format. Verify it against the installed OpenCode version instead of guessing the schema.

Test with a real coding task.

Example:

"Create a small TypeScript utility library with three functions, add unit tests, and ensure all tests pass."

Verify:

- Requests reach Routy.
- Model resolution works.
- Streaming works.
- Tool calls are preserved.
- The coding agent can complete the task.

Do not claim OpenCode compatibility based solely on a successful curl request.

# 17. TESTING REQUIREMENTS

Implement unit tests, integration tests, and provider contract tests.

## Unit tests

Test:

- Request validation.
- Model resolution.
- Provider resolution.
- Authentication.
- Cost calculation.
- Error normalization.
- Usage normalization.

## Provider contract tests

Use mocked upstream responses.

Test:

- Successful completion.
- Streaming completion.
- Tool calls.
- Missing usage metadata.
- Rate-limit errors.
- Authentication failures.
- Timeouts.
- Malformed responses.

## Integration tests

Test:

- POST /v1/chat/completions.
- Invalid API key.
- Unknown model.
- Non-streaming response.
- Streaming response.
- Tool-call round trip.
- Telemetry persistence.
- Provider failure.

Never require paid external API calls for the standard automated test suite.

Use mocked providers for deterministic tests.

Provide an optional smoke-test script for real provider credentials.

# 18. SUGGESTED PROJECT STRUCTURE

Adapt to the existing repository rather than enforcing this blindly.

```text
src/
  app.ts
  server.ts

  config/
    env.ts
    models.ts
    providers.ts

  api/
    routes/
      chat-completions.ts
      models.ts
      health.ts

    middleware/
      authentication.ts
      request-id.ts
      error-handler.ts

    schemas/
      chat-completion.schema.ts

  core/
    inference/
      inference.service.ts
      inference.types.ts
      inference.orchestrator.ts

    models/
      model-registry.ts
      model.types.ts

    providers/
      provider.interface.ts
      provider-registry.ts
      openai-compatible.provider.ts
      nvidia-nim.provider.ts

    streaming/
      sse.ts
      stream-normalizer.ts

  observability/
    telemetry.service.ts
    logger.ts
    metrics.ts

  pricing/
    cost-calculator.ts

  database/
    schema.ts
    client.ts

  utils/
    errors.ts
    ids.ts

tests/
  unit/
  integration/
  contracts/

scripts/
  smoke-test.ts
```

# 19. NON-GOALS — DO NOT IMPLEMENT IN PHASE 1

Avoid scope creep.

Do not implement:

- ML-based model selection.
- Correctness prediction.
- Output-length prediction.
- Matrix factorization.
- FLARE architecture.
- Reinforcement learning.
- Agent-level task evaluation.
- Autonomous model switching.
- Multi-step agent orchestration.
- Enterprise dashboards.
- Complex billing.
- Organization management.
- Distributed infrastructure.
- Full analytics frontend.

These belong to later phases.

However, keep the architecture extensible enough to support them.

# 20. DEFINITION OF DONE

Phase 1 is complete only when all the following conditions are met.

[ ] Routy starts locally using documented commands.

[ ] At least two provider configurations work.

[ ] A valid OpenAI-compatible request succeeds.

[ ] Streaming requests work.

[ ] Tool calls are preserved.

[ ] Unknown models return proper errors.

[ ] Invalid API keys are rejected.

[ ] Provider failures are normalized.

[ ] Request IDs are generated.

[ ] Token usage is recorded where available.

[ ] Estimated inference cost is recorded where calculable.

[ ] Request telemetry is persisted.

[ ] The model registry exposes configured models.

[ ] Automated tests pass.

[ ] The smoke test works with a real provider.

[ ] OpenCode successfully connects to Routy.

[ ] OpenCode can complete a real coding task through Routy.

[ ] The README explains how another developer can reproduce the integration.

# 21. IMPLEMENTATION PROCESS

Follow these steps.

STEP 1 — Repository audit

Inspect:

- Existing source code.
- Existing dependencies.
- Existing API endpoints.
- Existing database schema.
- Existing provider integrations.
- Environment configuration.
- Existing tests.

Report the current architecture and identify what can be reused.

STEP 2 — Implementation plan

Produce a short implementation plan showing:

- Components to modify.
- Components to create.
- Dependencies required.
- Database changes.
- Risks and compatibility concerns.

Do not start rewriting the repository before understanding it.

STEP 3 — Implement incrementally

Suggested order:

1. Configuration and normalized types.
2. Provider interface.
3. Provider registry.
4. Model registry.
5. First provider adapter.
6. Second provider adapter.
7. Inference orchestration.
8. Authentication and request validation.
9. Non-streaming endpoint.
10. Streaming endpoint.
11. Tool-call support.
12. Telemetry and persistence.
13. Cost estimation.
14. Health and models endpoints.
15. Tests and documentation.
16. OpenCode integration.

STEP 4 — Validate continuously

Run tests after each major component.

Do not leave broken code or placeholder implementations.

STEP 5 — Final report

At completion, provide:

- Implemented features.
- Architecture decisions.
- Files created or modified.
- Database migrations.
- Commands to run.
- Test results.
- Provider smoke-test results.
- OpenCode integration results.
- Known limitations.
- Outstanding issues.
- Recommended next steps for Phase 2.

# 22. ENGINEERING PRINCIPLES

1. Prefer simple, composable abstractions.
2. Avoid unnecessary dependencies.
3. Keep provider logic isolated.
4. Make failures observable.
5. Never expose secrets.
6. Preserve streaming semantics.
7. Do not fabricate usage or pricing data.
8. Never claim a feature works without testing it.
9. Do not silently swallow provider errors.
10. Keep the implementation extensible without overengineering.

The final result should be a functional inference gateway, not a collection of API wrappers.

The gateway must be ready to become the foundation of Routy's intelligent inference infrastructure.

Begin with the repository audit.