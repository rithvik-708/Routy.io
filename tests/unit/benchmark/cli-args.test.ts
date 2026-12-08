import { parseArgs } from "node:util";
import { describe, expect, it } from "vitest";
import { benchArgv } from "../../../benchmarks/lib/cli-args.js";

const parse = (argv: string[]) =>
  parseArgs({ args: benchArgv(argv), options: { dataset: { type: "string", default: "v1" }, split: { type: "string", default: "dev" } }, allowPositionals: false }).values;

describe("benchArgv", () => {
  it("drops the leading -- that `pnpm bench -- <flags>` can pass through (GitHub runner)", () => {
    expect(benchArgv(["--", "--dataset", "v2"])).toEqual(["--dataset", "v2"]);
    expect(parse(["--", "--dataset", "v2", "--split", "holdout"])).toEqual({ dataset: "v2", split: "holdout" });
  });

  it("leaves arguments without a separator unchanged", () => {
    expect(benchArgv(["--dataset", "v2"])).toEqual(["--dataset", "v2"]);
    expect(benchArgv([])).toEqual([]);
    expect(parse(["--dataset", "v2"])).toEqual({ dataset: "v2", split: "dev" });
  });

  it("makes unread arguments an error instead of silently using defaults", () => {
    expect(() => parse(["--", "--", "--dataset", "v2"])).toThrow();
    expect(() => parse(["--dataset", "v2", "stray"])).toThrow();
    expect(() => parse(["--datset", "v2"])).toThrow();
  });
});
