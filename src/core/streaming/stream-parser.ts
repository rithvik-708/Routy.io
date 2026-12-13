/**
 * Incremental Server-Sent Events parser for upstream provider streams.
 * Handles events split across network chunks, CRLF line endings, comments and
 * multi-line data fields (joined with "\n" per the SSE specification).
 */

export interface SseEvent {
  event?: string;
  data: string;
}

export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];
  private eventName: string | undefined;

  /** Feed decoded text; returns any events completed by this chunk. */
  push(text: string): SseEvent[] {
    this.buffer += text;
    const events: SseEvent[] = [];
    // Lines are read from a position; the buffer is trimmed once per push, not once per line.
    let pos = 0;
    let newline: number;
    const hasCr = this.buffer.includes("\r");
    while ((newline = this.findLineEnd(pos, hasCr)) !== -1) {
      let line = this.buffer.slice(pos, newline);
      // Consume "\r\n" as a single terminator.
      const skip = this.buffer[newline] === "\r" && this.buffer[newline + 1] === "\n" ? 2 : 1;
      pos = newline + skip;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const ev = this.processLine(line);
      if (ev) events.push(ev);
    }
    if (pos > 0) this.buffer = this.buffer.slice(pos);
    return events;
  }

  /** Flush a trailing event that was not followed by a blank line. */
  end(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      const ev = this.processLine(this.buffer);
      this.buffer = "";
      if (ev) events.push(ev);
    }
    const last = this.dispatch();
    if (last) events.push(last);
    return events;
  }

  private findLineEnd(from: number, hasCr: boolean): number {
    const n = this.buffer.indexOf("\n", from);
    // Upstreams send "\n" line endings: only scan for "\r" when this buffer has one.
    if (!hasCr) return n;
    const r = this.buffer.indexOf("\r", from);
    if (r === -1) return n;
    // A trailing "\r" might be the first half of "\r\n": wait for more input.
    if (r === this.buffer.length - 1) return n === -1 ? -1 : Math.min(n, r);
    if (n === -1) return r;
    return Math.min(n, r);
  }

  private processLine(line: string): SseEvent | null {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return null; // comment / keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
    return null;
  }

  private dispatch(): SseEvent | null {
    if (this.dataLines.length === 0) {
      this.eventName = undefined;
      return null;
    }
    const ev: SseEvent = { data: this.dataLines.join("\n") };
    if (this.eventName !== undefined) ev.event = this.eventName;
    this.dataLines = [];
    this.eventName = undefined;
    return ev;
  }
}
