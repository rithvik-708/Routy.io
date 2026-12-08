/**
 * Derived, non-sensitive request features. Only counts and booleans: these are the
 * only request-derived values the routing layer persists. Raw text never leaves
 * the extractor.
 */
export interface TokenEstimate {
  value: number;
  /** Always a heuristic: Routy's models use different tokenizers. Never an exact count. */
  method: "heuristic_chars_per_token";
  charsPerToken: number;
}

export interface RequestFeatures {
  // A. Size
  messageCount: number;
  totalChars: number;
  estimatedInputTokens: TokenEstimate;
  systemChars: number;
  userChars: number;
  assistantChars: number;
  toolResultChars: number;
  lastUserChars: number;
  toolDefinitionCount: number;
  toolSchemaChars: number;
  imageCount: number;

  // B. Context
  userTurns: number;
  hasHistory: boolean;
  hasToolOutputs: boolean;
  containsCode: boolean;
  codeBlockCount: number;
  longContext: boolean;
  containsStructuredData: boolean;

  // C. Tools
  toolsAvailable: boolean;
  toolCallRequired: boolean;
  priorToolCalls: number;
  lastAssistantHasToolCalls: boolean;
  /** The latest message is a tool result (an agent loop continuing). */
  continuingAgentLoop: boolean;

  // D. Task characteristics (from the latest user turn)
  containsMath: boolean;
  structuredOutputRequired: boolean;
  reasoningInstructions: boolean;
  subtaskCount: number;
  multipleSubtasks: boolean;
  fileReferences: boolean;
  debuggingInstructions: boolean;
  /** Asks for a repair (fix, patch, make the tests pass), not only to find or explain a problem. */
  fixRequested: boolean;
  codeGenerationIntent: boolean;
  codeReviewIntent: boolean;
  summarizationIntent: boolean;
  extractionIntent: boolean;
  generalReasoningIntent: boolean;
  advancedTopic: boolean;
  questionForm: boolean;
  /** Explore or analyse an existing codebase and report, rather than change it. */
  explorationIntent: boolean;
  /** Explicitly forbids changing the code ("do not modify the source files"). */
  noCodeChange: boolean;
  /** The response must follow an exact format ("only a JSON object", "exactly these keys"). */
  strictOutputFormat: boolean;
  shortRequest: boolean;

  /** True when pattern scanning saw only part of the text (head + tail). */
  scanTruncated: boolean;
}
