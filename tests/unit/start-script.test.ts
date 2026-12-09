import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// R-33: the non-Docker start path must run the compiled build, like the Docker image.
describe("pnpm start (R-33)", () => {
  const scripts = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  const docker = readFileSync("Dockerfile", "utf8");

  it("builds, then runs dist/server.js with plain node", () => {
    expect(scripts["start"]).toMatch(/^tsc -p tsconfig\.build\.json && node .*dist\/server\.js$/);
    expect(scripts["start"]).not.toMatch(/\btsx\b/);
  });

  it("runs the same entry point as the Docker image", () => {
    expect(docker).toMatch(/dist\/server\.js|entrypoint/);
    expect(readFileSync("tsconfig.build.json", "utf8")).toMatch(/"outDir": "dist"/);
  });

  it("keeps tsx for development", () => {
    expect(scripts["dev"]).toMatch(/^tsx watch /);
    expect(scripts["start:dev"]).toMatch(/^tsx /);
  });
});
