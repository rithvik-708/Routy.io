import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { z } from "zod";
import type { Logger } from "../observability/logger.js";
import type { CloudKeyAuthenticator } from "./key-authenticator.js";
import type { TenantRuntime } from "./tenant-runtime.js";

/** The channel the dashboard notifies in the same transaction as every control change (contract C13). */
export const CONTROL_CHANNEL = "routy_control";

const id = z.guid().transform((s) => s.toLowerCase());
const projectTypes = ["api_key_created", "api_key_revoked", "environment_updated", "credential_changed", "project_updated", "project_deleted"] as const;

/** Fields this gateway doesn't know are ignored; a missing or malformed one makes the message unusable. */
export const controlNotificationSchema = z.discriminatedUnion("type", [
  z.object({ v: z.literal(1), type: z.enum(projectTypes), org_id: id, project_id: id, key_hash: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
  z.object({ v: z.literal(1), type: z.literal("plan_changed"), org_id: id }),
]);
export type ControlNotification = z.output<typeof controlNotificationSchema>;

/** Every cache whose content comes from the control schema. */
export class ControlCaches {
  constructor(
    private readonly authenticator: CloudKeyAuthenticator,
    private readonly tenants: TenantRuntime,
    private readonly logger: Logger,
  ) {}

  /** Apply one notification payload. What can't be understood drops everything: stale is worse than slow. */
  apply(payload: string): void {
    let message: ControlNotification;
    try {
      message = controlNotificationSchema.parse(JSON.parse(payload));
    } catch {
      // The payload isn't logged: it is whatever was sent, and may hold a key hash.
      this.logger.warn({ channel: CONTROL_CHANNEL, bytes: payload.length }, "cloud: unknown control notification; dropping every cached key and credential");
      this.clear();
      return;
    }
    if (message.type === "plan_changed") {
      // Mode, limit and plan live in the auth entries; the plan is the organisation's.
      const { org_id } = message;
      for (const projectId of this.authenticator.invalidate((p) => p?.orgId === org_id)) this.tenants.evictCredentials(projectId);
    } else {
      const { type, project_id, key_hash } = message;
      // A key tried before it existed is remembered as unknown: forget those when one is created.
      this.authenticator.invalidate((p, hash) => p?.projectId === project_id || hash === key_hash || (type === "api_key_created" && p === null));
      this.tenants.evictCredentials(project_id);
    }
    this.logger.debug({ type: message.type, org_id: message.org_id }, "cloud: control change applied");
  }

  clear(): void {
    this.authenticator.invalidate();
    this.tenants.clear();
  }
}

export interface ControlListenerOptions {
  /** DATABASE_URL: the listener has its own connection, outside the pools. */
  url: string;
  /** Sends the self-test message (the request pool), so this one needs no second connection. */
  notifier: postgres.Sql;
  caches: ControlCaches;
  logger: Logger;
  /** Wait before try `n` (1-based) to connect again, in seconds. Default: 1 doubling to 30. */
  backoffSeconds?: (n: number) => number;
  /** How long a test notification may take before LISTEN is reported as not working. */
  selfTestMs?: number;
}

/**
 * One dedicated connection that LISTENs for control changes, so a revoked key stops working
 * within about a second instead of when its cache entry expires.
 *
 * Every (re)connection starts by clearing the caches: anything may have changed while nothing
 * was listening. If LISTEN doesn't work at all (a pooler in transaction mode accepts it and
 * never delivers), that is logged once and the cache TTLs do the job. Never throws.
 */
export class ControlListener {
  readonly #sql: postgres.Sql;
  readonly #backoff: (n: number) => number;
  #stopped = false;
  #retry: NodeJS.Timeout | null = null;
  #warned = false;
  #connections = 0;

  constructor(private readonly opts: ControlListenerOptions) {
    this.#backoff = opts.backoffSeconds ?? ((n) => Math.min(30, 2 ** (n - 1)));
    // No statement timeout: LISTEN waits for hours. postgres.js opens the listening connection
    // itself and listens again, with this backoff, whenever it is lost.
    this.#sql = postgres(opts.url, { max: 1, connect_timeout: 10, backoff: this.#backoff, onnotice: () => {}, connection: { application_name: "routy-listen" } });
  }

  /** Connections made so far (tests). */
  get connections(): number {
    return this.#connections;
  }

  start(): void {
    void this.#connect(1);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#retry) clearTimeout(this.#retry);
    await this.#sql.end({ timeout: 1 }).catch(() => {});
  }

  async #connect(attempt: number): Promise<void> {
    if (this.#stopped) return;
    try {
      await this.#sql.listen(CONTROL_CHANNEL, (payload) => this.#receive(payload), () => this.#listening());
    } catch (err) {
      if (this.#stopped) return;
      this.#warnOnce(err instanceof Error ? err.message : String(err));
      this.#retry = setTimeout(() => void this.#connect(attempt + 1), this.#backoff(attempt) * 1000);
      this.#retry.unref();
      return;
    }
    await this.#selfTest().catch((err: unknown) => {
      if (!this.#stopped) this.#warnOnce(err instanceof Error ? err.message : String(err));
    });
  }

  #receive(payload: string): void {
    try {
      this.opts.caches.apply(payload);
    } catch (err) {
      this.opts.logger.error({ err: err instanceof Error ? err.message : String(err) }, "cloud: control notification failed");
    }
  }

  #listening(): void {
    this.#connections += 1;
    this.opts.caches.clear();
    this.opts.logger.info({ channel: CONTROL_CHANNEL, reconnected: this.#connections > 1 }, "cloud: listening for control changes");
  }

  /** LISTEN can succeed and still deliver nothing: send one message to ourselves, on a channel of our own. */
  async #selfTest(): Promise<void> {
    const channel = `routy_selftest_${randomUUID().replaceAll("-", "")}`;
    let received!: () => void;
    const arrived = new Promise<void>((resolve) => (received = resolve));
    const { unlisten } = await this.#sql.listen(channel, () => received());
    await this.opts.notifier.notify(channel, "");
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("notifications are not delivered on this connection (a pooler in transaction mode?)")), this.opts.selfTestMs ?? 10_000);
      timer.unref();
    });
    try {
      await Promise.race([arrived, timeout]);
    } finally {
      clearTimeout(timer);
      await unlisten().catch(() => {});
    }
  }

  #warnOnce(reason: string): void {
    if (this.#warned) return;
    this.#warned = true;
    this.opts.logger.warn({ reason }, "cloud: LISTEN is not working; changes made in the dashboard apply when cached entries expire (keys within 60 s)");
  }
}
