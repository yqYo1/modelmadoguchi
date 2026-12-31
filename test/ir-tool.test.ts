import { describe, expect, test } from "bun:test";
import {
  createToolIdMapper,
  ensureToolCallId,
  parseToolArguments,
  sanitizeToolId,
  stringifyToolArguments,
  toolResultAsObject,
} from "../src/ir/tool";

describe("parseToolArguments", () => {
  test("parses a JSON object string", () => {
    expect(parseToolArguments('{"city":"Tokyo","days":3}')).toEqual({ city: "Tokyo", days: 3 });
  });

  test("returns an empty object for non-object JSON", () => {
    expect(parseToolArguments("[1,2]")).toEqual({});
    expect(parseToolArguments('"text"')).toEqual({});
    expect(parseToolArguments("42")).toEqual({});
    expect(parseToolArguments("null")).toEqual({});
  });

  test("returns an empty object for invalid or empty input", () => {
    expect(parseToolArguments("")).toEqual({});
    expect(parseToolArguments("{not json")).toEqual({});
    expect(parseToolArguments("{}")).toEqual({});
  });
});

describe("stringifyToolArguments", () => {
  test("passes strings through unchanged", () => {
    expect(stringifyToolArguments('{"a":1}')).toBe('{"a":1}');
    expect(stringifyToolArguments("")).toBe("");
  });

  test("serializes objects and arrays", () => {
    expect(stringifyToolArguments({ a: 1 })).toBe('{"a":1}');
    expect(stringifyToolArguments([1, 2])).toBe("[1,2]");
    expect(stringifyToolArguments({})).toBe("{}");
  });

  test("defaults undefined to an empty object string", () => {
    expect(stringifyToolArguments(undefined)).toBe("{}");
  });

  test("serializes primitives", () => {
    expect(stringifyToolArguments(null)).toBe("null");
    expect(stringifyToolArguments(5)).toBe("5");
    expect(stringifyToolArguments(true)).toBe("true");
  });

  test("falls back to an empty object for unserializable values", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stringifyToolArguments(circular)).toBe("{}");
  });
});

describe("ensureToolCallId", () => {
  test("keeps a non-empty id", () => {
    expect(ensureToolCallId("call_abc")).toBe("call_abc");
  });

  test("generates an id with the default prefix when missing or empty", () => {
    const generated = ensureToolCallId(undefined);
    expect(generated.startsWith("call_")).toBe(true);
    expect(generated.length).toBe("call_".length + 32);
    expect(generated).toMatch(/^call_[0-9a-f]{32}$/);
    const fromEmpty = ensureToolCallId("");
    expect(fromEmpty).toMatch(/^call_[0-9a-f]{32}$/);
    expect(fromEmpty).not.toBe(generated);
  });

  test("honours a custom prefix", () => {
    const generated = ensureToolCallId(undefined, "toolu_");
    expect(generated).toMatch(/^toolu_[0-9a-f]{32}$/);
  });
});

describe("sanitizeToolId", () => {
  test("keeps letters, digits, underscores and hyphens", () => {
    expect(sanitizeToolId("call_abc-123")).toBe("call_abc-123");
  });

  test("replaces invalid characters with underscores", () => {
    expect(sanitizeToolId("call.abc:1")).toBe("call_abc_1");
    expect(sanitizeToolId("a b/c")).toBe("a_b_c");
  });

  test("falls back to tool_call when nothing remains", () => {
    expect(sanitizeToolId("")).toBe("tool_call");
  });
});

describe("createToolIdMapper", () => {
  test("is stable for repeated ids", () => {
    const map = createToolIdMapper();
    expect(map("call_1")).toBe("call_1");
    expect(map("call_1")).toBe("call_1");
    expect(map("toolu.abc")).toBe("toolu_abc");
    expect(map("toolu.abc")).toBe("toolu_abc");
  });

  test("resolves collisions between distinct ids deterministically", () => {
    const map = createToolIdMapper();
    expect(map("a.b")).toBe("a_b");
    expect(map("a_b")).toBe("a_b_2");
    expect(map("a b")).toBe("a_b_3");
    expect(map("a.b")).toBe("a_b");
    expect(map("a_b")).toBe("a_b_2");
  });

  test("keeps separate mappers independent", () => {
    const first = createToolIdMapper();
    const second = createToolIdMapper();
    expect(first("a.b")).toBe("a_b");
    expect(second("a.b")).toBe("a_b");
  });
});

describe("toolResultAsObject", () => {
  test("passes JSON objects through", () => {
    expect(toolResultAsObject('{"temperature":21}')).toEqual({ temperature: 21 });
  });

  test("wraps non-object results in a result field", () => {
    expect(toolResultAsObject("sunny")).toEqual({ result: "sunny" });
    expect(toolResultAsObject("[1,2]")).toEqual({ result: "[1,2]" });
    expect(toolResultAsObject('"quoted"')).toEqual({ result: '"quoted"' });
    expect(toolResultAsObject("")).toEqual({ result: "" });
  });
});
