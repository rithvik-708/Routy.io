/**
 * Minimal streaming client for a running Routy gateway. Measures client-side TTFT
 * (first delta of any kind, including reasoning) and total latency, accumulates
 * content / reasoning / tool calls, and retries (counted):
 *  - HTTP 429 and network errors, with backoff, up to maxRetries;
 *  - transient infrastructure failures that arrive before any content (HTTP 503/504, or
 *    an in-band provider_timeout / provider_unavailable error before the first delta),
 *    up to maxInfraRetries. Nothing reached the agent, so the same turn is simply sent
 *    again instead of the session being thrown away and rerun from turn 1.
 * Client timeouts are never retried.
 */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatResult {
  ok: boolean;
  httpStatus: number;
  errorCode?: string;
  errorMessage?: string;
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: { prompt_tokens?: number; completion_tokens?: number; reasoning_tokens?: number } | null;
  ttftMs: number | null;
  latencyMs: number;
  retries: number;
  /** The part of `retries` that retried a pre-content 503/504/provider timeout (H-21). */
  infraRetries?: number;
  /** Time the failed attempts and back-offs of those retries took (included in latencyMs). */
  infraRetryMs?: number;
  requestId: string | null;
  executedModel: string | null;
  provider: string | null;
  routingMode: string | null;
  decisionId: string | null;
  /** x-routy-session-action (initial|retain|switch|forced_switch|no_affinity|no_anchor|unavailable), if a session was used. */
  sessionAction: string | null;
  sessionId: string | null;
}

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  /** Retries of the same turn after a pre-content 503/504/provider timeout (default 2). */
  maxInfraRetries?: number;
  /** First back-off before such a retry; doubles each time (default 10 s). */
  infraRetryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Injectable fetch, for tests. */
  fetchImpl?: typeof fetch;
}

/** Error codes of transient upstream failures that are worth sending the same turn again for. */
export const TRANSIENT_INFRA_CODES: ReadonlySet<string> = new Set(["provider_timeout", "provider_unavailable", "http_503", "http_504"]);

/**
 * A failure that is safe and useful to retry as the same turn: transient, and before any
 * content reached the client. A 503/504 counts only when its error code is a transient one
 * (or the body had none): a 503 that is a routing refusal or a policy rejection
 * (no_eligible_provider, a budget limit) would fail the same way again.
 */
export function isPreContentInfraFailure(r: Pick<ChatResult, "ok" | "httpStatus" | "errorCode" | "ttftMs" | "content" | "reasoning" | "toolCalls">): boolean {
  if (r.ok) return false;
  const produced = r.ttftMs !== null || r.content !== "" || r.reasoning !== "" || r.toolCalls.length > 0;
  if (produced) return false;
  if (r.errorCode !== undefined) return TRANSIENT_INFRA_CODES.has(r.errorCode);
  return r.httpStatus === 503 || r.httpStatus === 504;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class RoutyClient {
  constructor(private readonly opts: ClientOptions) {}

  async get<T>(path: string, admin = false, adminKey?: string): Promise<T> {
    const res = await fetch(`${this.opts.baseUrl}${path}`, { headers: { authorization: `Bearer ${admin && adminKey ? adminKey : this.opts.apiKey}` } });
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async postJson<T>(path: string, body: unknown, key?: string): Promise<{ status: number; json: T }> {
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key ?? this.opts.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as T };
  }

  /**
   * One turn, with retries. `deadline` (a performance.now() time) bounds the same-turn infra
   * retries: one whose back-off would end past it is not made, so a session cannot overrun its
   * task budget by more than the request in flight.
   *
   * Latency: when a turn needed infra retries, `latencyMs` and `ttftMs` are measured from the
   * start of the first infra-failed attempt (the failed attempts and back-offs are part of
   * what the turn cost), and `infraRetryMs` says how much of it that was. Waits for 429s
   * and network errors are per API key, not about the model, and stay out, as before.
   */
  async chat(body: Record<string, unknown>, headers: Record<string, string> = {}, opts: { deadline?: number } = {}): Promise<ChatResult> {
    const sleep = this.opts.sleep ?? defaultSleep;
    const maxInfra = this.opts.maxInfraRetries ?? 2;
    const infraBase = this.opts.infraRetryBaseMs ?? 10_000;
    let retries = 0;
    let rateRetries = 0;
    let infraRetries = 0;
    let infraStartedAt: number | null = null;
    for (;;) {
      const attemptStart = performance.now();
      const r = await this.once(body, headers);
      const finish = (): ChatResult => {
        if (infraStartedAt === null) return { ...r, retries };
        // Rounded once and added as is, so latencyMs (and ttftMs) can never come out below
        // infraRetryMs. Rounding only infraRetryMs made the turn's latency up to 0.5 ms shorter
        // than its own retry time whenever the retry time rounded up.
        const extra = Math.round(attemptStart - infraStartedAt);
        return {
          ...r,
          retries,
          latencyMs: r.latencyMs + extra,
          ttftMs: r.ttftMs !== null ? r.ttftMs + extra : null,
          infraRetries,
          infraRetryMs: extra,
        };
      };
      const rateOrNetwork = r.httpStatus === 429 || (r.httpStatus === 0 && r.errorCode === "network");
      let wait: number;
      if (rateOrNetwork && rateRetries < this.opts.maxRetries) {
        rateRetries++;
        wait = r.retryAfterMs ?? Math.min(60_000, 5_000 * 2 ** (rateRetries - 1));
      } else if (!rateOrNetwork && isPreContentInfraFailure(r) && infraRetries < maxInfra) {
        const backoff = Math.min(120_000, r.retryAfterMs ?? infraBase * 2 ** infraRetries);
        if (opts.deadline !== undefined && performance.now() + backoff >= opts.deadline) return finish();
        infraStartedAt ??= attemptStart;
        infraRetries++;
        wait = backoff;
      } else {
        return finish();
      }
      retries++;
      await sleep(wait);
    }
  }

  private async once(body: Record<string, unknown>, headers: Record<string, string>): Promise<Omit<ChatResult, "retries"> & { retryAfterMs?: number }> {
    const started = performance.now();
    const base: Omit<ChatResult, "retries"> = {
      ok: false,
      httpStatus: 0,
      content: "",
      reasoning: "",
      toolCalls: [],
      finishReason: null,
      usage: null,
      ttftMs: null,
      latencyMs: 0,
      requestId: null,
      executedModel: null,
      provider: null,
      routingMode: null,
      decisionId: null,
      sessionAction: null,
      sessionId: null,
    };
    const signal = AbortSignal.timeout(this.opts.timeoutMs);
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { ...headers, authorization: `Bearer ${this.opts.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
        signal,
      });
    } catch (err) {
      const timeout = (err as Error).name === "TimeoutError";
      return { ...base, errorCode: timeout ? "client_timeout" : "network", errorMessage: (err as Error).message, latencyMs: performance.now() - started };
    }
    const h = res.headers;
    const meta = {
      httpStatus: res.status,
      requestId: h.get("x-request-id"),
      executedModel: h.get("x-routy-model"),
      provider: h.get("x-routy-provider"),
      routingMode: h.get("x-routy-routing-mode"),
      decisionId: h.get("x-routy-decision-id"),
      sessionAction: h.get("x-routy-session-action"),
      sessionId: h.get("x-routy-session-id"),
    };
    if (!res.ok) {
      let code = `http_${res.status}`;
      let message = "";
      try {
        const j = (await res.json()) as { error?: { code?: string; message?: string } };
        code = j.error?.code ?? code;
        message = j.error?.message ?? "";
      } catch {
        /* non-JSON error body */
      }
      const ra = Number(h.get("retry-after"));
      return {
        ...base,
        ...meta,
        errorCode: code,
        errorMessage: message.slice(0, 300),
        latencyMs: performance.now() - started,
        ...(Number.isFinite(ra) && ra > 0 ? { retryAfterMs: Math.min(120_000, ra * 1000) } : {}),
      };
    }

    const out = { ...base, ...meta };
    const calls = new Map<number, ToolCall>();
    const decoder = new TextDecoder();
    let buf = "";
    let streamError: { code: string; message: string } | undefined;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let ev: any;
          try {
            ev = JSON.parse(data);
          } catch {
            continue;
          }
          if (ev.error) {
            streamError = { code: ev.error.code ?? "stream_error", message: String(ev.error.message ?? "") };
            continue;
          }
          if (ev.usage) {
            out.usage = {
              prompt_tokens: ev.usage.prompt_tokens,
              completion_tokens: ev.usage.completion_tokens,
              ...(ev.usage.completion_tokens_details?.reasoning_tokens != null ? { reasoning_tokens: ev.usage.completion_tokens_details.reasoning_tokens } : {}),
            };
          }
          for (const c of ev.choices ?? []) {
            const d = c.delta ?? {};
            const any = (d.content ?? "") !== "" || (d.reasoning_content ?? "") !== "" || (d.tool_calls?.length ?? 0) > 0;
            if (any && out.ttftMs === null) out.ttftMs = performance.now() - started;
            if (d.content) out.content += d.content;
            if (d.reasoning_content) out.reasoning += d.reasoning_content;
            for (const tc of d.tool_calls ?? []) {
              const idx = tc.index ?? 0;
              const cur = calls.get(idx) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.function.name += tc.function.name;
              if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
              calls.set(idx, cur);
            }
            if (c.finish_reason) out.finishReason = c.finish_reason;
          }
        }
      }
    } catch (err) {
      streamError = { code: (err as Error).name === "TimeoutError" ? "client_timeout" : "stream_interrupted", message: (err as Error).message };
    }
    out.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }));
    out.latencyMs = performance.now() - started;
    if (streamError) return { ...out, ok: false, errorCode: streamError.code, errorMessage: streamError.message.slice(0, 300) };
    return { ...out, ok: true };
  }
}
