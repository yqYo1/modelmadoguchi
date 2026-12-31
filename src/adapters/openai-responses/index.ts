import type { UpstreamAdapter } from "../types";
import { parseOpenAIError } from "./errors";
import { buildOpenAIModelsRequest, parseOpenAIModelsResponse } from "./models";
import { buildResponsesRequest } from "./request";
import { parseResponsesResponse } from "./response";
import { parseResponsesStream } from "./stream";

export const openAIResponsesAdapter: UpstreamAdapter = {
  kind: "openai-responses",
  buildRequest: (target, request, options) => buildResponsesRequest(target, request, options),
  parseResponse: (json) => parseResponsesResponse(json),
  parseStream: (stream) => parseResponsesStream(stream),
  parseError: (status, json, rawText) => parseOpenAIError(status, json, rawText),
  buildModelsRequest: (target, pageToken) => buildOpenAIModelsRequest(target, pageToken),
  parseModelsResponse: (json) => parseOpenAIModelsResponse(json),
};
