import { readFileSync } from "node:fs";
import { JUDGE_RUBRIC_VERSION } from "../../../audit/replay/scoring.js";
import type { ModelConfig } from "../../models/model.types.js";
import type { LiveCount } from "./quality-store.js";

/**
 * Seed live quality from an audit replay (replay.json from `pnpm audit:replay`, #132): each
 * candidate's judged samples count as uncategorized ("*") checks for the Routy model that serves
 * the same provider:model. Rows without a judge score, other rubric versions and candidates no
 * configured model serves are skipped.
 */
export function replaySeedCounts(path: string, models: readonly ModelConfig[], passScore: number): { counts: LiveCount[]; skipped: number } {
  const replay = JSON.parse(readFileSync(path, "utf8")) as { kind?: unknown; rubricVersion?: unknown; rows?: unknown };
  if (replay.kind !== "routy.audit.replay.v1" || !Array.isArray(replay.rows)) throw new Error(`${path} is not a routy.audit.replay.v1 file`);
  if (replay.rubricVersion !== JUDGE_RUBRIC_VERSION) throw new Error(`${path} was judged with rubric '${String(replay.rubricVersion)}', not '${JUDGE_RUBRIC_VERSION}'`);
  const byRef = new Map(models.map((m) => [`${m.providerId}:${m.providerModelId}`, m.id]));
  const counts = new Map<string, LiveCount>();
  let skipped = 0;
  for (const r of replay.rows as Array<{ model?: unknown; judgeScore?: unknown }>) {
    const id = typeof r.model === "string" ? byRef.get(r.model) : undefined;
    if (!id || typeof r.judgeScore !== "number") {
      skipped++;
      continue;
    }
    const c = counts.get(id) ?? { modelId: id, category: "*", passed: 0, total: 0 };
    c.total++;
    if (r.judgeScore >= passScore) c.passed++;
    counts.set(id, c);
  }
  return { counts: [...counts.values()], skipped };
}
