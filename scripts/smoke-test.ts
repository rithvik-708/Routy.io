/**
 * Smoke test against a RUNNING Routy gateway with REAL provider credentials.
 * Not part of the automated suite (it makes real, possibly billed, API calls).
 *
 *   pnpm dev                         # in one terminal
 *   pnpm smoke                       # all servable models
 *   pnpm smoke -- --model nim-laguna-xs
 *   pnpm smoke -- --model auto       # automatic routing (skipped unless named)
 *
 * Env: ROUTY_API_KEY (required), ROUTY_BASE_URL (default http://127.0.0.1:$PORT).
 */
const base = (process.env["ROUTY_BASE_URL"] ?? `http://127.0.0.1:${process.env["PORT"] ?? 4000}`).replace(/\/+$/, "");
const key = process.env["ROUTY_API_KEY"];
if (!key) {
  console.error("ROUTY_API_KEY is not set.");
  process.exit(1);
}
const onlyModel = (() => {
  const i = process.argv.indexOf("--model");
  return i !== -1 ? process.argv[i + 1] : undefined;
})();

const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };

interface Result {
  model: string;
  check: string;
  ok: boolean;
  detail: string;
}
const results: Result[] = [];

async function check(model: string, name: string, fn: () => Promise<string>) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ model, check: name, ok: true, detail: `${detail} (${Date.now() - started} ms)` });
  } catch (err) {
    results.push({ model, check: name, ok: false, detail: (err as Error).message });
  }
}

async function postJson(body: unknown) {
  const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  return { res, json: JSON.parse(text) as any };
}

const weatherTool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
};

async function main() {
  const health = await fetch(`${base}/health`).catch(() => null);
  if (!health?.ok) {
    console.error(`Routy is not reachable at ${base}. Start it with \`pnpm dev\`.`);
    process.exit(1);
  }
  const modelsRes = await fetch(`${base}/v1/models`, { headers });
  if (!modelsRes.ok) throw new Error(`GET /v1/models failed: HTTP ${modelsRes.status}`);
  const models = ((await modelsRes.json()) as any).data as Array<{ id: string; routy: { capabilities: any; routing?: boolean } }>;
  // The routing pseudo-model ("auto") is only smoke-tested when named explicitly.
  const targets = models.filter((m) => (onlyModel ? m.id === onlyModel : !m.routy.routing));
  if (targets.length === 0) {
    console.error(onlyModel ? `Model '${onlyModel}' is not servable.` : "No servable models (check provider credentials).");
    process.exit(1);
  }

  for (const m of targets) {
    await check(m.id, "completion", async () => {
      const { res, json } = await postJson({
        model: m.id,
        messages: [{ role: "user", content: "Reply with exactly the word: pong" }],
        max_tokens: 1024,
        temperature: 0,
      });
      const content = json.choices?.[0]?.message?.content ?? "";
      if (!content) throw new Error("empty content");
      const u = json.usage ? `${json.usage.prompt_tokens}/${json.usage.completion_tokens} tokens` : "usage unavailable";
      const routed = res.headers.get("x-routy-routing-mode") === "intelligent" ? ` -> ${res.headers.get("x-routy-model")}` : "";
      return `"${content.trim().slice(0, 40)}"${routed}, ${u}, request ${res.headers.get("x-request-id")}`;
    });

    if (m.routy.capabilities.streaming) {
      await check(m.id, "stream", async () => {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: m.id,
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: "user", content: "Count from 1 to 5, separated by spaces." }],
            max_tokens: 1024,
            temperature: 0,
          }),
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const decoder = new TextDecoder();
        let buf = "";
        let text = "";
        let chunks = 0;
        let done = false;
        let usage: any = null;
        let firstAt: number | null = null;
        const started = Date.now();
        for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += decoder.decode(part, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 2);
            if (!block.startsWith("data: ")) continue;
            const data = block.slice(6);
            if (data === "[DONE]") {
              done = true;
              continue;
            }
            const json = JSON.parse(data);
            if (json.error) throw new Error(`stream error: ${json.error.code}: ${json.error.message}`);
            chunks++;
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              firstAt ??= Date.now();
              text += delta;
            }
            if (json.usage) usage = json.usage;
          }
        }
        if (!done) throw new Error("stream did not end with [DONE]");
        if (!text) throw new Error("no content deltas received");
        return `${chunks} chunks, ttft ${firstAt ? firstAt - started : "?"} ms, "${text.trim().slice(0, 30)}", usage ${usage ? `${usage.prompt_tokens}/${usage.completion_tokens}` : "not reported"}`;
      });
    }

    if (m.routy.capabilities.toolCalling) {
      await check(m.id, "tool call round trip", async () => {
        const messages: any[] = [{ role: "user", content: "What is the weather in Paris? Use the get_weather tool." }];
        const first = await postJson({ model: m.id, messages, tools: [weatherTool], tool_choice: "auto", temperature: 0, max_tokens: 1024 });
        const msg = first.json.choices?.[0]?.message;
        const call = msg?.tool_calls?.[0];
        if (!call) throw new Error(`model did not call the tool (finish_reason=${first.json.choices?.[0]?.finish_reason})`);
        if (call.function.name !== "get_weather") throw new Error(`unexpected tool ${call.function.name}`);
        JSON.parse(call.function.arguments); // must be valid JSON
        messages.push(msg, { role: "tool", tool_call_id: call.id, content: JSON.stringify({ city: "Paris", tempC: 18, sky: "cloudy" }) });
        const second = await postJson({ model: m.id, messages, tools: [weatherTool], temperature: 0, max_tokens: 1024 });
        const answer = second.json.choices?.[0]?.message?.content ?? "";
        if (!answer) throw new Error("no final answer after tool result");
        return `called ${call.function.name}(${call.function.arguments}) -> "${answer.trim().slice(0, 50)}"`;
      });
    }
  }

  console.log(`\nRouty smoke test against ${base}\n`);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.model.padEnd(28)} ${r.check.padEnd(22)} ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed.`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
