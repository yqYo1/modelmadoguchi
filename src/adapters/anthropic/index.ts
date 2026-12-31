import type { UpstreamAdapter } from "../types";
import { parseAnthropicError } from "./error";
import { buildAnthropicModelsRequest, parseAnthropicModelsResponse } from "./models";
import { buildAnthropicRequest } from "./request";
import { parseAnthropicResponse } from "./response";
import { parseAnthropicStream } from "./stream";

export const anthropicAdapter: UpstreamAdapter = {
  kind: "anthropic",
  buildRequest: (target, request, options) => buildAnthropicRequest(target, request, options),
  parseResponse: (json) => parseAnthropicResponse(json),
  parseStream: (stream) => parseAnthropicStream(stream),
  parseError: (status, json, rawText) => parseAnthropicError(status, json, rawText),
  buildModelsRequest: (target, pageToken) => buildAnthropicModelsRequest(target, pageToken),
  parseModelsResponse: (json) => parseAnthropicModelsResponse(json),
};
