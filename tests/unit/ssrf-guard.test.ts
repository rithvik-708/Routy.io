import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGuardedFetch, guardedLookup, isBlockedAddress, noRedirectFetch, UpstreamAddressBlocked } from "../../src/cloud/ssrf-guard.js";
import { ProviderError } from "../../src/utils/errors.js";

describe("SSRF guard: addresses (contract C7)", () => {
  it.each([
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "169.254.0.1",
    "100.64.0.1", // CGNAT
    "100.127.255.255",
    "0.0.0.0",
    "224.0.0.1", // multicast
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1", // ULA
    "fd12:3456::1",
    "fe80::1", // link-local
    "ff02::1", // multicast
    "::ffff:127.0.0.1", // IPv4-mapped
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe", // mapped 169.254.169.254
    "64:ff9b::a9fe:a9fe", // NAT64
    "2002:a9fe:a9fe::1", // 6to4
    "not-an-ip",
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "104.18.0.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001::64"])("allows public %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe("SSRF guard: pinned lookup", () => {
  const lookup = (host: string, all = false) =>
    new Promise<{ err: Error | null; address: unknown }>((resolve) => guardedLookup(host, { all }, (err, address) => resolve({ err, address })));

  it("refuses a name that resolves to a private address (localhost → 127.0.0.1)", async () => {
    const r = await lookup("localhost");
    expect(r.err).toBeInstanceOf(UpstreamAddressBlocked);
    expect((await lookup("localhost", true)).err).toBeInstanceOf(UpstreamAddressBlocked);
  });
});

describe("SSRF guard: guarded fetch for custom base URLs", () => {
  let server: Server;
  let port: number;
  let hits = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        return res.end();
      }
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const blockedBy = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: "bad_response", status: 502, message: expect.stringContaining("private or reserved network address") });
  };

  it("refuses http:, userinfo and private IP literals before any connection", async () => {
    const f = createGuardedFetch("fake");
    const before = hits;
    await blockedBy(f(`http://127.0.0.1:${port}/v1/models`));
    await blockedBy(f(`https://user:pass@example.com/v1`));
    await blockedBy(f(`https://127.0.0.1:${port}/v1/models`));
    await blockedBy(f(`https://[::1]:${port}/v1/models`));
    await blockedBy(f(`https://169.254.169.254/latest/meta-data/`));
    await blockedBy(f(`https://[::ffff:169.254.169.254]/`));
    expect(hits).toBe(before);
  });

  it("refuses at connect time a name that resolves to a private address", async () => {
    const before = hits;
    await blockedBy(createGuardedFetch("fake")(`https://localhost:${port}/v1/models`));
    expect(hits).toBe(before);
  });

  it("never follows a redirect (here to the metadata address)", async () => {
    const before = hits;
    const err = await noRedirectFetch(fetch, "fake")(`http://127.0.0.1:${port}/redirect`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: "bad_response", code: "provider_bad_response", upstreamStatus: 302 });
    expect(hits).toBe(before + 1);
    const ok = await noRedirectFetch(fetch, "fake")(`http://127.0.0.1:${port}/`);
    expect(await ok.text()).toBe("ok");
  });
});
