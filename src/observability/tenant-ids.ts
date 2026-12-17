/** Routy Cloud: the tenant a telemetry row or session belongs to (control-schema ids). */
export interface TenantIds {
  projectId: string;
  environmentId: string;
  apiKeyId: string;
}

/** The three tenant columns of a row; all null in selfhosted mode. */
export const tenantRow = (t: TenantIds | null | undefined) => ({
  projectId: t?.projectId ?? null,
  environmentId: t?.environmentId ?? null,
  apiKeyId: t?.apiKeyId ?? null,
});

/** Tenant fields of a log line, named as in the request log (nothing in selfhosted mode). */
export const tenantLog = (t: TenantIds | null | undefined) => (t ? { project_id: t.projectId, environment_id: t.environmentId, key_id: t.apiKeyId } : {});

const MAX_KEYS = 10_000;

/**
 * Rate limit for "telemetry dropped" warnings: at most one per key (a project id; "" in
 * selfhosted mode) per interval, so a dropping writer never floods the log and one noisy
 * tenant never hides another's drops.
 */
export class DropLogLimiter {
  private readonly last = new Map<string, number>();
  constructor(private readonly intervalMs = 10_000) {}

  due(key = "", now = Date.now()): boolean {
    const last = this.last.get(key);
    if (last !== undefined && now - last < this.intervalMs) return false;
    if (this.last.size >= MAX_KEYS) this.last.clear();
    this.last.set(key, now);
    return true;
  }
}
