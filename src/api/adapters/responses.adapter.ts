import { newResponseId } from "../../utils/ids.js";
import {
  parseResponsesRequest,
  toNormalizedResponsesMessages,
  toResponsesModelParameters,
  toResponsesToolChoice,
  toResponsesToolDefinitions,
  type ResponsesRequest,
} from "../schemas/responses.schema.js";
import { ResponsesStreamEncoder, toResponsesObject } from "../serializers/responses.js";
import type { ParsedWireRequest, WireAdapter } from "./wire-adapter.js";

export interface ParsedResponsesRequest extends ParsedWireRequest {
  body: ResponsesRequest;
}

/** OpenAI Responses: POST /v1/responses. */
export const responsesAdapter: WireAdapter<ParsedResponsesRequest> = {
  format: "responses",
  parse(raw) {
    const body = parseResponsesRequest(raw);
    const tools = toResponsesToolDefinitions(body);
    const toolChoice = toResponsesToolChoice(body);
    const user = body.safety_identifier ?? body.user;
    return {
      body,
      model: body.model,
      stream: body.stream === true,
      routing: body.routing,
      inference: {
        model: body.model,
        messages: toNormalizedResponsesMessages(body),
        params: toResponsesModelParameters(body),
        ...(tools ? { tools } : {}),
        ...(toolChoice !== undefined ? { toolChoice } : {}),
        ...(user !== undefined ? { user } : {}),
        stream: body.stream === true,
      },
      logContent: () => ({ instructions: body.instructions, input: body.input, tools: body.tools?.map((t) => t.name) }),
    };
  },
  newId: newResponseId,
  respond: (res, parsed, ctx) => toResponsesObject(res, { ...ctx, req: parsed.body }),
  stream(parsed, ctx) {
    const enc = new ResponsesStreamEncoder({ ...ctx, req: parsed.body });
    return { open: () => enc.start(), encode: (ev) => enc.encode(ev), close: () => enc.finish(), error: (err) => enc.error(err) };
  },
};
