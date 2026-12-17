import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { genCloudRequestId, genRequestId } from "../../src/api/middleware/request-id.js";
import { parseTag } from "../../src/cloud/tags.js";
import { InferenceTracker } from "../../src/core/inference/inference.tracker.js";
import { BatchWriter } from "../../src/observability/batch-writer.js";
import { DropLogLimiter, tenantRow } from "../../src/observability/tenant-ids.js";
import { InMemoryTelemetrySink, TelemetryService, type TelemetrySink } from "../../src/observability/telemetry.service.js";

// GW-4: whose row it is, its tag, and drops named by project.

const TENANT = { projectId: "11111111-0000-4000-8000-000000000001", environmentId: "11111111-0000-4000-8000-000000000002", apiKeyId: "11111111-0000-4000-8000-000000000003" };
const logger = (lines: string[]) => pino({ level: "info" }, { write: (s: string) => void lines.push(s) });

describe("x-routy-tag (C11.3)", () => {
  it("accepts 1-64 chars of [A-Za-z0-9._:-], ignores anything else", () => {
    for (const ok of ["support-bot", "a", "team:search_v2.1", "x".repeat(64)]) expect(parseTag(ok)).toEqual({ tag: ok, invalid: false });
    for (const bad of ["", "x".repeat(65), "has space", "emoji🙂", "a/b", "a\nb"]) expect(parseTag(bad)).toEqual({ tag: null, invalid: true });
    expect(parseTag(undefined)).toEqual({ tag: null, invalid: false });
  });
});

describe("request ids (C11.4)", () => {
  it("cloud mode ignores a client-sent X-Request-Id", () => {
    const req = { headers: { "x-request-id": "client-request-1" } } as never;
    expect(genRequestId(req)).toBe("client-request-1");
    expect(genCloudRequestId()).toMatch(/^req_[0-9a-f]{32}$/);
    expect(genCloudRequestId()).not.toBe(genCloudRequestId());
  });
});

describe("tenant columns", () => {
  it("are set from the tracker, and null without a tenant", async () => {
    const sink = new InMemoryTelemetrySink();
    const service = new TelemetryService(sink, pino({ level: "silent" }));
    const cloud = new InferenceTracker("req_cloud0001", service);
    cloud.tenant = TENANT;
    cloud.tag = "search";
    cloud.succeed();
    new InferenceTracker("req_self00001", service).succeed();
    expect(sink.records[0]).toMatchObject({ tenant: TENANT, tag: "search" });
    expect(sink.records[1]).not.toHaveProperty("tenant");
    expect(tenantRow(undefined)).toEqual({ projectId: null, environmentId: null, apiKeyId: null });
  });
});

describe("dropped telemetry names the project and never throws", () => {
  it("warns once per project per 10 s", () => {
    const limiter = new DropLogLimiter();
    expect([limiter.due("a", 0), limiter.due("a", 9_999), limiter.due("b", 1), limiter.due("a", 10_000)]).toEqual([true, false, true, true]);
  });

  it("TelemetryService: a full backlog drops the record", () => {
    const lines: string[] = [];
    const stuck: TelemetrySink = { name: "stuck", record: () => new Promise(() => {}), flush: async () => {}, healthy: async () => null };
    const service = new TelemetryService(stuck, logger(lines), 1);
    for (let i = 0; i < 3; i++) {
      const t = new InferenceTracker(`req_drop0000${i}`, service);
      t.tenant = TENANT;
      t.succeed();
    }
    expect(service.dropped).toBe(2);
    const warnings = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ project_id: TENANT.projectId, msg: "telemetry sink is not keeping up: record dropped" });
  });

  it("BatchWriter: one warning per project whose rows were lost", async () => {
    const lines: string[] = [];
    const writer = new BatchWriter<{ p: string }>({
      name: "rows",
      logger: logger(lines),
      maxAttempts: 1,
      projectOf: (r) => r.p,
      write: async () => {
        throw new Error("down");
      },
    });
    for (const p of ["a", "a", "b"]) writer.add({ p });
    await writer.flush();
    expect(writer.dropped).toBe(3);
    const dropped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "telemetry rows dropped");
    expect(dropped.map((l) => l.project_id)).toEqual(["a", "b"]);
  });
});
