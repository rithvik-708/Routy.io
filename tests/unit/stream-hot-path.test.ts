import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { parseWireChunk } from "../../src/core/providers/openai-compatible.provider.js";
import { SseWriter } from "../../src/core/streaming/sse.js";
import { SseParser } from "../../src/core/streaming/stream-parser.js";

// R-34: the per-token streaming path.

describe("parseWireChunk accepts and rejects what the zod schema did", () => {
  const ok = [
    { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
    { id: "x", object: "chat.completion.chunk", extra: { anything: [1] }, choices: [{ delta: { role: "assistant", content: null, reasoning_content: "r" } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "f", arguments: "{" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ function: null }] } }] },
    { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
    { choices: null, usage: null },
    { error: { message: "boom" } },
    {},
  ];
  const bad = [
    null,
    [],
    "x",
    { id: 5 },
    { choices: {} },
    { choices: [null] },
    { choices: [{ index: 1.5 }] },
    { choices: [{ finish_reason: 3 }] },
    { choices: [{ delta: "x" }] },
    { choices: [{ delta: { content: 1 } }] },
    { choices: [{ delta: { tool_calls: {} } }] },
    { choices: [{ delta: { tool_calls: [{ index: "0" }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { name: 1 } }] } }] },
    { choices: [], usage: { prompt_tokens: -1 } },
  ];
  it.each(ok.map((c) => [JSON.stringify(c), c]))("accepts %s", (_s, c) => expect(parseWireChunk(c)).not.toBeNull());
  it.each(bad.map((c) => [JSON.stringify(c), c]))("rejects %s", (_s, c) => expect(parseWireChunk(c)).toBeNull());
});

/** The parts of a ServerResponse that SseWriter uses. */
class FakeResponse extends EventEmitter {
  writes: string[] = [];
  destroyed = false;
  writableEnded = false;
  full = false;
  writeHead() {}
  flushHeaders() {}
  write(s: string) {
    this.writes.push(s);
    return !this.full;
  }
  end() {
    this.writableEnded = true;
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}
const turn = () => new Promise((r) => setImmediate(r));

describe("SseWriter coalesces the events of one event-loop turn", () => {
  it("writes the events sent in one turn as one socket write, in order, and flushes before end", async () => {
    const res = new FakeResponse();
    const sse = new SseWriter(res as never);
    for (const t of ["a", "b", "c"]) await sse.send({ t });
    expect(res.writes).toEqual([]);
    await turn();
    expect(res.writes).toEqual(['data: {"t":"a"}\n\ndata: {"t":"b"}\n\ndata: {"t":"c"}\n\n']);
    await sse.send("[DONE]");
    sse.end();
    expect(res.writes.at(-1)).toBe("data: [DONE]\n\n");
    expect(res.writableEnded).toBe(true);
  });

  it("waits for drain when the socket is backpressured, and stops writing once closed", async () => {
    const res = new FakeResponse();
    const sse = new SseWriter(res as never);
    res.full = true;
    await sse.send("one");
    await turn(); // flushed into a full socket
    let resolved = false;
    const p = sse.send("two").then(() => (resolved = true));
    await turn();
    expect(resolved).toBe(false);
    res.full = false;
    res.emit("drain");
    await p;
    expect(resolved).toBe(true);
    res.emit("close");
    await sse.send("three");
    await turn();
    expect(res.writes.join("")).not.toContain("three");
  });
});

describe("SseWriter drops a client that stops reading", () => {
  /** Leaves the writer waiting on a backpressured socket; resolves when that send returns. */
  async function stall(sse: SseWriter, res: FakeResponse) {
    res.full = true;
    await sse.send({ t: "a" });
    await turn(); // the flush finds the socket full
    let returned = false;
    const waiting = sse.send({ t: "b" }).then(() => (returned = true));
    return { waiting, returned: () => returned };
  }

  it("destroys the response after the stall limit, ending the wait", async () => {
    const res = new FakeResponse();
    const sse = new SseWriter(res as never, { stallMs: 20 });
    const s = await stall(sse, res);
    await new Promise((r) => setTimeout(r, 5));
    expect(s.returned()).toBe(false);
    await s.waiting;
    expect(res.destroyed).toBe(true);
    expect(sse.isClosed).toBe(true);
  });

  it("destroys the response at once when the shutdown signal aborts", async () => {
    const res = new FakeResponse();
    const ac = new AbortController();
    const sse = new SseWriter(res as never, { stallMs: 0, signal: ac.signal });
    const s = await stall(sse, res);
    await turn();
    expect(s.returned()).toBe(false);
    ac.abort();
    await s.waiting;
    expect(res.destroyed).toBe(true);
  });

  it("keeps waiting for 'drain' while the client is only slow", async () => {
    const res = new FakeResponse();
    const sse = new SseWriter(res as never, { stallMs: 1_000 });
    const s = await stall(sse, res);
    res.full = false;
    res.emit("drain");
    await s.waiting;
    expect(res.destroyed).toBe(false);
  });
});

describe("SseParser stays linear on large reads", () => {
  it("parses a read of many events, and events split across reads, with CRLF too", () => {
    const p = new SseParser();
    const many = Array.from({ length: 5_000 }, (_, i) => `data: ${i}\n\n`).join("");
    const events = p.push(many);
    expect(events).toHaveLength(5_000);
    expect(events.at(-1)!.data).toBe("4999");

    const q = new SseParser();
    expect(q.push("data: a\r")).toEqual([]);
    expect(q.push("\n\r\ndata: b\n")).toEqual([{ data: "a" }]);
    expect(q.push("\n")).toEqual([{ data: "b" }]);
  });
});
