import type { Authenticator, Principal } from "../api/middleware/authentication.js";

/**
 * Cloud mode before tenant key authentication exists (CloudKeyAuthenticator, gateway milestone
 * GW-1): there is no static key in cloud mode, so every API request is rejected with 401.
 */
export class DenyAllAuthenticator implements Authenticator {
  async authenticate(_token: string): Promise<Principal | null> {
    return null;
  }
}
