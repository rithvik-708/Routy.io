import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../src/database/client.js";
import { PostgresQualityCheckSink } from "../../src/observability/quality-check.sink.js";

const url = process.env["TEST_DATABASE_URL"];

describe.skipIf(!url)("quality_checks (PostgreSQL, #139)", () => {
  let db: DatabaseHandle;
  beforeAll(() => {
    db = createDatabase(url!);
  });
  afterAll(async () => {
    await db?.close();
  });

  it("records checks and loads pass counts per model and category for one rubric", async () => {
    await db.sql`delete from quality_checks where model_id like 'qc-test-%'`;
    const sink = new PostgresQualityCheckSink(db);
    const base = { decisionId: null, baselineModelId: "b", judgeModelId: "j", createdAt: new Date() };
    await sink.record({ ...base, requestId: "1", modelId: "qc-test-a", category: "chat", score: 5, passed: true, rubricVersion: "v-test" });
    await sink.record({ ...base, requestId: "2", modelId: "qc-test-a", category: "chat", score: 2, passed: false, rubricVersion: "v-test" });
    await sink.record({ ...base, requestId: "3", modelId: "qc-test-a", category: "chat", score: 5, passed: true, rubricVersion: "v-old" });
    const counts = (await sink.loadCounts(1, "v-test")).filter((c) => c.modelId.startsWith("qc-test-"));
    expect(counts).toEqual([{ modelId: "qc-test-a", category: "chat", passed: 1, total: 2 }]);
  });
});
