import { GatewayError } from "../../errors";
import type { IREmbeddingRequest, IREmbeddingResponse } from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import { getArray, getNumber, isNumber, isRecord } from "../../util/json";
import type { UpstreamRequest } from "../types";
import { openAIErrorMessage, parseOpenAIError } from "./errors";
import { buildOpenAIHeaders, openAIEndpoint } from "./http";

interface EmbeddingEntry {
  index: number;
  embedding: number[];
}

function malformedEmbedding(detail: string): GatewayError {
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage(`Invalid embeddings response: ${detail}`),
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

function parseEmbeddingEntry(raw: unknown, position: number): EmbeddingEntry {
  if (!isRecord(raw)) throw malformedEmbedding(`data[${position}] is not an object`);
  const rawEmbedding = getArray(raw, "embedding");
  if (rawEmbedding === undefined) {
    throw malformedEmbedding(`data[${position}].embedding is missing`);
  }
  const embedding: number[] = [];
  for (const value of rawEmbedding) {
    if (!isNumber(value)) {
      throw malformedEmbedding(`data[${position}].embedding contains a non-numeric value`);
    }
    embedding.push(value);
  }
  return { index: getNumber(raw, "index") ?? position, embedding };
}

function parseEmbeddingUsage(
  value: unknown,
): { promptTokens?: number; totalTokens?: number } | undefined {
  if (!isRecord(value)) return undefined;
  const promptTokens = getNumber(value, "prompt_tokens");
  const totalTokens = getNumber(value, "total_tokens");
  if (promptTokens === undefined && totalTokens === undefined) return undefined;
  const usage: { promptTokens?: number; totalTokens?: number } = {};
  if (promptTokens !== undefined) usage.promptTokens = promptTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  else if (promptTokens !== undefined) usage.totalTokens = promptTokens;
  return usage;
}

/** Build an OpenAI-compatible embeddings request (`POST {baseUrl}/embeddings`). */
export function buildOpenAIEmbeddingRequest(
  target: ResolvedTarget,
  request: IREmbeddingRequest,
): UpstreamRequest {
  const payload: Record<string, unknown> = { model: target.model, input: request.input };
  if (request.dimensions !== undefined) payload.dimensions = request.dimensions;
  return {
    url: openAIEndpoint(target.provider.baseUrl, "/embeddings"),
    headers: buildOpenAIHeaders(target, false),
    body: JSON.stringify(payload),
  };
}

/** Parse an OpenAI-compatible embeddings response, sorting `data[]` by index. */
export function parseOpenAIEmbeddingResponse(
  json: unknown,
  request: IREmbeddingRequest,
): IREmbeddingResponse {
  if (!isRecord(json)) throw malformedEmbedding("body is not a JSON object");
  if (json.error !== undefined && json.error !== null) {
    throw parseOpenAIError(502, json, "");
  }
  const data = getArray(json, "data");
  if (data === undefined) throw malformedEmbedding("missing data array");
  const entries = data.map((raw, position) => parseEmbeddingEntry(raw, position));
  entries.sort((a, b) => a.index - b.index);
  const embeddings = entries.map((entry) => entry.embedding);
  if (embeddings.length !== request.input.length) {
    throw malformedEmbedding(
      `expected ${request.input.length} embeddings, received ${embeddings.length}`,
    );
  }
  const result: IREmbeddingResponse = { embeddings };
  const usage = parseEmbeddingUsage(json.usage);
  if (usage !== undefined) result.usage = usage;
  return result;
}
