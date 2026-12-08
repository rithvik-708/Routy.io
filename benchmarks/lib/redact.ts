import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";

/**
 * Remove local filesystem paths (which carry the OS user name) from text the benchmark stores or
 * publishes: test-output tails and failure details contain stack traces with sandbox paths.
 *
 * Replaced, case-insensitively and in plain, forward-slash, URL-encoded (%20) and JSON-escaped forms:
 *   1. the temp directory (sandbox workspaces live there)  -> <tmp>
 *   2. the home directory                                  -> <home>
 *   3. any other `<drive>:\Users\<name>` / `/Users/<name>` / `/home/<name>` prefix, including a tail
 *      truncated to `:/Users/<name>/...`                    -> <home>
 * Only the path prefix changes; the rest of the text (file names, line numbers) is kept.
 */
export interface RedactOptions {
  /** Prefixes to replace, longest-match first. Defaults to the temp and home directories. */
  prefixes?: { path: string; label: string }[];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

export function defaultPrefixes(): { path: string; label: string }[] {
  const out: { path: string; label: string }[] = [];
  for (const t of new Set([tmpdir(), safeRealpath(tmpdir())])) out.push({ path: t, label: "<tmp>" });
  for (const h of new Set([homedir(), safeRealpath(homedir())])) out.push({ path: h, label: "<home>" });
  return out;
}

/** A regex matching one path prefix in any of its textual forms, followed by a separator or the end. */
function prefixPattern(path: string): RegExp {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const sep = "(?:\\\\{1,2}|/)";
  const seg = (p: string) => `(?:${escapeRe(p)}|${escapeRe(p.replace(/ /g, "%20"))})`;
  // A POSIX absolute path (/tmp): include the root "/" in the match, and only at the start
  // of a path, so "src/tmp/x" is left alone and "/tmp/x" becomes "<tmp>/x".
  const root = /^[\\/]/.test(path) && !/^[\\/]{2}/.test(path) ? `(?<![\\w.%~-])/` : "";
  return new RegExp(root + parts.map(seg).join(sep) + `(?=${sep}|$|[\\s"'])`, "gi");
}

// <drive>:\Users\<name>, C:/Users/<name>, :/Users/<name> (truncated), /Users/<name>, /home/<name>; JSON-escaped too.
const GENERIC_HOME = /(?:[A-Za-z]?:)?(?:\\{1,2}|\/)(?:Users|home)(?:\\{1,2}|\/)[^\\/\r\n"'<>|*?]+?(?=\\|\/)/gi;

export function redactLocalPaths(text: string, opts: RedactOptions = {}): string {
  if (!text) return text;
  let out = text;
  const prefixes = [...(opts.prefixes ?? defaultPrefixes())].sort((a, b) => b.path.length - a.path.length);
  for (const { path, label } of prefixes) if (path && path.length > 3) out = out.replace(prefixPattern(path), label);
  return out.replace(GENERIC_HOME, "<home>");
}
