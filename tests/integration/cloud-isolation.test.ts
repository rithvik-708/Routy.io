import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answer, APP_URL, makeTenant, startCloudApp, stubSql, upstreamError, type CloudTestApp, type TestTenant } from "../helpers/cloud-app.js";

// GW-4 through the real app in cloud mode, without a database: per-tenant routing and shadow,
// and the isolation checklist (contract C9, C11.3-C11.5; issue #168).

const TOOLS = [{ type: "function", function: { name: "edit", parameters: { type: "object", properties: {} } } }];

let cloud: CloudTestApp;
let a: TestTenant, b: TestTenant, free: TestTenant, quiet: TestTenant, cheap: TestTenant, autoEnv: TestTenant;

beforeAll(async () => {
  a = makeTenant("alpha", ["openai", "anthropic"]);
  b = makeTenant("beta", ["openai"]);
  free = makeTenant("free", ["openai"], { effective_plan: "free", mode: "auto" });
  quiet = makeTenant("quiet", ["openai"], { mode: "passthrough" });
  cheap = makeTenant("cheap", ["openai", "anthropic"], { strategy: "cheapest" });
  autoEnv = makeTenant("auto-env", ["openai"], { mode: "auto" });
  cloud = await startCloudApp({ tenants: [a, b, free, quiet, cheap, autoEnv] });
});
afterAll(async () => {
  await cloud.app.close();
});
beforeEach(async () => {
  await cloud.settle();
  cloud.respond(null);
  cloud.calls.length = 0;
  cloud.records.length = 0;
  cloud.decisions.length = 0;
  cloud.lines.length = 0;
});

describe("modes (C9)", () => {
  it("shadow: serves the named model and records what routing would have picked, from the tenant's models", async () => {
    const res = await cloud.chat(b, { model: "gpt-big" });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ "x-routy-model": "gpt-big", "x-routy-provider": "openai", "x-routy-routing-mode": "shadow" });
    expect(cloud.calls.map((c) => c.model)).toEqual(["gpt-big"]); // nothing extra is called
    await cloud.settle();
    expect(cloud.decisions).toHaveLength(1);
    const d = cloud.decisions[0]!;
    expect(d).toMatchObject({ mode: "shadow", requestedModel: "gpt-big", executedModel: "gpt-big", strategy: "balanced", tenant: { projectId: b.row.project_id } });
    // b has only an OpenAI key: its routable OpenAI models, nothing else.
    expect(d.candidates.map((c) => c.modelId).sort()).toEqual(["gpt-big", "gpt-small"]);
    // Simple question, balanced: the small model, cheaper by measured tokens (1,000 in, 100 out).
    expect(d.selectedModel).toBe("gpt-small");
    expect(d.shadowCostDeltaSource).toBe("measured");
    expect(d.shadowCostDeltaUsd).toBeCloseTo((1000 * (0.1 - 10) + 100 * (0.4 - 30)) / 1e6, 9);
  });

  it("shadow: measures the saving for a model outside the candidates too (priced, not routable)", async () => {
    expect((await cloud.chat(b, { model: "gpt-legacy" })).statusCode).toBe(200);
    await cloud.settle();
    expect(cloud.decisions[0]).toMatchObject({ executedModel: "gpt-legacy", selectedModel: "gpt-small", shadowAgreement: false, shadowCostDeltaSource: "measured" });
    expect(cloud.decisions[0]!.shadowCostDeltaUsd).toBeLessThan(0);
  });

  it("passthrough: no decision, no session, routing controls ignored; auto is refused", async () => {
    const res = await cloud.chat(quiet, { model: "gpt-big", routing: { strategy: "cheapest" } }, { "x-routy-session-id": "s-1" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-routy-routing-mode"]).toBeUndefined();
    expect(res.headers["x-routy-session-id"]).toBeUndefined();
    const auto = await cloud.chat(quiet, { model: "auto" });
    expect([auto.statusCode, auto.json().error.code]).toEqual([400, "routing_disabled"]);
    await cloud.settle();
    expect(cloud.decisions).toHaveLength(0);
    expect(cloud.records).toHaveLength(2); // the rows are still written
  });

  it("auto environment: behaves as shadow on Free, and on Pro until GW-9", async () => {
    for (const t of [free, autoEnv]) {
      const res = await cloud.chat(t, { model: "gpt-big" });
      expect([res.headers["x-routy-model"], res.headers["x-routy-routing-mode"]]).toEqual(["gpt-big", "shadow"]);
    }
  });

  it('model "auto": routed on Pro with the environment\'s strategy and the tenant\'s own keys; 403 on Free', async () => {
    const refused = await cloud.chat(free, { model: "auto" });
    expect([refused.statusCode, refused.json().error.code]).toEqual([403, "plan_feature_unavailable"]);
    expect(cloud.calls).toHaveLength(0);

    const res = await cloud.chat(cheap, { model: "routy/auto" });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ "x-routy-model": "gpt-small", "x-routy-routing-mode": "intelligent" });
    expect(cloud.calls).toEqual([{ provider: "openai", apiKey: cheap.providerKeys.openai, model: "gpt-small", stream: false }]);
    await cloud.settle();
    expect(cloud.decisions.at(-1)).toMatchObject({ mode: "intelligent", strategy: "cheapest", requestedModel: "routy/auto", selectedModel: "gpt-small" });
  });

  it("clients can't change strategy, constraints or shadow", async () => {
    for (const routing of [{ strategy: "cheapest" }, { max_cost_usd: 1 }, { mode: "shadow" }, { fallback_models: ["gpt-small"] }]) {
      const res = await cloud.chat(b, { model: "gpt-big", routing });
      expect([res.statusCode, res.json().error.code], JSON.stringify(routing)).toEqual([400, "invalid_routing_control"]);
    }
  });

  it("auto falls back to the next model on the tenant's other key", async () => {
    cloud.respond((c) => (c.provider === "openai" ? upstreamError(503) : answer(c)));
    const res = await cloud.chat(cheap, { model: "auto" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-routy-model"]).toBe("claude-small");
    expect(cloud.calls.map((c) => [c.model, c.apiKey])).toEqual([
      ["gpt-small", cheap.providerKeys.openai],
      ["claude-small", cheap.providerKeys.anthropic],
    ]);
  });
});

describe("isolation checklist (2.6)", () => {
  it("1. rows carry project, environment, key and tag; an invalid tag is ignored with a warning", async () => {
    await cloud.chat(a, { model: "gpt-big" }, { "x-routy-tag": "support-bot" });
    const bad = await cloud.chat(b, { model: "gpt-big" }, { "x-routy-tag": "not a valid tag!" });
    expect(bad.statusCode).toBe(200);
    await cloud.settle();
    const ids = (t: TestTenant) => ({ projectId: t.row.project_id, environmentId: t.row.environment_id, apiKeyId: t.row.key_id });
    expect(cloud.records.map((r) => [r.tenant, r.tag])).toEqual([
      [ids(a), "support-bot"],
      [ids(b), null],
    ]);
    expect(cloud.decisions.map((d) => d.tenant)).toEqual([ids(a), ids(b)]);
    const warning = cloud.lines.find((l) => l.includes("ignored an invalid x-routy-tag"));
    expect(warning).toBeDefined();
    expect(warning).not.toContain("not a valid tag");
  });

  it("2. the same session id in two tenants is two sessions, with no shared affinity", async () => {
    const headers = { "x-routy-session-id": "session-1" };
    // a's session is anchored on the model that served it, b's on its own.
    cloud.respond((c) => (c.apiKey === a.providerKeys.openai ? upstreamError(503) : answer(c)));
    const ra = await cloud.chat(a, { model: "auto", tools: TOOLS }, headers);
    const rb = await cloud.chat(b, { model: "auto", tools: TOOLS }, headers);
    expect([ra.statusCode, rb.statusCode]).toEqual([200, 200]);
    // Both clients see the id they sent.
    expect([ra.headers["x-routy-session-id"], rb.headers["x-routy-session-id"]]).toEqual(["session-1", "session-1"]);
    expect(ra.headers["x-routy-provider"]).toBe("anthropic");
    expect(rb.headers["x-routy-provider"]).toBe("openai");
    await cloud.settle();
    const sa = await cloud.sessions.peek(`${a.row.environment_id}:session-1`);
    const sb = await cloud.sessions.peek(`${b.row.environment_id}:session-1`);
    expect([sa!.requestCount, sb!.requestCount]).toEqual([1, 1]);
    expect(sa!.currentProvider).toBe("anthropic");
    expect(sb!.currentProvider).toBe("openai");
    expect(sa!.tenant).toEqual({ projectId: a.row.project_id, environmentId: a.row.environment_id, apiKeyId: a.row.key_id });
    expect(await cloud.sessions.peek("session-1")).toBeNull();
    expect(cloud.records.map((r) => r.sessionId)).toEqual([`${a.row.environment_id}:session-1`, `${b.row.environment_id}:session-1`]);
  });

  it("2. the longest client session id and the OpenCode header work", async () => {
    const long = "s".repeat(128);
    const res = await cloud.chat(b, { model: "gpt-big" }, { "x-routy-session-id": long });
    expect([res.statusCode, res.headers["x-routy-session-id"]]).toEqual([200, long]);
    const oc = await cloud.chat(b, { model: "gpt-big" }, { "x-opencode-session-id": "ses_opencode" });
    expect(oc.headers["x-routy-session-id"]).toBe("ses_opencode");
    expect(await cloud.sessions.peek(`${b.row.environment_id}:ses_opencode`)).not.toBeNull();
  });

  it("3. one project's failures don't move another's routing", async () => {
    const [bad, good] = [makeTenant("stats-bad", ["openai"], { strategy: "cheapest" }), makeTenant("stats-good", ["openai"], { strategy: "cheapest" })];
    cloud.tenants.push(bad, good);
    cloud.respond((c) => (c.apiKey === bad.providerKeys.openai && c.model === "gpt-small" ? upstreamError(500) : answer(c)));
    for (let i = 0; i < 6; i++) await cloud.chat(bad, { model: "gpt-small" });
    cloud.respond(null);
    expect((await cloud.chat(bad, { model: "auto" })).headers["x-routy-model"]).toBe("gpt-big");
    expect((await cloud.chat(good, { model: "auto" })).headers["x-routy-model"]).toBe("gpt-small");
  });

  it("4. a 429 and a rejected key hold only the credential that got them", async () => {
    const [x, y] = [makeTenant("cred-x", ["openai", "anthropic"], { strategy: "cheapest" }), makeTenant("cred-y", ["openai"], { strategy: "cheapest" })];
    cloud.tenants.push(x, y);
    cloud.respond((c) => (c.apiKey === x.providerKeys.openai ? upstreamError(429, { "retry-after": "30" }) : answer(c)));
    expect((await cloud.chat(x, { model: "gpt-small" })).statusCode).toBe(429);
    expect((await cloud.chat(y, { model: "gpt-small" })).statusCode).toBe(200);

    cloud.respond((c) => (c.apiKey === x.providerKeys.anthropic ? upstreamError(401) : answer(c)));
    expect((await cloud.chat(x, { model: "claude-small" })).json().error.code).toBe("provider_authentication_failed");
    // Routing leaves the rejected key alone for 60 s (its other key is held by the 429).
    cloud.calls.length = 0;
    await cloud.chat(x, { model: "auto" });
    expect(cloud.calls.filter((c) => c.provider === "anthropic")).toEqual([]);
    expect((await cloud.chat(y, { model: "auto" })).statusCode).toBe(200);
  });

  it("5. the spend cap is per environment, checked after model resolution", async () => {
    const capped = makeTenant("capped", ["openai"], { daily_spend_cap_usd: "0.01" });
    const sibling = makeTenant("capped", ["openai"], { project_id: capped.row.project_id, environment: "production" });
    cloud.tenants.push(capped, sibling);
    // 1,000 in and 100 out on gpt-big = $0.013: the first request passes, the second is over.
    expect((await cloud.chat(capped, { model: "gpt-big" })).statusCode).toBe(200);
    const over = await cloud.chat(capped, { model: "gpt-big" });
    expect(over.statusCode).toBe(429);
    expect(over.json().error).toMatchObject({
      type: "rate_limit_error",
      code: "daily_spend_cap_reached",
      message: `This environment reached its daily spend cap of $0.01 set in Routy. Raise it at ${APP_URL}/p/capped/routing, or wait until 00:00 UTC`,
    });
    const retryAfter = Number(over.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    // C10: model resolution errors come first.
    expect((await cloud.chat(capped, { model: "claude-big" })).json().error.code).toBe("provider_not_configured");
    // The project's other environment has its own cap (none).
    expect((await cloud.chat(sibling, { model: "gpt-big" })).statusCode).toBe(200);
    expect(cloud.calls).toHaveLength(2);
  });

  it("9. x-request-id is always Routy's: the same client id from two tenants is two requests", async () => {
    const headers = { "x-request-id": "client-chosen-id" };
    const [ra, rb] = [await cloud.chat(a, { model: "gpt-big" }, headers), await cloud.chat(b, { model: "gpt-big" }, headers)];
    const ids = [ra.headers["x-request-id"], rb.headers["x-request-id"]];
    expect(ids[0]).toMatch(/^req_[0-9a-f]{32}$/);
    expect(ids[1]).toMatch(/^req_[0-9a-f]{32}$/);
    expect(ids[0]).not.toBe(ids[1]);
    await cloud.settle();
    expect(cloud.records.map((r) => r.requestId)).toEqual(ids);
    for (const [i, t] of [a, b].entries()) {
      expect(cloud.decisions.find((d) => d.requestId === ids[i])!.tenant!.projectId).toBe(t.row.project_id);
    }
  });
});

describe("our own failures never fail a request", () => {
  it("counts a dropped row as analysed, and serves while telemetry, stats and usage are all failing", async () => {
    const t = makeTenant("unlucky", ["openai"], { daily_spend_cap_usd: "100" });
    const down = () => Promise.reject(new Error("database is down"));
    const broken = await startCloudApp({
      tenants: [t],
      sql: stubSql(down),
      telemetrySink: { name: "down", record: () => new Promise(() => {}), flush: async () => {}, healthy: async () => false },
      routingSink: { name: "down", record: down, flush: async () => {} },
      app: {
        telemetryMaxPending: 1,
        shutdownFlushMs: 10,
        sessionStore: { name: "down", load: down, save: down, expireIdle: down, deleteEndedBefore: down },
      },
    });
    try {
      for (let i = 0; i < 3; i++) {
        const res = await broken.chat(t, { model: i === 2 ? "auto" : "gpt-big" }, { "x-routy-session-id": "s" });
        expect(res.statusCode).toBe(200);
      }
      expect(broken.telemetry.dropped).toBe(2);
      const drop = broken.lines.find((l) => l.includes("record dropped"));
      expect(JSON.parse(drop!)).toMatchObject({ project_id: t.row.project_id });
      // Two gpt-big and one gpt-small, whatever happened to their rows.
      expect(broken.usage.spentToday({ projectId: t.row.project_id, environmentId: t.row.environment_id })).toBeCloseTo(2 * 0.013 + 0.00014, 9);
      await broken.usage.flush();
      expect(broken.usage.pendingProjects).toBe(1); // kept for the next try
    } finally {
      await broken.app.close();
    }
  });

  it("ROUTY_PASSTHROUGH overrides every environment", async () => {
    const t = makeTenant("killed", ["openai"]);
    const killed = await startCloudApp({ tenants: [t], app: { passthrough: true } });
    try {
      const res = await killed.chat(t, { model: "gpt-big" });
      expect([res.statusCode, res.headers["x-routy-routing-mode"]]).toEqual([200, undefined]);
      expect((await killed.chat(t, { model: "auto" })).json().error.code).toBe("routing_disabled");
      await killed.settle();
      expect(killed.decisions).toHaveLength(0);
    } finally {
      await killed.app.close();
    }
  });
});
