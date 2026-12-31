import type { UpstreamAdapter } from "../types";
import { buildOpenAIEmbeddingRequest, parseOpenAIEmbeddingResponse } from "./embeddings";
import { parseOpenAIError } from "./errors";
import { buildOpenAIModelsRequest, parseOpenAIModelsResponse } from "./models";
import { buildChatRequest } from "./request";
import { parseChatResponse } from "./response";
import { parseChatStream } from "./stream";

export const openAIChatAdapter: UpstreamAdapter = {
  kind: "openai-chat",
  buildRequest: (target, request, options) => buildChatRequest(target, request, options),
  parseResponse: (json) => parseChatResponse(json),
  parseStream: (stream) => parseChatStream(stream),
  parseError: (status, json, rawText) => parseOpenAIError(status, json, rawText),
  buildEmbeddingRequest: (target, request) => buildOpenAIEmbeddingRequest(target, request),
  parseEmbeddingResponse: (json, request) => parseOpenAIEmbeddingResponse(json, request),
  buildModelsRequest: (target, pageToken) => buildOpenAIModelsRequest(target, pageToken),
  parseModelsResponse: (json) => parseOpenAIModelsResponse(json),
};
