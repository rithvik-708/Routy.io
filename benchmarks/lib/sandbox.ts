import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Isolation for model-written code. Each evaluation gets a fresh directory under the
 * OS temp dir (never inside the repo). Tests run in a child `node` process with:
 *   - Node's permission model: file reads/writes allowed ONLY inside the workspace,
 *     no child processes, no workers, no native addons (so the repo's .env and the
 *     user's files are unreadable);
 *   - a scrubbed environment (PATH, SYSTEMROOT, TEMP/TMP only): no API keys;
 *   - a hard timeout that kills the whole process tree.
 * Network access is NOT blocked by Node's permission model; tests here need none.
 */
export interface Workspace {
  dir: string;
  dispose(): void;
}

export function createWorkspace(seedDir?: string): Workspace {
  // realpath: the permission model compares long paths, and Windows temp dirs may be 8.3 short names.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "routy-bench-")));
  if (seedDir) cpSync(seedDir, dir, { recursive: true });
  return {
    dir,
    dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
  };
}

/** Resolve a model-supplied relative path, refusing anything that escapes the workspace. */
export function resolveInside(root: string, rel: string): string {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 300) throw new Error("invalid path");
  if (rel.includes("\0")) throw new Error("invalid path");
  if (isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith("\\\\")) throw new Error("absolute paths are not allowed");
  const abs = resolve(root, rel);
  const r = relative(root, abs);
  if (r === "" ) return abs;
  if (r.startsWith("..") || isAbsolute(r) || r.split(sep).includes("..")) throw new Error("path escapes the workspace");
  return abs;
}

export function scrubbedEnv(workspace: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TEMP: workspace, TMP: workspace, NODE_OPTIONS: "", NO_COLOR: "1" };
  if (process.env["PATH"]) env["PATH"] = process.env["PATH"];
  if (process.env["SYSTEMROOT"]) env["SYSTEMROOT"] = process.env["SYSTEMROOT"];
  return env;
}

export interface TestRunResult {
  passed: boolean;
  timedOut: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
}

const MAX_OUTPUT = 64_000;

function killTree(pid: number | undefined) {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Run `node --test` on the given workspace-relative test files inside the sandbox. */
export function runNodeTests(workspace: string, testFiles: string[], timeoutMs = 20_000): Promise<TestRunResult> {
  const files = testFiles.map((f) => relative(workspace, resolveInside(workspace, f)));
  const args = [
    "--permission",
    `--allow-fs-read=${workspace}`,
    `--allow-fs-write=${workspace}`,
    "--test",
    // Default isolation spawns a child per file, which the permission model forbids.
    "--test-isolation=none",
    "--test-reporter=spec",
    ...files,
  ];
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, {
      cwd: workspace,
      env: scrubbedEnv(workspace),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let output = "";
    const append = (b: Buffer) => {
      if (output.length < MAX_OUTPUT) output += b.toString("utf8").slice(0, MAX_OUTPUT - output.length);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ passed: false, timedOut, exitCode: null, output: `spawn error: ${err.message}`, durationMs: Date.now() - started });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ passed: !timedOut && code === 0, timedOut, exitCode: code, output: output.replace(/\r\n/g, "\n"), durationMs: Date.now() - started });
    });
  });
}
