import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { ProviderError } from "../utils/errors.js";

/**
 * SSRF guard for tenant-supplied (custom) provider base URLs (contract C7).
 *
 * The check happens at connect time: a pinned DNS lookup resolves the host, refuses when ANY
 * address it returns is not public unicast, and the socket connects only to an address it
 * checked. Resolving first and then calling fetch with the name would let a second DNS answer
 * (rebinding) point the real connection elsewhere. Redirects are never followed, from any
 * tenant upstream.
 */

// Two lists: a BlockList also checks IPv4 addresses against its IPv6 rules (as IPv4-mapped), so
// the ::ffff:0:0/96 rule below would otherwise block every IPv4 address.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this network", unspecified
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. broadcast
] as const) {
  blockedV4.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 96], // unspecified, loopback ::1, IPv4-compatible
  ["::ffff:0:0", 96], // IPv4-mapped: could reach any IPv4 address
  ["64:ff9b::", 96], // NAT64: embeds an IPv4 address
  ["100::", 64], // discard
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4: embeds an IPv4 address
  ["fc00::", 7], // unique local (ULA)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  blockedV6.addSubnet(net, prefix, "ipv6");
}

/** True when the address is not public unicast (or not an IP address at all). */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return family === 4 ? blockedV4.check(address, "ipv4") : blockedV6.check(address, "ipv6");
}

export class UpstreamAddressBlocked extends Error {
  constructor(readonly hostname: string) {
    super(`upstream host ${hostname} resolves to an address that is not public`);
    this.name = "UpstreamAddressBlocked";
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A `lookup` for http(s) agents: resolves every address, refuses if any is not public, returns only checked ones. */
export function guardedLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) {
      return callback(Object.assign(new UpstreamAddressBlocked(hostname), { code: "ROUTY_UPSTREAM_BLOCKED" }), []);
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

const blockedError = (providerId: string) =>
  new ProviderError({
    kind: "bad_response",
    providerId,
    message: "The provider's base URL points to a private or reserved network address, which Routy doesn't call.",
  });

const redirectError = (providerId: string, status: number) =>
  new ProviderError({
    kind: "bad_response",
    providerId,
    upstreamStatus: status,
    message: "The upstream provider answered with a redirect; Routy doesn't follow redirects from providers.",
  });

const urlOf = (input: string | URL | Request): URL => new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/**
 * A fetch that never follows redirects: a 3xx is a provider_bad_response. Used for every
 * tenant upstream (presets on the global fetch; custom URLs on the guarded fetch below).
 */
export function noRedirectFetch(base: typeof fetch, providerId: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await base(input, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw redirectError(providerId, res.status);
    }
    return res;
  }) as typeof fetch;
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/**
 * fetch for custom base URLs: `https:` only, no userinfo, connects only to public addresses
 * (checked at connect time by guardedLookup; IP-literal hosts, which skip DNS, are checked
 * here). Supports what the adapters send: string bodies, headers, an abort signal; the
 * response body streams. Redirects are returned as is (noRedirectFetch turns them into errors).
 */
export function createGuardedFetch(providerId: string): typeof fetch {
  const agent = new https.Agent({ keepAlive: true, lookup: guardedLookup as unknown as https.AgentOptions["lookup"] });
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = urlOf(input);
    if (url.protocol !== "https:" || url.username || url.password) throw blockedError(providerId);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isBlockedAddress(host)) throw blockedError(providerId);
    const body = init.body ?? null;
    if (body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new TypeError("guarded fetch supports string or bytes bodies only");
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    if (body !== null) headers["content-length"] = String(Buffer.byteLength(body));
    const signal = init.signal ?? null;
    if (signal?.aborted) throw signal.reason;

    return new Promise<Response>((resolve, reject) => {
      const req = https.request(url, { method: init.method ?? "GET", headers, agent }, (res) => {
        const status = res.statusCode ?? 502;
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) for (const item of v) out.append(k, item);
          else if (v !== undefined) out.set(k, v);
        }
        const nullBody = NULL_BODY_STATUS.has(status) || req.method === "HEAD";
        if (nullBody) res.resume();
        resolve(new Response(nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, statusText: res.statusMessage ?? "", headers: out }));
      });
      const onAbort = () => req.destroy(signal!.reason instanceof Error ? signal!.reason : new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal?.removeEventListener("abort", onAbort));
      req.on("error", (err) => reject(err instanceof UpstreamAddressBlocked || (err as NodeJS.ErrnoException).code === "ROUTY_UPSTREAM_BLOCKED" ? blockedError(providerId) : err));
      req.end(body ?? undefined);
    });
  }) as typeof fetch;
}
