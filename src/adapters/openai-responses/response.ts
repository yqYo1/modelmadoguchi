import { isToolCallPart } from "../../ir/content";
import type { IRResponse } from "../../ir/types";
import { GatewayError } from "../../errors";
import { getArray, getString, isRecord } from "../../util/json";
import { errorFromFailedResponse, openAIErrorMessage, parseOpenAIError } from "./errors";
import { deriveFinishReason, incompleteReasonOf, parseResponsesOutput } from "./items";
import { parseResponsesUsage } from "./usage";

function malformedResponse(detail: string): GatewayError {
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage(`Invalid Responses API response: ${detail}`),
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

/** Parse a non-streaming OpenAI Responses API response into IR. */
export function parseResponsesResponse(json: unknown): IRResponse {
  if (!isRecord(json)) throw malformedResponse("body is not a JSON object");
  if (json.error !== undefined && json.error !== null) {
    throw parseOpenAIError(502, json, "");
  }
  const status = getString(json, "status");
  if (status === "failed") throw errorFromFailedResponse(json);
  const output = getArray(json, "output");
  if (output === undefined) throw malformedResponse("missing output array");
  const content = parseResponsesOutput(output);
  const hasToolCalls = content.some(isToolCallPart);
  const response: IRResponse = {
    content,
    finishReason: deriveFinishReason(status, incompleteReasonOf(json), hasToolCalls),
  };
  const id = getString(json, "id");
  if (id !== undefined) response.id = id;
  const model = getString(json, "model");
  if (model !== undefined) response.model = model;
  const usage = parseResponsesUsage(json.usage);
  if (usage !== undefined) response.usage = usage;
  return response;
}
