import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guards the CI trigger against regressing to two runs per PR push (T-32). Text checks: the
// repo has no YAML parser, and the workflow's shape is simple enough.
describe("CI workflow triggers (T-32)", () => {
  // From the repo root whatever the working directory, with CRLF checkouts normalised.
  const ci = readFileSync(fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
  const block = (key: string) => {
    const b = ci.match(new RegExp(`^  ${key}:\\n((?:    .*\\n)*)`, "m"))?.[1];
    expect(b, `the workflow's \`${key}:\` trigger block`).toBeDefined();
    return b!;
  };

  it("runs on push only for dev and main", () => {
    expect(block("push")).toMatch(/branches: \[dev, main\]/);
  });

  it("runs on pull requests to dev and main", () => {
    expect(block("pull_request")).toMatch(/branches: \[dev, main\]/);
  });

  it("groups a PR's runs by PR number and a push's by ref (a dev push never cancels the dev -> main PR), cancelling superseded ones", () => {
    expect(ci).toContain("group: ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}");
    expect(ci).toMatch(/cancel-in-progress: true/);
  });
});
