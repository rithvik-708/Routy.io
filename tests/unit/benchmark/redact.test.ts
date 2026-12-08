import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { defaultPrefixes, redactLocalPaths } from "../../../benchmarks/lib/redact.js";

// A synthetic user and layout; no real machine paths in the test.
const P = [
  { path: "C:\\Users\\Jane Q Doe\\AppData\\Local\\Temp", label: "<tmp>" },
  { path: "C:\\Users\\Jane Q Doe", label: "<home>" },
];
const r = (s: string) => redactLocalPaths(s, { prefixes: P });

describe("redactLocalPaths", () => {
  it("replaces a sandbox path in plain, forward-slash, file URL and URL-encoded forms", () => {
    expect(r("at C:\\Users\\Jane Q Doe\\AppData\\Local\\Temp\\routy-bench-ab12\\src\\a.mjs:3:7")).toBe("at <tmp>\\routy-bench-ab12\\src\\a.mjs:3:7");
    expect(r("C:/Users/Jane Q Doe/AppData/Local/Temp/routy-bench-ab12/x.mjs")).toBe("<tmp>/routy-bench-ab12/x.mjs");
    expect(r("at fn (file:///C:/Users/Jane%20Q%20Doe/AppData/Local/Temp/routy-bench-ab12/x.mjs:1:1)")).toBe("at fn (file:///<tmp>/routy-bench-ab12/x.mjs:1:1)");
    expect(r("c:\\users\\jane q doe\\appdata\\local\\temp\\w")).toBe("<tmp>\\w");
  });

  it("handles JSON-escaped backslashes (raw results.json text)", () => {
    expect(r('"C:\\\\Users\\\\Jane Q Doe\\\\AppData\\\\Local\\\\Temp\\\\routy-bench-x\\\\t.mjs"')).toBe('"<tmp>\\\\routy-bench-x\\\\t.mjs"');
  });

  it("replaces other users' home prefixes and tails truncated mid-path", () => {
    expect(r(":/Users/Someone Else/AppData/Local/Temp/routy-bench-q/solution.mjs:4")).toBe("<home>/AppData/Local/Temp/routy-bench-q/solution.mjs:4");
    expect(r("D:\\Users\\bob\\proj\\a.js")).toBe("<home>\\proj\\a.js");
    expect(r("/Users/alice/dev/x.ts and /home/carol/y.ts")).toBe("<home>/dev/x.ts and <home>/y.ts");
    expect(r("C:\\Users\\JANEDO~9\\AppData\\x")).toBe("<home>\\AppData\\x");
    expect(r("C:\\Users\\Jane Q Doe\\Documents\\notes.txt")).toBe("<home>\\Documents\\notes.txt");
  });

  it("leaves text without local paths unchanged", () => {
    const plain = "AssertionError [ERR_ASSERTION]: 1 !== 2\n    at TestContext.<anonymous> (test/a.test.mjs:5:10)\n  users/home/list.mjs";
    expect(r(plain)).toBe(plain);
    expect(r("")).toBe("");
  });

  it("redacts POSIX prefixes including the root slash, only at the start of a path (Linux CI)", () => {
    const posix = (s: string) => redactLocalPaths(s, { prefixes: [{ path: "/tmp", label: "<tmp>" }, { path: "/home/runner", label: "<home>" }] });
    expect(posix("/tmp/routy-bench-z/t.mjs")).toBe("<tmp>/routy-bench-z/t.mjs");
    expect(posix("at fn (file:///tmp/routy-bench-z/t.mjs:1:1)")).toBe("at fn (file://<tmp>/routy-bench-z/t.mjs:1:1)");
    expect(posix('"/tmp/x" and /home/runner/work/a.ts')).toBe('"<tmp>/x" and <home>/work/a.ts');
    expect(posix("src/tmp/x.mjs and ./tmp/y")).toBe("src/tmp/x.mjs and ./tmp/y");
    expect(posix("/tmpfile")).toBe("/tmpfile");
  });

  it("defaults to this machine's temp and home directories", () => {
    const prefixes = defaultPrefixes();
    expect(prefixes.some((p) => p.label === "<tmp>")).toBe(true);
    expect(prefixes.some((p) => p.label === "<home>")).toBe(true);
    const out = redactLocalPaths(`${tmpdir()}${tmpdir().includes("\\") ? "\\" : "/"}routy-bench-z${tmpdir().includes("\\") ? "\\" : "/"}t.mjs`);
    expect(out).toMatch(/^<tmp>[\\/]routy-bench-z[\\/]t\.mjs$/);
  });
});
