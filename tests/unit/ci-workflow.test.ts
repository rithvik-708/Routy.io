import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Guards the CI trigger against regressing to two runs per PR push (T-32). Text checks: the
// repo has no YAML parser, and the workflow's shape is simple enough.
describe("CI workflow triggers (T-32)", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const block = (key: string) => ci.match(new RegExp(`^  ${key}:\\n((?:    .*\\n)*)`, "m"))?.[1] ?? "";

  it("runs on push only for dev and main", () => {
    expect(block("push")).toMatch(/branches: \[dev, main\]/);
  });

  it("runs on pull requests to dev and main", () => {
    expect(block("pull_request")).toMatch(/branches: \[dev, main\]/);
  });

  it("groups a PR's runs by head branch, cancelling superseded ones", () => {
    expect(ci).toMatch(/group: ci-\$\{\{ github\.head_ref \|\| github\.ref_name \}\}/);
    expect(ci).toMatch(/cancel-in-progress: true/);
  });
});
