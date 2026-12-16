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
  /** Anthropic document blocks (#136). */
  documents: boolean;
}

export type CapabilityName = "streaming" | "tool_calling" | "json_mode" | "vision" | "documents";

export function hasImages(messages: ChatMessage[]): boolean {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
}

export function requiredCapabilities(req: {
  stream: boolean;
  tools?: ToolDefinition[] | undefined;
  params?: ModelParameters | undefined;
  messages: ChatMessage[];
  /** The request carries document blocks (Anthropic Messages). */
  documents?: boolean | undefined;
  anthropicNative?: { hasDocuments: boolean } | undefined;
}): CapabilityRequirements {
  const rf = req.params?.responseFormat?.type;
  return {
    streaming: req.stream,
    toolCalling: (req.tools?.length ?? 0) > 0,
    jsonMode: rf === "json_object" || rf === "json_schema",
    vision: hasImages(req.messages),
    documents: req.documents === true || req.anthropicNative?.hasDocuments === true,
  };
}

/** Capabilities the model lacks, in a fixed order (streaming, tools, json, vision, documents). */
export function missingCapabilities(model: ModelConfig, reqs: CapabilityRequirements): CapabilityName[] {
  const caps = model.capabilities;
  const missing: CapabilityName[] = [];
  if (reqs.streaming && !caps.streaming) missing.push("streaming");
  if (reqs.toolCalling && !caps.toolCalling) missing.push("tool_calling");
  if (reqs.jsonMode && !caps.jsonMode) missing.push("json_mode");
  if (reqs.vision && !caps.vision) missing.push("vision");
  if (reqs.documents && !caps.documents) missing.push("documents");
  return missing;
}
