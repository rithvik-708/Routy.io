import type { ServerResponse } from "node:http";

/**
 * Minimal SSE writer over a raw Node response. Respects backpressure and never
 * throws after the client has gone away.
 */
export class SseWriter {
  private closed = false;

  constructor(private readonly res: ServerResponse) {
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

  /** Write one `data:` event. Resolves when the socket can take more data. */
  async send(payload: object | string): Promise<void> {
    if (this.isClosed) return;
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    const ok = this.res.write(`data: ${data}\n\n`);
    if (!ok && !this.isClosed) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.res.off("drain", done);
          this.res.off("close", done);
          resolve();
        };
        this.res.once("drain", done);
        this.res.once("close", done);
      });
    }
  }

  end(): void {
    if (this.isClosed) return;
    this.closed = true;
    this.res.end();
  }
}
