import type { UpstreamAdapter } from "../types";
import { parseGoogleError } from "./error";
import { buildGoogleModelsRequest, parseGoogleModelsResponse } from "./models";
import { buildGoogleEmbeddingRequest, buildGoogleRequest } from "./request";
import { parseGoogleEmbeddingResponse, parseGoogleResponse } from "./response";
import { parseGoogleStream } from "./stream";

export const googleAdapter: UpstreamAdapter = {
  kind: "google",
  buildRequest: (target, request, options) => buildGoogleRequest(target, request, options),
  parseResponse: (json, target) => parseGoogleResponse(json, target),
  parseStream: (stream, target) => parseGoogleStream(stream, target),
  parseError: (status, json, rawText) => parseGoogleError(status, json, rawText),
  buildEmbeddingRequest: (target, request) => buildGoogleEmbeddingRequest(target, request),
  parseEmbeddingResponse: (json, request) => parseGoogleEmbeddingResponse(json, request),
  buildModelsRequest: (target, pageToken) => buildGoogleModelsRequest(target, pageToken),
  parseModelsResponse: (json) => parseGoogleModelsResponse(json),
};
