/**
 * A fake OpenAI-compatible provider for local development and the joint acceptance test
 * (contract C16): `pnpm fake-upstream` serves http://127.0.0.1:4010/v1. It costs nothing and
 * answers deterministically.
 *
 *   GET  /v1/models
 *   POST /v1/chat/completions   streaming and not; echoes a tool call when tools are sent;
 *                               `usage` with deterministic token counts
 *
 * Failure injection by model-name suffix: `-fail429` (429, Retry-After: 2), `-fail500`,
 * `-fail401`, `-stall` (accepts the request and never answers). A request without an
 * Authorization header gets 401. Environment: FAKE_UPSTREAM_PORT (4010), FAKE_UPSTREAM_HOST (127.0.0.1).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

const MODELS = ["fake-small", "fake-large", "fake-tools"];

interface ChatBody {
  model?: unknown;
  messages?: { role?: string; content?: unknown }[];
  stream?: unknown;
  stream_options?: { include_usage?: unknown };
  tools?: { function?: { name?: string } }[];
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const error = (res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) =>
  json(res, status, { error: { message, type: "fake_upstream_error", code: status } }, headers);

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "";

/** Deterministic: about one token per 4 characters of input, one per word of output. */
function usageFor(body: ChatBody, output: string) {
  const chars = (body.messages ?? []).reduce((n, m) => n + textOf(m.content).length, 0);
  const prompt_tokens = Math.max(1, Math.ceil(chars / 4));
  const completion_tokens = Math.max(1, output.split(/\s+/).filter(Boolean).length);
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function chat(body: ChatBody, res: ServerResponse): void {
  const model = typeof body.model === "string" ? body.model : "fake-small";
  if (model.endsWith("-fail429")) return error(res, 429, "Rate limit reached (fake).", { "retry-after": "2" });
  if (model.endsWith("-fail500")) return error(res, 500, "Internal error (fake).");
  if (model.endsWith("-fail401")) return error(res, 401, "Invalid API key (fake).");
  if (model.endsWith("-stall")) return; // never answers; the caller's timeout ends it

  const id = "chatcmpl-fake000000000000";
  const created = 1_766_000_000;
  const tool = body.tools?.[0]?.function?.name;
  const content = tool ? null : `Hello from the fake upstream (model ${model}).`;
  const toolCalls = tool ? [{ id: "call_fake_0", type: "function", function: { name: tool, arguments: "{}" } }] : undefined;
  const usage = usageFor(body, content ?? tool ?? "");
  const finish = tool ? "tool_calls" : "stop";

  if (body.stream !== true) {
    return json(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }],
      usage,
    });
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (delta: object, finishReason: string | null = null, extra: object = {}) =>
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })}\n\n`);
  send({ role: "assistant", content: "" });
  if (toolCalls) send({ tool_calls: [{ index: 0, ...toolCalls[0] }] });
  else for (const word of content!.split(/(?<= )/)) send({ content: word });
  send({}, finish);
  if (body.stream_options?.include_usage === true) {
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

export function startFakeUpstream(opts: { port?: number; host?: string } = {}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "/").split("?")[0];
      if (!req.headers.authorization) return error(res, 401, "Missing API key (fake).");
      if (req.method === "GET" && path === "/v1/models") {
        return json(res, 200, { object: "list", data: MODELS.map((id) => ({ id, object: "model", created: 1_766_000_000, owned_by: "fake" })) });
      }
      if (req.method === "POST" && path === "/v1/chat/completions") {
        let body: ChatBody;
        try {
          body = JSON.parse(await readBody(req)) as ChatBody;
        } catch {
          return error(res, 400, "Body is not JSON (fake).");
        }
        return chat(body, res);
      }
      return error(res, 404, `No route ${req.method} ${path} (fake).`);
    })();
  });
  return new Promise((resolve) => {
    server.listen(opts.port ?? 4010, opts.host ?? "127.0.0.1", () => {
      const { address, port } = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://${address}:${port}/v1`,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env["FAKE_UPSTREAM_PORT"] ?? 4010);
  const { url } = await startFakeUpstream({ port, host: process.env["FAKE_UPSTREAM_HOST"] ?? "127.0.0.1" });
  console.log(`Fake upstream listening on ${url}`);
}
