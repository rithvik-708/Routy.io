import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../../src/config/env.js";

// GW-8: what scripts/deploy-cloudrun.sh would run, with a stand-in for gcloud that only records it.

describe.skipIf(process.platform === "win32")("scripts/deploy-cloudrun.sh", () => {
  let bin: string;
  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), "routy-deploy-"));
    writeFileSync(join(bin, "gcloud"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${bin}/log"\necho --- >> "${bin}/log"\n`);
    chmodSync(join(bin, "gcloud"), 0o755);
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  const run = (env: Record<string, string>) => {
    writeFileSync(join(bin, "log"), "");
    const r = spawnSync("bash", ["scripts/deploy-cloudrun.sh"], { env: { PATH: `${bin}:${process.env["PATH"]}`, HOME: process.env["HOME"] ?? "", ...env }, encoding: "utf8" });
    const calls = readFileSync(join(bin, "log"), "utf8").split("---\n").filter(Boolean).map((c) => c.trimEnd().split("\n"));
    return { status: r.status, stderr: r.stderr, calls };
  };
  const BASE = { PROJECT_ID: "proj", ROUTY_DASHBOARD_URL: "https://app.example.test", IMAGE: "registry/routy:1" };
  const flag = (call: string[], name: string) => call[call.indexOf(name) + 1];

  it("builds, then deploys with the settings of the contract and the spec", () => {
    const { status, stderr, calls } = run(BASE);
    expect(status, stderr).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.slice(0, 2)).toEqual(["builds", "submit"]);
    const deploy = calls[1]!;
    expect(deploy.slice(0, 3)).toEqual(["run", "deploy", "routy-gateway"]);
    const flags = Object.fromEntries(["--region", "--image", "--min-instances", "--max-instances", "--concurrency", "--cpu", "--memory", "--timeout", "--port"].map((f) => [f, flag(deploy, f)]));
    expect(flags).toEqual({ "--region": "asia-south1", "--image": "registry/routy:1", "--min-instances": "1", "--max-instances": "2", "--concurrency": "250", "--cpu": "1", "--memory": "1Gi", "--timeout": "3600", "--port": "8080" });
    expect(deploy).toContain("--no-cpu-throttling");
    expect(deploy).not.toContain("--no-traffic");
  });

  it("passes every variable cloud mode needs, the secret ones only as Secret Manager references", () => {
    const deploy = run({ ...BASE, CREDENTIAL_KEYS: "1 2", MAX_INSTANCES: "3", SKIP_BUILD: "1", NO_TRAFFIC: "1" }).calls[0]!;
    const secrets = Object.fromEntries(flag(deploy, "--set-secrets")!.split(",").map((s) => s.split("=") as [string, string]));
    expect(Object.keys(secrets).sort()).toEqual(["DATABASE_URL", "ROUTY_CREDENTIALS_KEY_V1", "ROUTY_CREDENTIALS_KEY_V2", "ROUTY_INTERNAL_TOKEN"]);
    for (const ref of Object.values(secrets)) expect(ref).toMatch(/^routy-[a-z0-9-]+:latest$/);
    const vars = Object.fromEntries(flag(deploy, "--set-env-vars")!.split(",").map((s) => s.split("=") as [string, string]));
    // The gateway's own validation accepts exactly this environment (Cloud Run adds PORT).
    const env = loadEnv({ ...vars, PORT: "8080", HOST: "0.0.0.0", DATABASE_URL: "postgresql://x", ROUTY_INTERNAL_TOKEN: "t".repeat(64), ROUTY_CREDENTIALS_KEY_V1: Buffer.alloc(32).toString("base64") });
    expect([env.ROUTY_MODE, env.PORT, env.SHUTDOWN_DRAIN_MS, env.SHUTDOWN_TIMEOUT_MS]).toEqual(["cloud", 8080, 6_000, 9_500]);
    expect(flag(deploy, "--max-instances")).toBe("3");
    expect(deploy).toContain("--no-traffic");
  });

  it("refuses to run without a project or a dashboard URL", () => {
    for (const missing of ["PROJECT_ID", "ROUTY_DASHBOARD_URL"] as const) {
      const env: Record<string, string> = { ...BASE };
      delete env[missing];
      const r = run(env);
      expect([r.status === 0, r.calls.length], missing).toEqual([false, 0]);
      expect(r.stderr).toContain(missing);
    }
    expect(run({ PROJECT_ID: "p", ROUTY_DASHBOARD_URL: "https://x", SKIP_BUILD: "1" }).status).not.toBe(0);
  });
});
