import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: any;
}

export type UpstreamHandler = (req: RecordedRequest, res: ServerResponse, raw: IncomingMessage) => void | Promise<void>;

export interface MockUpstream {
  /** Base URL including /v1. */
  url: string;
  requests: RecordedRequest[];
  /** Handlers are consumed in order; the last one repeats. */
  setHandlers(...handlers: UpstreamHandler[]): void;
  close(): Promise<void>;
}

/** A real HTTP server that impersonates an OpenAI-compatible provider. */
export async function startMockUpstream(): Promise<MockUpstream> {
  let handlers: UpstreamHandler[] = [(_r, res) => sendJson(res, 500, { error: { message: "no handler" } })];
  let calls = 0;
  const requests: RecordedRequest[] = [];
  const server: Server = createServer(async (raw, res) => {
    const chunks: Buffer[] = [];
    for await (const c of raw) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // keep raw text
    }
    const rec: RecordedRequest = { method: raw.method ?? "", url: raw.url ?? "", headers: raw.headers, body };
    requests.push(rec);
    const handler = handlers[Math.min(calls, handlers.length - 1)]!;
    calls++;
    try {
      await handler(rec, res, raw);
    } catch {
      res.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    setHandlers(...h) {
      handlers = h;
      calls = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hold a response open until the client (the gateway) closes the connection: a stalled
 * upstream, without a real-time sleep that outlives the test. Resolves at once if it is
 * already closed.
 */
export function holdUntilClosed(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) return resolve();
    res.once("close", () => resolve());
  });
}

/**
 * Stream SSE events. Each item is a JSON payload or a raw string payload (e.g. "[DONE]").
 * With `fragment`, the bytes are written in tiny pieces to exercise reassembly.
 */
export async function sendSse(
  res: ServerResponse,
  events: Array<object | string>,
  opts: { delayMs?: number; fragment?: number; end?: boolean; crlf?: boolean } = {},
) {
  if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const nl = opts.crlf ? "\r\n" : "\n";
  for (const ev of events) {
    const data = typeof ev === "string" ? ev : JSON.stringify(ev);
    const frame = `data: ${data}${nl}${nl}`;
    if (opts.fragment) {
      for (let i = 0; i < frame.length; i += opts.fragment) res.write(frame.slice(i, i + opts.fragment));
    } else {
      res.write(frame);
    }
    if (opts.delayMs) await sleep(opts.delayMs);
  }
  if (opts.end !== false) res.end();
}

// ---- Upstream payload fixtures ------------------------------------------------------

export function completion(opts: {
  content?: string | null;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  finish?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens?: number } | null;
  model?: string;
}) {
  return {
    id: "upstream-cmpl-1",
    object: "chat.completion",
    created: 1,
    model: opts.model ?? "upstream/model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: opts.content === undefined ? "Hello!" : opts.content,
          ...(opts.toolCalls
            ? {
                tool_calls: opts.toolCalls.map((t) => ({
                  id: t.id,
                  type: "function",
                  function: { name: t.name, arguments: t.arguments },
                })),
              }
            : {}),
        },
        finish_reason: opts.finish ?? (opts.toolCalls ? "tool_calls" : "stop"),
      },
    ],
    ...(opts.usage === null
      ? {}
      : {
          usage: opts.usage
            ? { total_tokens: opts.usage.prompt_tokens + opts.usage.completion_tokens, ...opts.usage }
            : { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
        }),
  };
}

export function chunk(delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) {
  return {
    id: "upstream-chunk",
    object: "chat.completion.chunk",
    created: 1,
    model: "upstream/model",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  };
}

export function usageChunk(prompt: number, completionTokens: number) {
  return {
    id: "upstream-chunk",
    object: "chat.completion.chunk",
    created: 1,
    model: "upstream/model",
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completionTokens, total_tokens: prompt + completionTokens },
  };
}

/** A standard text stream: role, "Hel", "lo", finish, usage, [DONE]. */
export function textStream(withUsage = true): Array<object | string> {
  return [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "Hel" }),
    chunk({ content: "lo" }),
    chunk({}, "stop"),
    ...(withUsage ? [usageChunk(10, 2)] : []),
    "[DONE]",
  ];
}

/** Two tool calls streamed as deltas (ids/names first, arguments in fragments). */
export function toolCallStream(): Array<object | string> {
  return [
    chunk({ role: "assistant", content: null }),
    chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }),
    chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "list_dir", arguments: '{"dir":"."}' } }] }),
    chunk({}, "tool_calls"),
    usageChunk(30, 20),
    "[DONE]",
  ];
}

/** Read an SSE response body into parsed `data:` payloads. */
export async function readSse(res: Response): Promise<Array<any>> {
  const text = await res.text();
  return text
    .split(/\n\n/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map((block) => {
      const data = block.slice("data: ".length);
      return data === "[DONE]" ? "[DONE]" : JSON.parse(data);
    });
}
