import { describe, expect, it } from "vitest";
import { classifyContentStart, containsToolCallMarkup, isToolCallAsText } from "../../src/core/inference/text-tool-call.js";

// R-54: a tool call returned as text (no structured tool_calls) passed through as a successful turn.

// Report A, medium task, run 2: laguna's 6th request, with its malformed closing tag.
const REPORT_A = "<tool_call>edit<arg_key>path</arg_key><arg_value>src/geo.js</argarg_key><arg_key>content</arg_key><arg_value>export function intersect() {}</arg_value></tool_call>";

describe("tool-call markup in reply text (R-54)", () => {
  it.each([
    REPORT_A,
    "I'll edit the file now.\n<tool_call>\n{\"name\": \"edit\", \"arguments\": {}}\n</tool_call>",
    "<|tool_calls_section_begin|><|tool_call_begin|>functions.edit:0",
    "<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>edit",
    '[TOOL_CALLS] [{"name": "edit", "arguments": {}}]',
    "<function=edit>{\"path\": \"a.js\"}</function>",
    '<invoke name="edit"><parameter name="path">a.js</parameter></invoke>',
  ])("detects %s", (text) => {
    expect(containsToolCallMarkup(text)).toBe(true);
  });

  it.each([
    "Done: the tests pass.",
    "The model should emit a structured tool call rather than writing `tool_call` in its text.",
    "Here is the format it uses:\n```\n<tool_call>edit<arg_key>path</arg_key></tool_call>\n```\nThat is what the parser must accept.",
    "Use <div> elements for layout, and a <function> keyword in the template.",
    "The parser looks for the `<tool_call>` tag and the `<arg_key>` / `<arg_value>` pairs, and `[TOOL_CALLS]` for Mistral.",
  ])("ignores %s", (text) => {
    expect(containsToolCallMarkup(text)).toBe(false);
  });

  it("still detects markup next to inline code", () => {
    expect(containsToolCallMarkup("I'll update `src/geo.js`.\n<tool_call>edit<arg_key>path</arg_key><arg_value>src/geo.js</arg_value></tool_call>")).toBe(true);
  });

  it("only an agent turn without a structured tool call counts", () => {
    expect(isToolCallAsText({ requestHadTools: true, toolCallCount: 0, content: REPORT_A })).toBe(true);
    expect(isToolCallAsText({ requestHadTools: true, toolCallCount: 1, content: REPORT_A })).toBe(false);
    expect(isToolCallAsText({ requestHadTools: false, toolCallCount: 0, content: REPORT_A })).toBe(false);
  });

  it("classifies the start of a streamed reply: hold while it may still be markup", () => {
    expect(classifyContentStart("")).toBe("maybe");
    expect(classifyContentStart("  <tool_c")).toBe("maybe");
    expect(classifyContentStart("<tool_call>edit")).toBe("markup");
    expect(classifyContentStart("[TOOL_CALLS]")).toBe("markup");
    expect(classifyContentStart("<div class")).toBe("maybe");
    expect(classifyContentStart("<div class=\"a\">hi")).toBe("text");
    expect(classifyContentStart("I'll edit the file")).toBe("text");
  });
});
