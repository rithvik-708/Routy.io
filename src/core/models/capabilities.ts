import type { ChatMessage, ModelParameters, ToolDefinition } from "../inference/inference.types.js";
import type { ModelConfig } from "./model.types.js";

/**
 * Hard capability requirements of a request. Single source of truth shared by the
 * inference service (which rejects an explicit model that lacks one) and the
 * routing candidate filter (which never selects such a model).
 */
export interface CapabilityRequirements {
  streaming: boolean;
  toolCalling: boolean;
  jsonMode: boolean;
  vision: boolean;
}

export type CapabilityName = "streaming" | "tool_calling" | "json_mode" | "vision";

export function hasImages(messages: ChatMessage[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
}

export function requiredCapabilities(req: {
  stream: boolean;
  tools?: ToolDefinition[] | undefined;
  params?: ModelParameters | undefined;
  messages: ChatMessage[];
}): CapabilityRequirements {
  const rf = req.params?.responseFormat?.type;
  return {
    streaming: req.stream,
    toolCalling: (req.tools?.length ?? 0) > 0,
    jsonMode: rf === "json_object" || rf === "json_schema",
    vision: hasImages(req.messages),
  };
}

/** Capabilities the model lacks, in a fixed order (streaming, tools, json, vision). */
export function missingCapabilities(model: ModelConfig, reqs: CapabilityRequirements): CapabilityName[] {
  const caps = model.capabilities;
  const missing: CapabilityName[] = [];
  if (reqs.streaming && !caps.streaming) missing.push("streaming");
  if (reqs.toolCalling && !caps.toolCalling) missing.push("tool_calling");
  if (reqs.jsonMode && !caps.jsonMode) missing.push("json_mode");
  if (reqs.vision && !caps.vision) missing.push("vision");
  return missing;
}
