/**
 * Holdout registry tool (issue #14). See benchmarks/lib/holdouts.ts and docs/SPLIT_HYGIENE.md.
 *
 *   pnpm bench:holdout status            every dataset's holdout status
 *   pnpm bench:holdout verify            every sealed holdout still matches its recorded hash (exit 1 if not)
 *   pnpm bench:holdout seal <version>    seal a dataset's holdout (once; before anyone runs it)
 */
import { holdoutDigest, loadRegistry, saveRegistry, sealHoldout } from "./lib/holdouts.js";
import { benchArgv } from "./lib/cli-args.js";

const [cmd, version] = benchArgv();
const reg = loadRegistry();

if (cmd === "status") {
  for (const [v, e] of Object.entries(reg.datasets).sort()) {
    if (e.status === "sealed") console.log(`${v}: sealed on ${e.sealedOn} (sha256 ${e.sha256.slice(0, 12)}…), never run`);
    else console.log(`${v}: BURNED since ${e.since}: ${e.reason}${e.informed.length ? `; informed ${e.informed.join(", ")}` : ""}`);
  }
} else if (cmd === "verify") {
  let bad = 0;
  for (const [v, e] of Object.entries(reg.datasets)) {
    if (e.status !== "sealed") continue;
    const now = holdoutDigest(v);
    if (now === e.sha256) console.log(`${v}: sealed holdout unchanged`);
    else {
      bad++;
      console.error(`${v}: sealed holdout CHANGED (recorded ${e.sha256.slice(0, 12)}…, now ${now.slice(0, 12)}…)`);
    }
  }
  process.exitCode = bad ? 1 : 0;
} else if (cmd === "seal" && version) {
  const next = sealHoldout(reg, version, new Date().toISOString().slice(0, 10));
  saveRegistry(next);
  console.log(`sealed the ${version} holdout: sha256 ${(next.datasets[version] as { sha256: string }).sha256}`);
} else {
  console.error("usage: pnpm bench:holdout status | verify | seal <version>");
  process.exitCode = 2;
}
