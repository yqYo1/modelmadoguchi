import { describe, expect, test } from "bun:test";
import {
  guessImageMediaType,
  imageParts,
  isHttpUrl,
  isImagePart,
  isReasoningPart,
  isTextPart,
  isToolCallPart,
  isToolResultPart,
  parseDataUrl,
  reasoningOf,
  reasoningParts,
  resultText,
  textOf,
  textParts,
  toolCallParts,
  toolResultParts,
} from "../src/ir/content";
import type { IRContentPart, IRResultContentPart } from "../src/ir/types";

const textPart: IRContentPart = { type: "text", text: "hello" };
const imagePart: IRContentPart = { type: "image", url: "https://example.com/a.png" };
const reasoningPart: IRContentPart = { type: "reasoning", text: "thinking" };
const toolCallPart: IRContentPart = {
  type: "tool_call",
  id: "call_1",
  name: "get_weather",
  arguments: '{"city":"Tokyo"}',
};
const toolResultPart: IRContentPart = {
  type: "tool_result",
  toolCallId: "call_1",
  content: [{ type: "text", text: "sunny" }],
};

describe("part type guards", () => {
  test("identify each part kind", () => {
    expect(isTextPart(textPart)).toBe(true);
    expect(isTextPart(imagePart)).toBe(false);
    expect(isImagePart(imagePart)).toBe(true);
    expect(isImagePart(textPart)).toBe(false);
    expect(isReasoningPart(reasoningPart)).toBe(true);
    expect(isReasoningPart(textPart)).toBe(false);
    expect(isToolCallPart(toolCallPart)).toBe(true);
    expect(isToolCallPart(textPart)).toBe(false);
    expect(isToolResultPart(toolResultPart)).toBe(true);
    expect(isToolResultPart(textPart)).toBe(false);
  });

  test("filter helpers select only their kind", () => {
    const parts: IRContentPart[] = [
      textPart,
      imagePart,
      reasoningPart,
      toolCallPart,
      toolResultPart,
      { type: "text", text: " world" },
    ];
    expect(textParts(parts)).toEqual([
      { type: "text", text: "hello" },
      { type: "text", text: " world" },
    ]);
    expect(imageParts(parts)).toEqual([imagePart]);
    expect(reasoningParts(parts)).toEqual([reasoningPart]);
    expect(toolCallParts(parts)).toEqual([toolCallPart]);
    expect(toolResultParts(parts)).toEqual([toolResultPart]);
  });
});

describe("text extraction", () => {
  test("textOf concatenates only text parts", () => {
    const parts: IRContentPart[] = [
      reasoningPart,
      textPart,
      imagePart,
      toolCallPart,
      { type: "text", text: " world" },
    ];
    expect(textOf(parts)).toBe("hello world");
  });

  test("textOf returns an empty string when there is no text", () => {
    expect(textOf([imagePart, reasoningPart])).toBe("");
    expect(textOf([])).toBe("");
  });

  test("reasoningOf concatenates only reasoning parts", () => {
    const parts: IRContentPart[] = [
      { type: "reasoning", text: "a" },
      textPart,
      { type: "reasoning", text: "b" },
    ];
    expect(reasoningOf(parts)).toBe("ab");
    expect(reasoningOf([textPart])).toBe("");
  });

  test("resultText concatenates text parts and skips images", () => {
    const parts: IRResultContentPart[] = [
      { type: "text", text: "line1\n" },
      { type: "image", url: "https://example.com/a.png" },
      { type: "text", text: "line2" },
    ];
    expect(resultText(parts)).toBe("line1\nline2");
    expect(resultText([])).toBe("");
  });
});

describe("parseDataUrl", () => {
  test("parses base64 data URLs", () => {
    expect(parseDataUrl("data:image/png;base64,iVBORw0KGgo=")).toEqual({
      mediaType: "image/png",
      data: "iVBORw0KGgo=",
      base64: true,
    });
  });

  test("parses non-base64 data URLs", () => {
    expect(parseDataUrl("data:text/plain,hello%20world")).toEqual({
      mediaType: "text/plain",
      data: "hello%20world",
      base64: false,
    });
  });

  test("keeps commas and newlines inside the payload", () => {
    expect(parseDataUrl('data:application/json,{"a":1,"b":2}')).toEqual({
      mediaType: "application/json",
      data: '{"a":1,"b":2}',
      base64: false,
    });
    expect(parseDataUrl("data:text/plain,line1\nline2")).toEqual({
      mediaType: "text/plain",
      data: "line1\nline2",
      base64: false,
    });
  });

  test("allows an empty payload", () => {
    expect(parseDataUrl("data:text/plain,")).toEqual({
      mediaType: "text/plain",
      data: "",
      base64: false,
    });
  });

  test("returns undefined for non-data or malformed URLs", () => {
    expect(parseDataUrl("https://example.com/a.png")).toBeUndefined();
    expect(parseDataUrl("data:image/png;base64")).toBeUndefined();
    expect(parseDataUrl("data:;base64,abc")).toBeUndefined();
    expect(parseDataUrl("")).toBeUndefined();
  });
});

describe("isHttpUrl", () => {
  test("accepts http and https URLs", () => {
    expect(isHttpUrl("http://example.com/a")).toBe(true);
    expect(isHttpUrl("https://example.com/a")).toBe(true);
    expect(isHttpUrl("HTTPS://example.com/a")).toBe(true);
  });

  test("rejects other schemes and bare paths", () => {
    expect(isHttpUrl("ftp://example.com/a")).toBe(false);
    expect(isHttpUrl("data:image/png;base64,abc")).toBe(false);
    expect(isHttpUrl("example.com/a")).toBe(false);
    expect(isHttpUrl("")).toBe(false);
  });
});

describe("guessImageMediaType", () => {
  test("maps known extensions", () => {
    expect(guessImageMediaType("https://example.com/a.png")).toBe("image/png");
    expect(guessImageMediaType("https://example.com/a.jpg")).toBe("image/jpeg");
    expect(guessImageMediaType("https://example.com/a.jpeg")).toBe("image/jpeg");
    expect(guessImageMediaType("https://example.com/a.gif")).toBe("image/gif");
    expect(guessImageMediaType("https://example.com/a.webp")).toBe("image/webp");
  });

  test("is case-insensitive and ignores query strings and fragments", () => {
    expect(guessImageMediaType("https://example.com/a.PNG?width=100")).toBe("image/png");
    expect(guessImageMediaType("https://example.com/a.WebP#frag")).toBe("image/webp");
  });

  test("falls back to image/jpeg for unknown or missing extensions", () => {
    expect(guessImageMediaType("https://example.com/a.bmp")).toBe("image/jpeg");
    expect(guessImageMediaType("https://example.com/image")).toBe("image/jpeg");
  });
});
