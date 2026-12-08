/**
 * Print a saved benchmark session (#9) as readable text.
 *
 *   pnpm bench:show benchmarks/results/<run>/sessions/<file>.json.gz [--full] [--files]
 *
 *   --full    print reasoning and tool results in full (default: the first 12 lines of each)
 *   --files   print the full content of every added or modified workspace file
 */
import { parseArgs } from "node:util";
import { benchArgv } from "./lib/cli-args.js";
import { readSessionArtifact, type SessionArtifact } from "./lib/session-artifacts.js";

const { values, positionals } = parseArgs({
  args: benchArgv(),
  options: { full: { type: "boolean", default: false }, files: { type: "boolean", default: false } },
  allowPositionals: true,
});
if (positionals.length !== 1) {
  console.error("usage: pnpm bench:show <session file .json.gz> [--full] [--files]");
  process.exit(1);
}

const PREVIEW_LINES = 12;
const PREVIEW_CHARS = 1_500;
const clip = (text: string, full = values.full): string => {
  if (full) return text;
  const lines = text.split("\n");
  const head = lines.length <= PREVIEW_LINES ? text : lines.slice(0, PREVIEW_LINES).join("\n");
  const cut = head.length > PREVIEW_CHARS ? head.slice(0, PREVIEW_CHARS) : head;
  return cut === text ? text : `${cut}\n  … (${text.length - cut.length} more chars; --full)`;
};
const indent = (text: string, pad = "    ") => text.replace(/^/gm, pad);

function renderSession(a: SessionArtifact, opts: { full: boolean; files: boolean }): string {
  const out: string[] = [];
  const rec = (a.record ?? {}) as Record<string, unknown>;
  out.push(`${rec["strategy"]} · ${rec["taskId"]} · run ${rec["run"]} → ${rec["status"]}${rec["failureKind"] ? `/${rec["failureKind"]}` : ""}`);
  if (rec["detail"]) out.push(`  ${rec["detail"]}`);
  out.push(`  request: ${JSON.stringify(a.request.base)} max_tokens=${a.request.maxTokens ?? "–"}${a.request.onTruncation ? ` on-truncation=${a.request.onTruncation}` : ""}`);
  out.push("");
  for (const e of a.transcript) {
    switch (e.role) {
      case "system":
      case "user":
        out.push(`── ${e.role}${e.kind ? ` (${e.kind})` : ""}${e.turn ? ` · turn ${e.turn}` : ""}`, indent(clip(e.content, opts.full)));
        break;
      case "assistant": {
        const u = e.usage;
        out.push(
          `── assistant · turn ${e.turn} · ${e.model ?? "?"} · finish=${e.finishReason ?? "?"} · ${(e.latencyMs / 1000).toFixed(1)} s · tokens in ${u.prompt ?? "?"} out ${u.completion ?? "?"}${u.reasoning !== null ? ` (reasoning ${u.reasoning})` : ""}${e.sessionAction ? ` · ${e.sessionAction}` : ""}${e.retries ? ` · ${e.retries} retries` : ""}`,
        );
        if (e.reasoning) out.push("  [reasoning]", indent(clip(e.reasoning, opts.full)));
        if (e.content) out.push("  [content]", indent(clip(e.content, opts.full)));
        for (const c of e.tool_calls) out.push(`  → ${c.name}(${clip(c.arguments, opts.full)})`);
        break;
      }
      case "tool":
        out.push(`  ← ${e.name} (${Math.round(e.ms)} ms)`, indent(clip(e.content, opts.full), "      "));
        break;
      case "error":
        out.push(`── ERROR · turn ${e.turn} · ${e.model ?? "?"} · HTTP ${e.httpStatus} ${e.code}: ${e.message}`);
        if (e.partialContent) out.push(indent(clip(e.partialContent, opts.full)));
        break;
    }
  }
  out.push("");
  const ws = a.workspace;
  if (ws === null) out.push("workspace: none (chat task)");
  else if ("error" in ws) out.push(`workspace: snapshot failed: ${ws.error}`);
  else {
    out.push(`workspace: ${Object.keys(ws.added).length} added, ${Object.keys(ws.modified).length} modified, ${ws.deleted.length} deleted, ${ws.skipped.length} not stored`);
    for (const [kind, files] of [["added", ws.added], ["modified", ws.modified]] as const)
      for (const [path, content] of Object.entries(files)) {
        out.push(`  ${kind === "added" ? "+" : "~"} ${path} (${content.length} chars)`);
        if (opts.files) out.push(indent(content, "      "));
      }
    for (const p of ws.deleted) out.push(`  - ${p}`);
    for (const s of ws.skipped) out.push(`  ? ${s.path} (${s.reason}, ${s.bytes} bytes)`);
  }
  if (a.evaluation) {
    out.push("", `evaluation: ${a.evaluation.status}: ${a.evaluation.detail}`);
    if (a.evaluation.testOutput) out.push(indent(clip(a.evaluation.testOutput, opts.full)));
  }
  return out.join("\n");
}

console.log(renderSession(readSessionArtifact(positionals[0]!), { full: values.full, files: values.files }));
