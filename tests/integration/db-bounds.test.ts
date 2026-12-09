import { describe, expect, it } from "vitest";
import { pino } from "pino";
import { createDatabase } from "../../src/database/client.js";
import { RoutingTelemetryService, type RoutingTelemetryRecord, type RoutingTelemetrySink } from "../../src/observability/routing-telemetry.service.js";
import { TelemetryService, type TelemetrySink } from "../../src/observability/telemetry.service.js";
import { startMockUpstream } from "../helpers/mock-upstream.js";
import { startTestApp } from "../helpers/test-app.js";

const silent = pino({ level: "silent" });
const url = process.env["TEST_DATABASE_URL"];

/** A sink whose database never answers. */
const stuckSink = (): TelemetrySink => ({
  name: "stuck",
  record: () => new Promise(() => {}),
  flush: () => new Promise(() => {}),
  healthy: () => new Promise(() => {}),
});

describe("bounded behaviour when the database is slow (D-19)", () => {
  it("answers /health within about a second when the telemetry store is stuck", async () => {
    const upstream = await startMockUpstream();
    const app = await startTestApp({ upstreamUrl: upstream.url, sink: stuckSink() });
    try {
      const t0 = Date.now();
      const res = await fetch(`${app.baseUrl}/health`);
      expect(Date.now() - t0).toBeLessThan(1_800);
      expect((await res.json()) as any).toMatchObject({ status: "degraded", telemetry: { healthy: false } });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("caps telemetry writes in flight and counts what it drops", () => {
    const svc = new TelemetryService(stuckSink(), silent, 3);
    const t = { requestId: "r", usage: { inputTokens: null, outputTokens: null, totalTokens: null, source: "unavailable" } } as never;
    for (let i = 0; i < 10; i++) svc.record(t);
    expect(svc.dropped).toBe(7);
  });

  it("caps routing-telemetry writes in flight and counts what it drops", () => {
    const stuck: RoutingTelemetrySink = { name: "stuck", record: () => new Promise(() => {}), flush: async () => {} };
    const svc = new RoutingTelemetryService(stuck, silent, 2);
    for (let i = 0; i < 5; i++) svc.track(Promise.resolve({ requestId: "r" } as RoutingTelemetryRecord));
    expect(svc.dropped).toBe(3);
  });

  it("does not hang on close when pending writes never finish", async () => {
    const upstream = await startMockUpstream();
    const app = await startTestApp({ upstreamUrl: upstream.url, sink: stuckSink(), shutdownFlushMs: 200 });
    const t0 = Date.now();
    await app.close();
    expect(Date.now() - t0).toBeLessThan(1_500);
    await upstream.close();
  });

  it("ping answers false within its timeout when the server does not answer", async () => {
    // A port with nothing listening that accepts no connection: connect_timeout is 10 s, the ping must not wait for it.
    const db = createDatabase("postgresql://u:p@10.255.255.1:5432/x");
    const t0 = Date.now();
    expect(await db.ping(300)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);
    void db.close().catch(() => {});
  });

  it.skipIf(!url)("sets statement_timeout and application_name on the pool", async () => {
    const db = createDatabase(url!, { max: 1, statementTimeoutMs: 1234, applicationName: "routy-test" });
    try {
      const [r] = await db.sql`select current_setting('statement_timeout') as st, current_setting('application_name') as app`;
      expect(r).toMatchObject({ st: "1234ms", app: "routy-test" });
      await expect(db.sql`select pg_sleep(2)`).rejects.toThrow(/statement timeout/);
    } finally {
      await db.close();
    }
  });
});
