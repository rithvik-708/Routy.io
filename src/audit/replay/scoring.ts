import type { ChatMessage, MessageContent } from "../../core/inference/inference.types.js";

export const textOf = (c: MessageContent | null | undefined): string =>
  c == null ? "" : typeof c === "string" ? c : c.map((p) => (p.type === "text" ? p.text : "")).join("");

/** The conversation as plain text, given to the judge as the request. */
export function requestTextForJudge(messages: ChatMessage[]): string {
  return messages.map((m) => `${m.role.toUpperCase()}: ${textOf(m.content)}`).join("\n\n");
}

/** Text of a model answer: strips a single surrounding ```json fence. */
export function stripFence(text: string): string {
  const m = /^\s*```(?:json|JSON)?\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return m ? m[1]! : text;
}

export function parseJsonObject(text: string): Record<string, unknown> | unknown[] | null {
  try {
    const v: unknown = JSON.parse(stripFence(text).trim());
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Leaf paths and values of a JSON value: {"a":{"b":1}} → [["a.b", 1]]. */
function leaves(v: unknown, path = "", out: Array<[string, unknown]> = []): Array<[string, unknown]> {
  if (v !== null && typeof v === "object") {
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) out.push([path, Array.isArray(v) ? "[]" : "{}"]);
    for (const [k, x] of entries) leaves(x, path ? `${path}.${k}` : k, out);
  } else out.push([path, v]);
  return out;
}

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : v);

/**
 * Exact field match for extraction tasks: the share of the baseline's leaf fields the candidate
 * reproduces exactly (strings compared trimmed and case-insensitively). Null when the baseline
 * is not JSON; 0 when the candidate is not JSON but the baseline is.
 */
export function fieldMatch(baseline: string, candidate: string): number | null {
  const b = parseJsonObject(baseline);
  if (b === null) return null;
  const c = parseJsonObject(candidate);
  if (c === null) return 0;
  const expected = leaves(b);
  if (expected.length === 0) return 1;
  const got = new Map(leaves(c).map(([k, v]) => [k, norm(v)]));
  const hits = expected.filter(([k, v]) => got.has(k) && got.get(k) === norm(v)).length;
  return Math.round((hits / expected.length) * 10_000) / 10_000;
}

/** The fixed judge rubric. Changing it changes every score: bump JUDGE_RUBRIC_VERSION. */
export const JUDGE_RUBRIC_VERSION = "routy-judge-v1";
export const JUDGE_RUBRIC = `You compare a CANDIDATE answer with a REFERENCE answer to the same request.
The reference is what the application ships today and is assumed acceptable.
Score the candidate from 1 to 5:
5 = as good as the reference for the user: same facts, same required format, nothing important missing.
4 = minor differences a user would not mind (wording, order, small omissions of non-essential detail).
3 = usable but noticeably worse (missing a useful detail, weaker format compliance).
2 = would likely cause a problem (wrong or missing key facts, broken required format).
1 = wrong, refuses, or unrelated.
Judge only usefulness against the request and the reference, not length or style.
Reply with JSON only: {"score": <1-5>, "reason": "<one short sentence>"}`;

/** Parse the judge's reply: {"score": n, "reason": "..."}; null when it did not follow the format. */
export function parseJudgeReply(text: string): { score: number; reason: string } | null {
  const v = parseJsonObject(text);
  if (!v || Array.isArray(v)) return null;
  const score = (v as Record<string, unknown>)["score"];
  if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5) return null;
  const reason = (v as Record<string, unknown>)["reason"];
  return { score, reason: typeof reason === "string" ? reason : "" };
}
