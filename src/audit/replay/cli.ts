/**
 * pnpm audit:replay: run approved samples on cheaper models with your keys, on this machine,
 * and score them against the answers you ship today.
 *
 *   pnpm audit:replay --samples samples.jsonl --out audit-out/replay \
 *     --candidate deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo --candidate openai:gpt-4.1-mini \
 *     [--judge openai:gpt-4.1] [--fresh]
 *
 * Providers come from the same configuration as the gateway (.env and PROVIDERS_CONFIG_PATH).
 */
import { parseArgs } from "node:util";
import { loadEnv } from "../../config/env.js";
import { loadPriceSheet } from "../../config/price-sheet.js";
import { loadProvidersFile } from "../../config/providers.js";
import { createProviderRegistry } from "../../core/providers/provider-registry.js";
import { parseModelRef, runReplay } from "./replay.js";

async function main() {
  const { values } = parseArgs({
    options: {
      samples: { type: "string" },
      out: { type: "string", default: "audit-out/replay" },
      candidate: { type: "string", multiple: true },
      judge: { type: "string" },
      fresh: { type: "boolean", default: false },
      "price-sheet": { type: "string" },
    },
  });
  if (!values.samples) throw new Error("--samples <file.jsonl> is required");
  if (!values.candidate?.length) throw new Error("give at least one --candidate provider:model");
  // The replay needs provider keys, not the gateway's own settings.
  const env = loadEnv({ ROUTY_API_KEY: "audit-replay-not-a-gateway-key", TELEMETRY_SINK: "log", ...process.env });
  const entries = env.PROVIDERS_CONFIG_PATH ? loadProvidersFile(env.PROVIDERS_CONFIG_PATH) : [];
  const { registry, skipped } = createProviderRegistry(env, entries);
  for (const s of skipped) console.log(`  note: provider '${s.id}' skipped (${s.apiKeyEnv} is not set)`);
  const { rows, outDir } = await runReplay({
    samplesPath: values.samples,
    outDir: values.out!,
    candidates: values.candidate.map(parseModelRef),
    judge: values.judge ? parseModelRef(values.judge) : undefined,
    providers: registry,
    sheet: loadPriceSheet(values["price-sheet"] ?? "config/price-sheet.json"),
    fresh: values.fresh!,
    timeoutMs: env.REQUEST_TIMEOUT_MS,
  });
  const errors = rows.filter((r) => r.error).length;
  console.log(`audit:replay: ${rows.length} results (${errors} with errors) → ${outDir}`);
}

if (process.argv[1] && /audit[\\/]replay[\\/]cli\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(`audit:replay: ${(err as Error).message}`);
    process.exit(1);
  });
}
