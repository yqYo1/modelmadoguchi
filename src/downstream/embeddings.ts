import { badRequest } from "../errors";
import type { IREmbeddingRequest, IREmbeddingResponse } from "../ir/types";
import { isRecord } from "../util/json";

export interface ParsedEmbeddingsRequest {
  model: string;
  request: IREmbeddingRequest;
}

export interface EmbeddingsResponseContext {
  model: string;
}

function parseModel(body: Record<string, unknown>): string {
  const model = body.model;
  if (typeof model !== "string" || model.trim().length === 0) {
    throw badRequest("`model` is required and must be a non-empty string.");
  }
  return model;
}

function parseInput(body: Record<string, unknown>): string[] {
  const input = body.input;
  if (typeof input === "string") return [input];
  if (!Array.isArray(input) || input.length === 0) {
    throw badRequest("`input` is required and must be a non-empty string or an array of strings.");
  }
  if (!input.every((item) => typeof item === "string")) {
    throw badRequest(
      "`input` must be a string or an array of strings; token arrays are not supported.",
    );
  }
  return input.filter((item): item is string => typeof item === "string");
}

function parseDimensions(body: Record<string, unknown>): number | undefined {
  const dimensions = body.dimensions;
  if (dimensions === undefined || dimensions === null) return undefined;
  if (typeof dimensions !== "number" || !Number.isInteger(dimensions) || dimensions <= 0) {
    throw badRequest("`dimensions` must be a positive integer.");
  }
  return dimensions;
}

function validateEncodingFormat(body: Record<string, unknown>): void {
  const format = body.encoding_format;
  if (format === undefined || format === null) return;
  if (format !== "float") {
    throw badRequest('`encoding_format` must be "float"; other formats are not supported.');
  }
}

export function parseEmbeddingsRequest(body: unknown): ParsedEmbeddingsRequest {
  if (!isRecord(body)) throw badRequest("Request body must be a JSON object.");
  const model = parseModel(body);
  validateEncodingFormat(body);
  const input = parseInput(body);
  const dimensions = parseDimensions(body);
  const request: IREmbeddingRequest = dimensions === undefined ? { input } : { input, dimensions };
  return { model, request };
}

export function formatEmbeddingsResponse(
  response: IREmbeddingResponse,
  context: EmbeddingsResponseContext,
): Record<string, unknown> {
  const promptTokens = response.usage?.promptTokens ?? 0;
  return {
    object: "list",
    data: response.embeddings.map((embedding, index) => ({
      object: "embedding",
      index,
      embedding,
    })),
    model: context.model,
    usage: {
      prompt_tokens: promptTokens,
      total_tokens: response.usage?.totalTokens ?? promptTokens,
    },
  };
}
