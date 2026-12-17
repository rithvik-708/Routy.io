import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { CloudPrincipal } from "../../src/api/middleware/authentication.js";
import { ControlCaches, controlNotificationSchema } from "../../src/cloud/control-notifications.js";
import { CloudKeyAuthenticator, type KeyRow } from "../../src/cloud/key-authenticator.js";
import { sha256Hex } from "../../src/cloud/keys.js";
import { TenantRuntime } from "../../src/cloud/tenant-runtime.js";
import { makeTenant, MASTER_KEY, testCatalogue, type TestTenant } from "../helpers/cloud-app.js";

// GW-7: what each notification drops, and the race between a lookup and a revocation.

const silent = pino({ level: "silent" });

function setup(tenants: TestTenant[]) {
  const lookups: string[] = [];
  const reads: string[] = [];
  let gate: Promise<void> | null = null;
  const authenticator = new CloudKeyAuthenticator({
    lookup: {
      findByHash: async (h): Promise<KeyRow | null> => {
        const t = tenants.find((x) => sha256Hex(x.key) === h);
        lookups.push(t?.row.project_slug ?? "unknown");
        const row = t ? { ...t.row } : null; // read now, returned when the gate opens
        await gate;
        return row;
      },
    },
    logger: silent,
    appUrl: "https://app",
    cacheMax: 100,
    positiveTtlMs: 60_000,
    negativeTtlMs: 60_000,
  });
  const runtime = new TenantRuntime({
    source: {
      activeCredentials: async (p) => {
        reads.push(tenants.find((t) => t.row.project_id === p)!.row.project_slug);
        await gate;
        return tenants.find((t) => t.row.project_id === p)!.credentials;
      },
    },
    catalogue: testCatalogue(),
    keys: { get: () => MASTER_KEY },
    logger: silent,
    appUrl: "https://app",
    timeoutMs: 1_000,
    queueTimeoutMs: 50,
    allowPrivateUpstreams: true,
    credentialsTtlMs: 60_000,
    providerCacheMax: 100,
  });
  const lines: string[] = [];
  const caches = new ControlCaches(authenticator, runtime, pino({ level: "warn" }, { write: (s: string) => void lines.push(s) }));
  /** Authenticate and read credentials for every tenant; returns who had to be looked up. */
  const warm = async () => {
    lookups.length = reads.length = 0;
    for (const t of tenants) {
      const p = await authenticator.authenticate(t.key);
      if (p) await runtime.contextFor(p as CloudPrincipal);
    }
    return { lookups: [...lookups], reads: [...reads] };
  };
  return { authenticator, runtime, caches, lines, lookups, warm, setGate: (p: Promise<void> | null) => void (gate = p) };
}

const message = (t: TestTenant, type: string, extra: object = {}) => JSON.stringify({ v: 1, type, org_id: t.row.org_id, project_id: t.row.project_id, ...extra });

describe("control notifications (contract C13)", () => {
  const [a, b] = [makeTenant("a", ["openai"]), makeTenant("b", ["openai"])];
  const sibling = makeTenant("a2", ["openai"], { org_id: a.row.org_id });

  it.each(["api_key_created", "api_key_revoked", "environment_updated", "credential_changed", "project_updated", "project_deleted"])("%s drops that project's entries only", async (type) => {
    const s = setup([a, b, sibling]);
    await s.warm();
    expect(await s.warm()).toEqual({ lookups: [], reads: [] });
    s.caches.apply(message(a, type));
    expect(await s.warm()).toEqual({ lookups: ["a"], reads: ["a"] });
    expect(s.lines).toEqual([]);
  });

  it("plan_changed drops every project of the organisation", async () => {
    const s = setup([a, b, sibling]);
    await s.warm();
    s.caches.apply(JSON.stringify({ v: 1, type: "plan_changed", org_id: a.row.org_id }));
    expect(await s.warm()).toEqual({ lookups: ["a", "a2"], reads: ["a", "a2"] });
  });

  it("drops the key_hash entry even when the cached entry names no project", async () => {
    const unknown = makeTenant("ghost", []);
    const s = setup([a]);
    expect(await s.authenticator.authenticate(unknown.key)).toBeNull();
    s.caches.apply(message(a, "api_key_revoked", { key_hash: sha256Hex(unknown.key) }));
    expect(s.lookups).toHaveLength(1);
    await s.authenticator.authenticate(unknown.key);
    expect(s.lookups).toHaveLength(2); // asked again, not answered from the cache
  });

  it("a key tried before it was created works as soon as it is", async () => {
    const tenants = [a];
    const s = setup(tenants);
    const fresh = makeTenant("a", [], { project_id: a.row.project_id, org_id: a.row.org_id });
    expect(await s.authenticator.authenticate(fresh.key)).toBeNull();
    tenants.push(fresh);
    expect(await s.authenticator.authenticate(fresh.key)).toBeNull(); // remembered as unknown
    s.caches.apply(message(a, "api_key_created"));
    expect(await s.authenticator.authenticate(fresh.key)).not.toBeNull();
  });

  it.each([
    ["bad JSON", "{nope"],
    ["an unknown type", JSON.stringify({ v: 1, type: "something_new", org_id: a.row.org_id })],
    ["another version", JSON.stringify({ v: 2, type: "plan_changed", org_id: a.row.org_id })],
    ["no project id", JSON.stringify({ v: 1, type: "api_key_revoked", org_id: a.row.org_id, key_hash: "f".repeat(64) })],
    ["an empty payload", ""],
  ])("%s drops everything and warns without the payload", async (_name, payload) => {
    const s = setup([a, b]);
    await s.warm();
    s.caches.apply(payload);
    expect(await s.warm()).toEqual({ lookups: ["a", "b"], reads: ["a", "b"] });
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).not.toContain("f".repeat(64));
    expect(s.lines[0]).not.toContain(a.row.org_id);
  });

  it("ignores fields it doesn't know", () => {
    expect(controlNotificationSchema.safeParse(JSON.parse(message(a, "project_updated", { later: true }))).success).toBe(true);
  });

  it("a lookup running while its key is revoked is neither cached nor joined by later requests", async () => {
    const tenants = [a];
    const s = setup(tenants);
    let open!: () => void;
    s.setGate(new Promise((r) => (open = r)));
    const before = s.authenticator.authenticate(a.key); // has read the live row
    tenants.length = 0; // revoked in the database, then notified
    s.caches.apply(message(a, "api_key_revoked", { key_hash: sha256Hex(a.key) }));
    const after = s.authenticator.authenticate(a.key);
    open();
    expect(await before).not.toBeNull(); // that request was already on its way
    expect(await after).toBeNull();
    expect(await s.authenticator.authenticate(a.key)).toBeNull();
  });

  it("a replaced provider key starts healthy", async () => {
    const s = setup([a]);
    const principal = (await s.authenticator.authenticate(a.key)) as CloudPrincipal;
    const ctx = await s.runtime.contextFor(principal);
    const rejecting = new TenantRuntime({ ...s.runtime["opts"], fetchImpl: async () => new Response("{}", { status: 401 }) });
    const c = await rejecting.contextFor(principal);
    await rejecting
      .target(c, "gpt-big")
      .provider.generate({ providerModelId: "gpt-big", messages: [{ role: "user", content: "hi" }], params: {} }, { signal: new AbortController().signal, requestId: "r" })
      .catch(() => {});
    const credential = ctx.credentials[0]!;
    expect(rejecting.isHealthy(credential.id)).toBe(false);
    rejecting.evictCredentials(a.row.project_id);
    expect(rejecting.isHealthy(credential.id)).toBe(true);
  });
});
