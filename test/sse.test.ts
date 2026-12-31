import { describe, expect, test } from "bun:test";
import { formatSseData, parseSseStream, type SseEvent } from "../src/server/sse";
import { characterChunks, collectEvents, streamFromChunks } from "./helpers/streams";

async function parseAll(chunks: readonly (string | Uint8Array)[]): Promise<SseEvent[]> {
  return await collectEvents(parseSseStream(streamFromChunks(chunks)));
}

describe("parseSseStream basic frames", () => {
  test("parses a single data frame", async () => {
    expect(await parseAll(['data: {"a":1}\n\n'])).toEqual([{ data: '{"a":1}' }]);
  });

  test("parses named events with ids", async () => {
    const frames = ['event: response.created\nid: 7\ndata: {"type":"response.created"}\n\n'];
    expect(await parseAll(frames)).toEqual([
      { event: "response.created", id: "7", data: '{"type":"response.created"}' },
    ]);
  });

  test("joins multi-line data fields with newlines", async () => {
    expect(await parseAll(["data: line1\ndata: line2\ndata: line3\n\n"])).toEqual([
      { data: "line1\nline2\nline3" },
    ]);
  });

  test("ignores comments and unknown fields", async () => {
    const frames = [": keep-alive\nretry: 1000\ndata: hello\n\n: another comment\n"];
    expect(await parseAll(frames)).toEqual([{ data: "hello" }]);
  });

  test("handles CRLF line endings", async () => {
    expect(await parseAll(["data: one\r\n\r\ndata: two\r\n\r\n"])).toEqual([
      { data: "one" },
      { data: "two" },
    ]);
  });

  test("handles CRLF split across chunk boundaries", async () => {
    expect(await parseAll(["data: one\r", "\n\r", "\ndata: two\r\n\r\n"])).toEqual([
      { data: "one" },
      { data: "two" },
    ]);
  });
});

describe("parseSseStream chunking and edge cases", () => {
  test("handles events split across arbitrary chunk boundaries", async () => {
    const text =
      'event: response.output_text.delta\ndata: {"delta":"Hi"}\n\nevent: response.completed\ndata: {"ok":true}\n\n';
    expect(await parseAll(characterChunks(text))).toEqual([
      { event: "response.output_text.delta", data: '{"delta":"Hi"}' },
      { event: "response.completed", data: '{"ok":true}' },
    ]);
  });

  test("handles multiple events in one chunk", async () => {
    expect(await parseAll(["data: a\n\ndata: b\n\ndata: c\n\n"])).toEqual([
      { data: "a" },
      { data: "b" },
      { data: "c" },
    ]);
  });

  test("emits a final event without a trailing blank line", async () => {
    expect(await parseAll(["data: a\n\ndata: tail"])).toEqual([{ data: "a" }, { data: "tail" }]);
  });

  test("emits an event whose data line ends with a newline at EOF", async () => {
    expect(await parseAll(["data: a\n\ndata: tail\n"])).toEqual([{ data: "a" }, { data: "tail" }]);
  });

  test("does not leak the event name into the next event", async () => {
    expect(await parseAll(["event: first\ndata: 1\n\ndata: 2\n\n"])).toEqual([
      { event: "first", data: "1" },
      { data: "2" },
    ]);
  });

  test("drops an event name that has no data", async () => {
    expect(await parseAll(["event: empty\n\ndata: real\n\n"])).toEqual([{ data: "real" }]);
  });

  test("supports data fields without a colon and empty data", async () => {
    expect(await parseAll(["data\n\n"])).toEqual([{ data: "" }]);
    expect(await parseAll(["data:\n\n"])).toEqual([{ data: "" }]);
  });

  test("strips only one leading space after the colon", async () => {
    expect(await parseAll(["data:  two leading spaces\n\n"])).toEqual([
      { data: " two leading spaces" },
    ]);
  });

  test("returns no events for an empty or comment-only stream", async () => {
    expect(await parseAll([])).toEqual([]);
    expect(await parseAll([": only a comment\n\n"])).toEqual([]);
  });

  test("decodes multi-byte UTF-8 split across chunks", async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode("data: 日本語\n\n");
    const chunks: Uint8Array[] = [];
    for (const byte of bytes) chunks.push(new Uint8Array([byte]));
    expect(await parseAll(chunks)).toEqual([{ data: "日本語" }]);
  });
});

describe("formatSseData", () => {
  test("encodes a plain data frame", () => {
    expect(formatSseData("hello")).toBe("data: hello\n\n");
  });

  test("encodes named events", () => {
    expect(formatSseData('{"a":1}', "response.created")).toBe(
      'event: response.created\ndata: {"a":1}\n\n',
    );
  });

  test("splits multi-line payloads into multiple data lines", () => {
    expect(formatSseData("line1\nline2")).toBe("data: line1\ndata: line2\n\n");
    expect(formatSseData("a\nb", "custom")).toBe("event: custom\ndata: a\ndata: b\n\n");
  });

  test("handles empty payloads", () => {
    expect(formatSseData("")).toBe("data: \n\n");
  });

  test("round-trips through parseSseStream", async () => {
    const frame = formatSseData('{"type":"x"}', "response.completed");
    expect(await parseAll([frame])).toEqual([
      { event: "response.completed", data: '{"type":"x"}' },
    ]);
  });
});
