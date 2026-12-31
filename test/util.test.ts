import { describe, expect, test } from "bun:test";
import { newId } from "../src/util/id";
import {
  getArray,
  getBoolean,
  getNumber,
  getRecord,
  getString,
  isNumber,
  isRecord,
  isString,
  parseJson,
  parseJsonObject,
  readStringArray,
  stringifyJson,
} from "../src/util/json";

describe("type guards", () => {
  test("isRecord accepts plain objects only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(1)).toBe(false);
  });

  test("isString accepts strings only", () => {
    expect(isString("x")).toBe(true);
    expect(isString("")).toBe(true);
    expect(isString(1)).toBe(false);
    expect(isString(null)).toBe(false);
  });

  test("isNumber rejects non-finite numbers", () => {
    expect(isNumber(0)).toBe(true);
    expect(isNumber(-1.5)).toBe(true);
    expect(isNumber(Number.NaN)).toBe(false);
    expect(isNumber(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isNumber("1")).toBe(false);
  });
});

describe("typed getters", () => {
  const record: Record<string, unknown> = {
    s: "text",
    n: 42,
    inf: Number.POSITIVE_INFINITY,
    b: false,
    a: [1, "x"],
    r: { nested: true },
    nul: null,
  };

  test("getString", () => {
    expect(getString(record, "s")).toBe("text");
    expect(getString(record, "n")).toBeUndefined();
    expect(getString(record, "missing")).toBeUndefined();
  });

  test("getNumber", () => {
    expect(getNumber(record, "n")).toBe(42);
    expect(getNumber(record, "inf")).toBeUndefined();
    expect(getNumber(record, "s")).toBeUndefined();
    expect(getNumber(record, "missing")).toBeUndefined();
  });

  test("getBoolean", () => {
    expect(getBoolean(record, "b")).toBe(false);
    expect(getBoolean(record, "s")).toBeUndefined();
    expect(getBoolean(record, "missing")).toBeUndefined();
  });

  test("getArray", () => {
    expect(getArray(record, "a")).toEqual([1, "x"]);
    expect(getArray(record, "r")).toBeUndefined();
    expect(getArray(record, "missing")).toBeUndefined();
  });

  test("getRecord", () => {
    expect(getRecord(record, "r")).toEqual({ nested: true });
    expect(getRecord(record, "a")).toBeUndefined();
    expect(getRecord(record, "nul")).toBeUndefined();
    expect(getRecord(record, "missing")).toBeUndefined();
  });
});

describe("JSON helpers", () => {
  test("parseJson returns undefined for invalid JSON", () => {
    expect(parseJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseJson("[1]")).toEqual([1]);
    expect(parseJson("not json")).toBeUndefined();
    expect(parseJson("")).toBeUndefined();
  });

  test("parseJsonObject only accepts objects", () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject("[1]")).toBeUndefined();
    expect(parseJsonObject('"x"')).toBeUndefined();
    expect(parseJsonObject("bad")).toBeUndefined();
  });

  test("stringifyJson serializes values and falls back to null", () => {
    expect(stringifyJson({ a: 1 })).toBe('{"a":1}');
    expect(stringifyJson([1, 2])).toBe("[1,2]");
    expect(stringifyJson("x")).toBe('"x"');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stringifyJson(circular)).toBe("null");
  });
});

describe("readStringArray", () => {
  test("accepts arrays of strings", () => {
    expect(readStringArray(["a", "b"])).toEqual(["a", "b"]);
    expect(readStringArray([])).toEqual([]);
  });

  test("rejects non-arrays and mixed arrays", () => {
    expect(readStringArray("a")).toBeUndefined();
    expect(readStringArray(["a", 1])).toBeUndefined();
    expect(readStringArray(null)).toBeUndefined();
  });
});

describe("newId", () => {
  test("prefixes a 32-hex-character identifier", () => {
    const id = newId("resp_");
    expect(id).toMatch(/^resp_[0-9a-f]{32}$/);
    expect(id.length).toBe("resp_".length + 32);
  });

  test("generates unique identifiers", () => {
    const ids = new Set(Array.from({ length: 20 }, () => newId("x_")));
    expect(ids.size).toBe(20);
  });
});
