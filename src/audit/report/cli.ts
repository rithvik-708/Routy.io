/**
 * pnpm audit:report: write the audit report (markdown; print it to PDF) from audit:import and
 * audit:replay outputs.
 *
 *   pnpm audit:report --usage audit-data/usage.json [--replay audit-out/replay/replay.json] \
 *     --move openai:gpt-4o=deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo --out audit-out/report.md
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadPriceSheet } from "../../config/price-sheet.js";
import { parseMove, renderReport, type ReplayFile, type UsageFile } from "./report.js";

function main() {
  const { values } = parseArgs({
    options: {
      usage: { type: "string" },
      replay: { type: "string" },
      move: { type: "string", multiple: true },
      out: { type: "string", default: "audit-out/report.md" },
      "pass-score": { type: "string", default: "4" },
      "price-sheet": { type: "string" },
    },
  });
  if (!values.usage) throw new Error("--usage <usage.json from audit:import> is required");
  const usage = JSON.parse(readFileSync(resolve(values.usage), "utf8")) as UsageFile;
  if (usage.kind !== "routy.audit.usage.v1") throw new Error(`${values.usage} is not an audit:import usage.json`);
  const replay = values.replay ? (JSON.parse(readFileSync(resolve(values.replay), "utf8")) as ReplayFile) : undefined;
  if (replay && replay.kind !== "routy.audit.replay.v1") throw new Error(`${values.replay} is not an audit:replay replay.json`);
  const md = renderReport({
    usage,
    replay,
    moves: (values.move ?? []).map(parseMove),
    sheet: loadPriceSheet(values["price-sheet"] ?? "config/price-sheet.json"),
    passScore: Number(values["pass-score"]),
  });
  const out = resolve(values.out!);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, md);
  console.log(`audit:report: wrote ${out}`);
}

if (process.argv[1] && /audit[\\/]report[\\/]cli\.(ts|js)$/.test(process.argv[1])) {
  try {
    main();
  } catch (err) {
    console.error(`audit:report: ${(err as Error).message}`);
    process.exit(1);
  }
}
