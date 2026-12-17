import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { CredentialKeyRing } from "../config/env.js";

/**
 * Provider credential encryption (contract C6): AES-256-GCM, a 12-byte IV per encryption, the
 * ciphertext bound to its row by the AAD `routy:provider_credential:v1:{credential_id}:{project_id}`.
 * The gateway only decrypts; encryption is here for the seed script and the tests.
 */

export const credentialAad = (credentialId: string, projectId: string): Buffer =>
  Buffer.from(`routy:provider_credential:v1:${credentialId.toLowerCase()}:${projectId.toLowerCase()}`, "utf8");

export interface EncryptedCredential {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
  last4: string;
}

export function encryptCredential(opts: { plaintext: string; credentialId: string; projectId: string; keyVersion: number; key: Buffer; iv?: Buffer }): EncryptedCredential {
  const plaintext = opts.plaintext.trim();
  const iv = opts.iv ?? randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", opts.key, iv);
  cipher.setAAD(credentialAad(opts.credentialId, opts.projectId));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion: opts.keyVersion, last4: plaintext.slice(-4) };
}

/** Why a credential can't be decrypted. Never carries key material. */
export class CredentialDecryptError extends Error {
  constructor(readonly reason: "unknown_key_version" | "bad_shape" | "auth_failed") {
    super(`credential decryption failed: ${reason}`);
    this.name = "CredentialDecryptError";
  }
}

export interface StoredCredential {
  id: string;
  projectId: string;
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
}

/** The provider key, or a CredentialDecryptError (wrong key version, tampered row, copied row). */
export function decryptCredential(row: StoredCredential, keys: Pick<CredentialKeyRing, "get">): string {
  const key = keys.get(row.keyVersion);
  if (!key) throw new CredentialDecryptError("unknown_key_version");
  if (row.iv.length !== 12 || row.authTag.length !== 16) throw new CredentialDecryptError("bad_shape");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, row.iv, { authTagLength: 16 });
    decipher.setAAD(credentialAad(row.id, row.projectId));
    decipher.setAuthTag(row.authTag);
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // Node's message says nothing secret, but nothing from the attempt is kept either.
    throw new CredentialDecryptError("auth_failed");
  }
}
