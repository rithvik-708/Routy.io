import { timingSafeEqual, createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { invalidApiKey } from "../../utils/errors.js";
import { keyFingerprint } from "../../utils/ids.js";

/** Identity of an authenticated caller. Extend with tenant/user ids later. */
export interface Principal {
  /** Stable, non-secret identifier of the credential (fingerprint). */
  keyId: string;
  kind: "static";
}

/**
 * Credential verification boundary. Phase 1 uses a single static key; a database-
 * backed implementation (per-user keys) can replace it without touching routes.
 */
export interface Authenticator {
  authenticate(token: string): Promise<Principal | null>;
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
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const token = extractApiKey(request.headers);
    const principal = token ? await authenticator.authenticate(token) : null;
    if (!principal) {
      // Only a fingerprint of a presented token is ever logged.
      request.log.warn({ presentedKey: token ? keyFingerprint(token) : null }, "authentication failed");
      throw invalidApiKey();
    }
    request.principal = principal;
  };
}
