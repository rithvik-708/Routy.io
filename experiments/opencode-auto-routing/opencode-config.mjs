#!/usr/bin/env node
// Prints the opencode.json for the field test: routy/auto as the only model, in the config shape
// of the installed OpenCode major version. No session header is added on purpose: pass criterion 1
// checks that OpenCode's own session headers reach Routy.
//   node opencode-config.mjs <opencode-major> <routy-base-url> <output-limit>
const [major, baseURL, outputLimit] = process.argv.slice(2);
if (!major || !baseURL) {
  console.error("usage: opencode-config.mjs <opencode-major> <routy-base-url> [output-limit]");
  process.exit(2);
}
const limit = { context: 128000, output: Number(outputLimit ?? 16384) };
const config =
  Number(major) >= 2
    ? {
        $schema: "https://opencode.ai/config.json",
        providers: {
          routy: {
            name: "Routy",
            package: "@ai-sdk/openai-compatible",
            env: ["ROUTY_API_KEY"],
            settings: { baseURL, apiKey: "{env:ROUTY_API_KEY}" },
            compatibility: { reasoningField: "reasoning_content", maxTokensField: "max_tokens", streamUsage: true },
            models: { auto: { name: "Routy automatic routing", capabilities: { tools: true, temperature: true }, limit } },
          },
        },
        model: "routy/auto",
      }
    : {
        $schema: "https://opencode.ai/config.json",
        provider: {
          routy: {
            name: "Routy",
            npm: "@ai-sdk/openai-compatible",
            env: ["ROUTY_API_KEY"],
            options: { baseURL, apiKey: "{env:ROUTY_API_KEY}" },
            models: { auto: { name: "Routy automatic routing", tool_call: true, reasoning: true, limit } },
          },
        },
        model: "routy/auto",
      };
process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
