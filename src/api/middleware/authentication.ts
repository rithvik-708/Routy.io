import { timingSafeEqual, createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { EnvironmentName } from "../../cloud/keys.js";
import type { Plan } from "../../cloud/plans.js";
import { invalidApiKey, type RoutyError } from "../../utils/errors.js";
import { keyFingerprint } from "../../utils/ids.js";

/** Self-hosted: the single static key (ROUTY_API_KEY). */
export interface StaticPrincipal {
  kind: "static";
  /** Stable, non-secret identifier of the credential (fingerprint). */
  keyId: string;
}

/** Routy Cloud: a tenant's `rty_` key, with what the gateway needs about its project (contract C4.3, C8). */
export interface CloudPrincipal {
  kind: "cloud";
  /** control.api_keys.id */
  keyId: string;
  orgId: string;
  projectId: string;
  projectSlug: string;
  environmentId: string;
  environment: EnvironmentName;
  effectivePlan: Plan;
  /** The environment's configured mode; the effective mode also depends on the plan (C8, C9). */
  mode: "shadow" | "auto" | "passthrough";
  strategy: "balanced" | "cheapest" | "quality_first";
  dailySpendCapUsd: number | null;
  /** The effective C8 limit: the project's override, else the plan default (null = none). */
  dailyRequestLimit: number | null;
}

/** Identity of an authenticated caller. */
export type Principal = StaticPrincipal | CloudPrincipal;

/**
 * Credential verification boundary: the static key (self-hosted) or the tenant keys of the
 * control schema (cloud). `authenticate` may throw a RoutyError (e.g. 503 when it can't check).
 */
export interface Authenticator {
  authenticate(token: string): Promise<Principal | null>;
  /** The error for a missing or rejected key. Default: the self-hosted 401. */
  rejection?(): RoutyError;
  /** Log fields that identify a rejected token without revealing it. Default: its fingerprint. */
  describeRejected?(token: string): Record<string, unknown>;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export class StaticKeyAuthenticator implements Authenticator {
  private readonly expected: Buffer;
  private readonly keyId: string;

  constructor(apiKey: string) {
    // Compare fixed-length digests so timing does not leak the key length.
    this.expected = digest(apiKey);
    this.keyId = keyFingerprint(apiKey);
  }

  async authenticate(token: string): Promise<Principal | null> {
    return timingSafeEqual(digest(token), this.expected) ? { keyId: this.keyId, kind: "static" } : null;
  }
}

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

/**
 * The presented API key: `Authorization: Bearer <key>` (OpenAI clients), else `x-api-key: <key>`
 * (Anthropic clients send their key there, with anthropic-version / anthropic-beta, which are
 * accepted and ignored).
 */
export function extractApiKey(headers: Record<string, string | string[] | undefined>): string | null {
  const bearer = extractBearerToken(typeof headers["authorization"] === "string" ? headers["authorization"] : undefined);
  if (bearer) return bearer;
  const raw = headers["x-api-key"];
  const key = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return key ? key : null;
}

export function createAuthHook(authenticator: Authenticator) {
  const reject = () => (authenticator.rejection ? authenticator.rejection() : invalidApiKey());
  return async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const token = extractApiKey(request.headers);
    const principal = token ? await authenticator.authenticate(token) : null;
    if (!principal) {
      // Never the token itself: a fingerprint, or what the authenticator says is safe.
      const presented = token ? (authenticator.describeRejected ? authenticator.describeRejected(token) : { presentedKey: keyFingerprint(token) }) : { presentedKey: null };
      request.log.warn(presented, "authentication failed");
      throw reject();
    }
    request.principal = principal;
    // Every later log line of this request (incl. "request completed") names the tenant.
    if (principal.kind === "cloud") {
      request.log = request.log.child({ project_id: principal.projectId, environment: principal.environment, key_id: principal.keyId });
      reply.log = request.log; // Fastify writes "request completed" with the reply's logger
    }
  };
}
