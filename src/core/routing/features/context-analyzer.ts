import type { ChatMessage } from "../../inference/inference.types.js";
import { imageCountOf, textOf } from "./message-analyzer.js";

export interface ContextFeatures {
  messageCount: number;
  totalChars: number;
  systemChars: number;
  systemMessages: number;
  userChars: number;
  assistantChars: number;
  toolResultChars: number;
  lastUserChars: number;
  imageCount: number;
  userTurns: number;
  hasHistory: boolean;
  hasToolOutputs: boolean;
  /** Text of the latest user message (in memory only). */
  lastUserText: string;
  /** Text of the first user message (in memory only). */
  firstUserText: string;
}

/** Conversation-shape features: sizes per role, turns, history and tool outputs. */
export function analyzeContext(messages: ChatMessage[]): ContextFeatures {
  const f: ContextFeatures = {
    messageCount: messages.length,
    totalChars: 0,
    systemChars: 0,
    systemMessages: 0,
    userChars: 0,
    assistantChars: 0,
    toolResultChars: 0,
    lastUserChars: 0,
    imageCount: 0,
    userTurns: 0,
    hasHistory: false,
    hasToolOutputs: false,
    lastUserText: "",
    firstUserText: "",
  };
  let assistantMessages = 0;
  for (const m of messages) {
    const text = textOf(m.content);
    let len = text.length;
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) len += tc.function.name.length + tc.function.arguments.length;
    }
    f.totalChars += len;
    f.imageCount += m.role === "user" ? imageCountOf(m.content) : 0;
    switch (m.role) {
      case "system":
        f.systemChars += len;
        f.systemMessages += 1;
        break;
      case "user":
        f.userChars += len;
        f.userTurns += 1;
        if (f.userTurns === 1) f.firstUserText = text;
        f.lastUserText = text;
        f.lastUserChars = len;
        break;
      case "assistant":
        f.assistantChars += len;
        assistantMessages += 1;
        break;
      case "tool":
        f.toolResultChars += len;
        f.hasToolOutputs = true;
        break;
    }
  }
  f.hasHistory = assistantMessages > 0 || f.userTurns > 1;
  return f;
}
