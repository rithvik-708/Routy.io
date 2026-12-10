import type { ServerResponse } from "node:http";

/** Buffered output beyond this is written at once instead of at the end of the event-loop turn. */
const FLUSH_BYTES = 64 * 1024;

export interface SseWriterOptions {
  /**
   * Longest time send() waits for a backpressured socket to drain. After it the response is
   * destroyed: a client that stops reading but keeps the connection open must not hold the
   * upstream connection and its provider slot forever. Default 60 s; 0 waits forever.
   */
  stallMs?: number;
  /** When it aborts, a send() waiting for 'drain' destroys the response instead (shutdown). */
  signal?: AbortSignal;
}

const DEFAULT_STALL_MS = 60_000;

/**
 * One SSE event. `event` names it (Anthropic Messages and OpenAI Responses streams name every
 * event; Chat Completions sends unnamed `data:` events only).
 */
export interface SseFrame {
  event?: string;
  data: object | string;
}

/**
 * Minimal SSE writer over a raw Node response. Respects backpressure and never
 * throws after the client has gone away.
 *
 * Events sent in the same event-loop turn (typically every token parsed from one upstream
 * network read) are written to the socket together, at the end of the turn, instead of one
 * write per token. Nothing waits for a timer: the turn ends as soon as Routy waits for the
 * upstream again. send() resolves at once unless the socket is backpressured, in which case
 * it waits for 'drain' (or 'close').
 */
export class SseWriter {
  private closed = false;
  private buffer = "";
  private scheduled = false;
  private drainWait: Promise<void> | null = null;

  private readonly stallMs: number;
  private readonly signal: AbortSignal | undefined;

  constructor(private readonly res: ServerResponse, opts: SseWriterOptions = {}) {
    this.stallMs = opts.stallMs ?? DEFAULT_STALL_MS;
    this.signal = opts.signal;
    res.on("close", () => {
      this.closed = true;
    });
  }

  get isClosed(): boolean {
    return this.closed || this.res.destroyed || this.res.writableEnded;
  }

  open(headers: Record<string, string>): void {
    this.res.writeHead(200, {
      ...headers,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Disable proxy buffering (nginx) so tokens reach the client immediately.
      "x-accel-buffering": "no",
    });
    this.res.flushHeaders();
  }

  /** Queue one `data:` event. Resolves when the socket can take more data. */
  send(payload: object | string): Promise<void> {
    return this.sendFrame({ data: payload });
  }

  /** Queue one event, named when `frame.event` is set. Resolves when the socket can take more data. */
  async sendFrame(frame: SseFrame): Promise<void> {
    if (this.isClosed) return;
    const data = typeof frame.data === "string" ? frame.data : JSON.stringify(frame.data);
    this.buffer += frame.event === undefined ? `data: ${data}\n\n` : `event: ${frame.event}\ndata: ${data}\n\n`;
    if (this.buffer.length >= FLUSH_BYTES) this.flush();
    else if (!this.scheduled) {
      this.scheduled = true;
      setImmediate(() => {
        this.scheduled = false;
        this.flush();
      });
    }
    if (this.drainWait) await this.drainWait;
  }

  private flush(): void {
    if (this.buffer === "") return;
    if (this.isClosed) {
      this.buffer = "";
      return;
    }
    const ok = this.res.write(this.buffer);
    this.buffer = "";
    if (!ok && !this.isClosed && !this.drainWait) {
      this.drainWait = new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const giveUp = () => {
          // The client is not reading: drop the connection. 'close' then ends this wait,
          // and the route's disconnect signal releases the upstream.
          if (!this.res.destroyed) this.res.destroy();
        };
        const done = () => {
          this.res.off("drain", done);
          this.res.off("close", done);
          this.signal?.removeEventListener("abort", giveUp);
          clearTimeout(timer);
          this.drainWait = null;
          resolve();
        };
        this.res.once("drain", done);
        this.res.once("close", done);
        if (this.signal?.aborted) giveUp();
        else this.signal?.addEventListener("abort", giveUp, { once: true });
        if (this.stallMs > 0) {
          timer = setTimeout(giveUp, this.stallMs);
          timer.unref();
        }
      });
    }
  }

  end(): void {
    if (this.isClosed) return;
    this.flush();
    this.closed = true;
    this.res.end();
  }
}
