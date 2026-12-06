import type { ChatMessage, ToolChoice, ToolDefinition } from "../../inference/inference.types.js";

export interface ToolFeatures {
  toolDefinitionCount: number;
  toolSchemaChars: number;
  toolsAvailable: boolean;
  toolCallRequired: boolean;
  priorToolCalls: number;
  lastAssistantHasToolCalls: boolean;
  continuingAgentLoop: boolean;
}

/** Tool-related features. Schema size is measured, schema content is not kept. */
export function analyzeTools(messages: ChatMessage[], tools: ToolDefinition[] | undefined, toolChoice: ToolChoice | undefined): ToolFeatures {
  const defs = tools ?? [];
  let toolSchemaChars = 0;
  for (const t of defs) {
    toolSchemaChars += t.function.name.length + (t.function.description?.length ?? 0);
    if (t.function.parameters) toolSchemaChars += safeJsonLength(t.function.parameters);
  }
  let priorToolCalls = 0;
  let lastAssistantHasToolCalls = false;
  for (const m of messages) {
    if (m.role === "assistant") {
      const n = m.toolCalls?.length ?? 0;
      priorToolCalls += n;
      lastAssistantHasToolCalls = n > 0;
    }
  }
  const last = messages[messages.length - 1];
  return {
    toolDefinitionCount: defs.length,
    toolSchemaChars,
    toolsAvailable: defs.length > 0 && toolChoice !== "none",
    toolCallRequired: defs.length > 0 && (toolChoice === "required" || (typeof toolChoice === "object" && toolChoice !== null)),
    priorToolCalls,
    lastAssistantHasToolCalls,
    continuingAgentLoop: last?.role === "tool",
  };
}

function safeJsonLength(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}
