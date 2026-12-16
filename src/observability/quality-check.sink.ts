import { and, eq, gte, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../database/client.js";
import { qualityChecks } from "../database/schema.js";
import type { QualityCheckRecord, QualityCheckSink } from "../core/routing/quality/quality-checker.js";
import type { LiveCount } from "../core/routing/quality/quality-store.js";

/** quality_checks rows (#139): scores and ids only. */
export class PostgresQualityCheckSink implements QualityCheckSink {
  constructor(private readonly handle: DatabaseHandle) {}

  async record(r: QualityCheckRecord): Promise<void> {
    await this.handle.db.insert(qualityChecks).values(r);
  }

  /** Pass counts per model and category since `days` ago for one rubric: seeds the quality store at startup. */
  async loadCounts(days: number, rubricVersion: string): Promise<LiveCount[]> {
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.handle.db
      .select({
        modelId: qualityChecks.modelId,
        category: qualityChecks.category,
        passed: sql<number>`count(*) filter (where ${qualityChecks.passed})::int`,
        total: sql<number>`count(*)::int`,
      })
      .from(qualityChecks)
      .where(and(gte(qualityChecks.createdAt, since), eq(qualityChecks.rubricVersion, rubricVersion)))
      .groupBy(qualityChecks.modelId, qualityChecks.category);
    return rows.map((r) => ({ ...r, passed: Number(r.passed), total: Number(r.total) }));
  }
}
