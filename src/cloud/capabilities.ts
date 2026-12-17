import { EXPLICIT_ROUTING_SHIPPED } from "./modes.js";
import { PROVIDER_PRESETS } from "./provider-presets.js";

/** The shared contract this gateway implements (docs/CLOUD_CONTRACT.md, changed only through C18). */
export const CONTRACT_VERSION = "1.0";
/** What the dashboard sees as the gateway's version; bumped when its capabilities change. */
export const CLOUD_GATEWAY_VERSION = "0.3.0";

/** C12 #1: what this gateway can do, so the dashboard offers only that. */
export const capabilities = () => ({
  contract_version: CONTRACT_VERSION,
  gateway_version: CLOUD_GATEWAY_VERSION,
  modes: EXPLICIT_ROUTING_SHIPPED ? ["shadow", "auto", "passthrough"] : ["shadow", "passthrough"],
  providers: Object.keys(PROVIDER_PRESETS),
  features: { tags: true, quality_checks: false },
});
