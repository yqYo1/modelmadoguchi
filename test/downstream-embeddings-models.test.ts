import { describe, expect, test } from "bun:test";
import { formatEmbeddingsResponse, parseEmbeddingsRequest } from "../src/downstream/embeddings";
import { formatModelsResponse } from "../src/downstream/models";
import { GatewayError } from "../src/errors";
import type { IREmbeddingResponse } from "../src/ir/types";

function expectBadRequest(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError) {
      expect(error.status).toBe(400);
      expect(error.type).toBe("invalid_request_error");
      return error;
    }
    throw error;
  }
  throw new Error("Expected a 400 GatewayError to be thrown");
}

describe("parseEmbeddingsRequest", () => {
  test("accepts a string input", () => {
    expect(parseEmbeddingsRequest({ model: "embed-alias", input: "hello" })).toEqual({
      model: "embed-alias",
      request: { input: ["hello"] },
    });
  });

  test("accepts an array of strings and keeps the order", () => {
    expect(
      parseEmbeddingsRequest({ model: "m", input: ["one", "two", "three"] }).request.input,
    ).toEqual(["one", "two", "three"]);
  });

  test("accepts dimensions and ignores user", () => {
    expect(
      parseEmbeddingsRequest({ model: "m", input: "hi", dimensions: 256, user: "u1" }),
    ).toEqual({ model: "m", request: { input: ["hi"], dimensions: 256 } });
  });

  test("accepts encoding_format float and rejects other formats", () => {
    expect(
      parseEmbeddingsRequest({ model: "m", input: "hi", encoding_format: "float" }).request.input,
    ).toEqual(["hi"]);
    expect(
      expectBadRequest(() =>
        parseEmbeddingsRequest({ model: "m", input: "hi", encoding_format: "base64" }),
      ).message,
    ).toContain('`encoding_format` must be "float"');
  });

  test("rejects non-object bodies and missing model", () => {
    expect(expectBadRequest(() => parseEmbeddingsRequest(null)).message).toBe(
      "Request body must be a JSON object.",
    );
    expect(expectBadRequest(() => parseEmbeddingsRequest({ input: "hi" })).message).toContain(
      "`model` is required",
    );
    expect(
      expectBadRequest(() => parseEmbeddingsRequest({ model: " ", input: "hi" })).message,
    ).toContain("`model` is required");
  });

  test("rejects missing, empty or non-string inputs", () => {
    expect(expectBadRequest(() => parseEmbeddingsRequest({ model: "m" })).message).toContain(
      "`input` is required",
    );
    expect(
      expectBadRequest(() => parseEmbeddingsRequest({ model: "m", input: [] })).message,
    ).toContain("`input` is required");
    expect(
      expectBadRequest(() => parseEmbeddingsRequest({ model: "m", input: ["ok", 1] })).message,
    ).toContain("token arrays are not supported");
    expect(
      expectBadRequest(() => parseEmbeddingsRequest({ model: "m", input: [1, 2] })).message,
    ).toContain("token arrays are not supported");
  });

  test("rejects invalid dimensions", () => {
    for (const dimensions of [0, -1, 1.5, "256"]) {
      expect(
        expectBadRequest(() => parseEmbeddingsRequest({ model: "m", input: "hi", dimensions }))
          .message,
      ).toBe("`dimensions` must be a positive integer.");
    }
  });
});

describe("formatEmbeddingsResponse", () => {
  test("formats embeddings with index and usage", () => {
    const response: IREmbeddingResponse = {
      embeddings: [
        [0.1, 0.2],
        [0.3, 0.4],
      ],
      usage: { promptTokens: 5, totalTokens: 5 },
    };
    expect(formatEmbeddingsResponse(response, { model: "embed-alias" })).toEqual({
      object: "list",
      data: [
        { object: "embedding", index: 0, embedding: [0.1, 0.2] },
        { object: "embedding", index: 1, embedding: [0.3, 0.4] },
      ],
      model: "embed-alias",
      usage: { prompt_tokens: 5, total_tokens: 5 },
    });
  });

  test("defaults usage to zero when the upstream provides none", () => {
    const formatted = formatEmbeddingsResponse({ embeddings: [[1]] }, { model: "m" });
    expect(formatted.usage).toEqual({ prompt_tokens: 0, total_tokens: 0 });
  });

  test("fills total_tokens from prompt_tokens when missing", () => {
    const formatted = formatEmbeddingsResponse(
      { embeddings: [[1]], usage: { promptTokens: 7 } },
      { model: "m" },
    );
    expect(formatted.usage).toEqual({ prompt_tokens: 7, total_tokens: 7 });
  });

  test("supports an empty embedding list", () => {
    expect(formatEmbeddingsResponse({ embeddings: [] }, { model: "m" }).data).toEqual([]);
  });
});

describe("formatModelsResponse", () => {
  test("formats model ids", () => {
    expect(formatModelsResponse(["fast", "openai/gpt-x"], 1700000000)).toEqual({
      object: "list",
      data: [
        { id: "fast", object: "model", created: 1700000000, owned_by: "modelmadoguchi" },
        { id: "openai/gpt-x", object: "model", created: 1700000000, owned_by: "modelmadoguchi" },
      ],
    });
  });

  test("handles an empty model list", () => {
    expect(formatModelsResponse([], 123)).toEqual({ object: "list", data: [] });
  });
});
