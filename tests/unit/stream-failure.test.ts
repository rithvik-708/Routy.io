import { describe, expect, it } from "vitest";
import { isMidStreamFailure } from "../../src/core/inference/stream-failure.js";

describe("isMidStreamFailure (issue #4)", () => {
  type Input = Parameters<typeof isMidStreamFailure>[0];
  const base: Input = { streaming: true, status: "error", errorCode: "provider_timeout", clientDisconnected: false, metadata: { stream: { outputStarted: true } } };

  it("is a streaming provider failure after output reached the client", () => {
    expect(isMidStreamFailure(base)).toBe(true);
    expect(isMidStreamFailure({ ...base, errorCode: "provider_network_error" })).toBe(true);
    expect(isMidStreamFailure({ ...base, errorCode: "provider_unavailable" })).toBe(true);
  });

  it.each<[string, Partial<Input>]>([
    ["no output reached the client yet", { metadata: {} }],
    ["the request was not streamed", { streaming: false }],
    ["the request succeeded", { status: "success", errorCode: null }],
    ["the client disconnected", { clientDisconnected: true }],
    ["the error was not the provider's (cancelled)", { errorCode: "client_disconnected" }],
    ["the provider rejected the request itself", { errorCode: "provider_rejected_request" }],
  ])("is not one when %s", (_name, patch) => {
    expect(isMidStreamFailure({ ...base, ...patch })).toBe(false);
  });
});
