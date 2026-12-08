import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { loadTasks, TASKS_ROOT } from "./tasks.js";

/**
 * Holdout hygiene (issue #14).
 *
 * A holdout split estimates how well routing generalises only while nothing has been tuned on its
 * results. Once its results inform a change, it is "burned": later runs on it are not an unbiased
 * estimate. The registry (benchmarks/tasks/holdouts.json) records, per dataset version:
 *   - sealed: the holdout has not been run. Its content hash is recorded when sealed; a run refuses to start
 *     if the files changed since (a sealed holdout must never be edited: build a new dataset version).
 *   - burned: it has been run and its results seen. The runner refuses to run it again unless
 *     --allow-burned-holdout is given, and then labels the report as not an unbiased estimate.
 * A holdout run on a sealed holdout burns it before its first session (results are seen as sessions
 * finish): the registry records the run. Resuming that same run directory is allowed. A dataset without a registry entry cannot be run on holdout.
 */
export const REGISTRY_PATH = join(TASKS_ROOT, "holdouts.json");

const entrySchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("sealed"),
      sealedOn: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      note: z.string().optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("burned"),
      since: z.string().min(1),
      /** Result directories of the holdout runs (relative to the repository root), oldest first. */
      runs: z.array(z.string()),
      /** What the results informed, e.g. "R-02 (issue #2, PR #17)". */
      informed: z.array(z.string()).default([]),
      reason: z.string().min(1),
      /** The digest when it was sealed, if it was sealed through the registry. */
      sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })
    .strict(),
]);
export type HoldoutEntry = z.infer<typeof entrySchema>;

export const registrySchema = z.object({ $comment: z.string().optional(), datasets: z.record(z.string(), entrySchema) }).strict();
export type HoldoutRegistry = z.infer<typeof registrySchema>;

export function loadRegistry(path = REGISTRY_PATH): HoldoutRegistry {
  if (!existsSync(path)) return { datasets: {} };
  return registrySchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function saveRegistry(reg: HoldoutRegistry, path = REGISTRY_PATH): void {
  writeFileSync(path, JSON.stringify(reg, null, 2) + "\n");
}

/**
 * Content hash of a dataset's holdout: every file of every holdout task directory (task.json, workspace,
 * hidden tests, references, mutants), as sorted "relative path NUL content" records. Line endings are
 * normalised so the hash is the same on every OS.
 */
export function holdoutDigest(version: string): string {
  const files: string[] = [];
  const base = join(TASKS_ROOT, version);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  for (const t of loadTasks(version)) if (t.split === "holdout") walk(t.dir);
  if (files.length === 0) throw new Error(`dataset ${version} has no holdout tasks`);
  const h = createHash("sha256");
  for (const f of files.map((p) => relative(base, p).replace(/\\/g, "/")).sort()) {
    h.update(f);
    h.update("\0");
    h.update(readFileSync(join(base, f), "utf8").replace(/\r\n/g, "\n"));
    h.update("\0");
  }
  return h.digest("hex");
}

export interface HoldoutCheck {
  status: "sealed" | "burned";
  /** Set when a burned holdout is run anyway: the report must say so. */
  warning?: string;
  /** True when this run continues the run that burned the holdout (--resume of that directory). */
  continuing: boolean;
}

/** Whether a holdout run may start. Throws with the reason when it may not. */
export function checkHoldoutRun(
  version: string,
  opts: { registry: HoldoutRegistry; runDir: string; allowBurned: boolean; digest?: () => string },
): HoldoutCheck {
  const entry = opts.registry.datasets[version];
  if (!entry) {
    throw new Error(`dataset ${version} has no entry in the holdout registry (benchmarks/tasks/holdouts.json): seal its holdout first with \`pnpm bench:holdout seal ${version}\``);
  }
  if (entry.status === "sealed") {
    const now = (opts.digest ?? (() => holdoutDigest(version)))();
    if (now !== entry.sha256) {
      throw new Error(`the ${version} holdout changed since it was sealed on ${entry.sealedOn} (sha256 ${entry.sha256.slice(0, 12)}… now ${now.slice(0, 12)}…): a sealed holdout must not be edited; build a new dataset version instead`);
    }
    return { status: "sealed", continuing: false };
  }
  if (entry.runs.includes(opts.runDir)) {
    // The run that burned it started on a sealed holdout; later runs were on a burned one, and their
    // report keeps saying so when resumed.
    if (entry.runs[0] === opts.runDir) return { status: "sealed", continuing: true };
    return { status: "burned", continuing: true, warning: burnedWarning(version, entry) };
  }
  if (!opts.allowBurned) {
    throw new Error(`the ${version} holdout is burned (since ${entry.since}: ${entry.reason}). Its results no longer estimate generalisation. Evaluate on a sealed holdout, or pass --allow-burned-holdout to run it anyway (the report will say it is biased)`);
  }
  return { status: "burned", continuing: false, warning: burnedWarning(version, entry) };
}

function burnedWarning(version: string, entry: Extract<HoldoutEntry, { status: "burned" }>): string {
  return `BURNED HOLDOUT: the ${version} holdout has been burned since ${entry.since} (${entry.reason}). These results are NOT an unbiased estimate of generalisation.`;
}

/** Record a holdout run in the registry: a sealed holdout becomes burned; a burned one gets the run appended. */
export function burnHoldout(reg: HoldoutRegistry, version: string, run: { dir: string; date: string; gitSha: string }): HoldoutRegistry {
  const entry = reg.datasets[version];
  const reason = `holdout run ${run.dir} at git ${run.gitSha.slice(0, 12)}; its results have been seen`;
  const next: HoldoutEntry =
    !entry || entry.status === "sealed"
      ? { status: "burned", since: run.date, runs: [run.dir], informed: [], reason, ...(entry?.status === "sealed" ? { sha256: entry.sha256 } : {}) }
      : entry.runs.includes(run.dir)
        ? entry
        : { ...entry, runs: [...entry.runs, run.dir] };
  return { ...reg, datasets: { ...reg.datasets, [version]: next } };
}

/** Seal a dataset's holdout. Refuses to replace an existing entry: a burned holdout cannot be unburned. */
export function sealHoldout(reg: HoldoutRegistry, version: string, date: string, digest = holdoutDigest(version)): HoldoutRegistry {
  if (reg.datasets[version]) throw new Error(`dataset ${version} is already in the holdout registry (${reg.datasets[version]!.status}); a holdout is sealed once`);
  return { ...reg, datasets: { ...reg.datasets, [version]: { status: "sealed", sealedOn: date, sha256: digest } } };
}
