import { GatewayError } from "../../errors";
import type { IREmbeddingRequest, IREmbeddingResponse, IRResponse } from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import { getArray, getRecord, getString, isNumber, isRecord } from "../../util/json";
import { firstCandidate, isPromptBlocked, parseGoogleContent } from "./content";
import { googleErrorFromJson } from "./error";
import { mapGoogleFinishReason } from "./finish";
import { parseGoogleUsage } from "./usage";

function malformedResponse(detail: string): GatewayError {
  return new GatewayError({
    status: 502,
    message: `[google] Upstream returned an invalid response body (${detail})`,
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

function malformedEmbeddingResponse(detail: string): GatewayError {
  return new GatewayError({
    status: 502,
    message: `[google] Invalid embeddings response: ${detail}`,
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

/** Parse a non-streaming Gemini generateContent response into IR. */
export function parseGoogleResponse(json: unknown, target: ResolvedTarget): IRResponse {
  if (!isRecord(json)) throw malformedResponse("body is not a JSON object");
  if (isRecord(json.error)) throw googleErrorFromJson(json);
  const candidates = getArray(json, "candidates");
  const blocked = isPromptBlocked(json);
  if (candidates === undefined && !blocked) throw malformedResponse("missing candidates array");
  const candidate = firstCandidate(json);
  if (candidates !== undefined && candidate === undefined && !blocked) {
    throw malformedResponse(
      candidates.length === 0 ? "candidates array is empty" : "candidates[0] is not an object",
    );
  }
  const content = parseGoogleContent(candidate);
  const hasToolCalls = content.some((part) => part.type === "tool_call");
  const finishReason = mapGoogleFinishReason(
    candidate === undefined ? undefined : getString(candidate, "finishReason"),
    hasToolCalls,
    blocked,
  );
  const response: IRResponse = {
    content,
    finishReason,
    model: getString(json, "modelVersion") ?? target.model,
  };
  const id = getString(json, "responseId");
  if (id !== undefined) response.id = id;
  const usage = parseGoogleUsage(getRecord(json, "usageMetadata"));
  if (usage !== undefined) response.usage = usage;
  return response;
}

function parseEmbeddingValues(value: unknown, path: string): number[] {
  if (!Array.isArray(value)) throw malformedEmbeddingResponse(`${path} is missing`);
  const values: number[] = [];
  for (const item of value) {
    if (!isNumber(item)) {
      throw malformedEmbeddingResponse(`${path} contains a non-numeric value`);
    }
    values.push(item);
  }
  return values;
}

function parseSingleEmbedding(json: Record<string, unknown>): IREmbeddingResponse {
  const embedding = getRecord(json, "embedding");
  if (embedding === undefined) throw malformedEmbeddingResponse("embedding is missing");
  return { embeddings: [parseEmbeddingValues(embedding.values, "embedding.values")] };
}

function parseBatchEmbedding(json: Record<string, unknown>, expected: number): IREmbeddingResponse {
  const items = getArray(json, "embeddings");
  if (items === undefined) throw malformedEmbeddingResponse("missing embeddings array");
  const embeddings: number[][] = [];
  for (const [position, item] of items.entries()) {
    if (!isRecord(item)) {
      throw malformedEmbeddingResponse(`embeddings[${position}] is not an object`);
    }
    embeddings.push(parseEmbeddingValues(item.values, `embeddings[${position}].values`));
  }
  if (embeddings.length !== expected) {
    throw malformedEmbeddingResponse(
      `expected ${expected} embeddings, received ${embeddings.length}`,
    );
  }
  return { embeddings };
}

export function parseGoogleEmbeddingResponse(
  json: unknown,
  request: IREmbeddingRequest,
): IREmbeddingResponse {
  if (!isRecord(json)) throw malformedEmbeddingResponse("body is not a JSON object");
  if (isRecord(json.error)) throw googleErrorFromJson(json);
  if (request.input.length === 1) return parseSingleEmbedding(json);
  return parseBatchEmbedding(json, request.input.length);
}
