import { createHash, randomBytes } from "node:crypto";

/**
 * Routy Cloud API keys (contract C5): `rty_{prod|stg|dev}_` + 32 chars of [0-9A-Za-z]. The
 * database holds only the lowercase hex SHA-256 of the key and its display prefix.
 */

export const API_KEY_PATTERN = /^rty_(prod|stg|dev)_[0-9A-Za-z]{32}$/;

export type EnvironmentName = "production" | "staging" | "development";
export type EnvironmentShortForm = "prod" | "stg" | "dev";

export const ENVIRONMENT_SHORT_FORMS: Readonly<Record<EnvironmentName, EnvironmentShortForm>> = {
  production: "prod",
  staging: "stg",
  development: "dev",
};

/** The environment short form of a well-formed key, or null when the key doesn't match C5. */
export function apiKeyShortForm(key: string): EnvironmentShortForm | null {
  const m = API_KEY_PATTERN.exec(key);
  return m ? (m[1] as EnvironmentShortForm) : null;
}

/** Lowercase hex SHA-256 of the UTF-8 string (`key_hash`, `token_hash`). */
export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** Everything up to and including the second `_`, plus the first 4 secret chars: `rty_dev_Ab3x`. */
export function displayPrefix(key: string): string {
  const second = key.indexOf("_", key.indexOf("_") + 1);
  if (second < 0) throw new Error("not a Routy key");
  return key.slice(0, second + 5);
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `length` uniform base62 chars: bytes >= 248 are discarded (248 = 4 × 62), never Math.random. */
export function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b >= 248) continue;
      out += BASE62[b % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

/** A new key for an environment (used by tests and the local seed; the dashboard has its own copy). */
export const generateApiKey = (environment: EnvironmentName): string => `rty_${ENVIRONMENT_SHORT_FORMS[environment]}_${randomBase62(32)}`;
