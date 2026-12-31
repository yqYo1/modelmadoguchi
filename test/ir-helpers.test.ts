import { describe, expect, test } from "bun:test";
import { toChatFinishReason, toResponsesStatus } from "../src/ir/finish";
import { collectSystemText, nonSystemMessages } from "../src/ir/messages";
import type { IRMessage } from "../src/ir/types";
import { mergeUsage, withTotal } from "../src/ir/usage";

const system = (text: string): IRMessage => ({ role: "system", content: [{ type: "text", text }] });
const user = (text: string): IRMessage => ({ role: "user", content: [{ type: "text", text }] });

describe("collectSystemText", () => {
  test("returns an empty string when there is no system text", () => {
    expect(collectSystemText(undefined, [])).toBe("");
    expect(collectSystemText(undefined, [user("hi")])).toBe("");
  });

  test("uses instructions alone", () => {
    expect(collectSystemText("be brief", [user("hi")])).toBe("be brief");
  });

  test("uses system messages alone and joins them with blank lines", () => {
    expect(collectSystemText(undefined, [system("one"), user("hi"), system("two")])).toBe(
      "one\n\ntwo",
    );
  });

  test("puts instructions before system messages", () => {
    const messages = [system("from message"), user("hi")];
    expect(collectSystemText("from instructions", messages)).toBe(
      "from instructions\n\nfrom message",
    );
  });

  test("concatenates text parts and skips empty system text", () => {
    const messages: IRMessage[] = [
      {
        role: "system",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
      system(""),
      system("c"),
    ];
    expect(collectSystemText(undefined, messages)).toBe("ab\n\nc");
  });

  test("ignores empty instructions", () => {
    expect(collectSystemText("", [system("only")])).toBe("only");
  });
});

describe("nonSystemMessages", () => {
  test("removes system messages while preserving order", () => {
    const assistant: IRMessage = { role: "assistant", content: [] };
    const messages = [system("a"), user("u1"), assistant, system("b")];
    expect(nonSystemMessages(messages).map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
  });

  test("does not mutate the input array", () => {
    const messages = [system("a"), user("u1")];
    const filtered = nonSystemMessages(messages);
    expect(filtered).toHaveLength(1);
    expect(messages).toHaveLength(2);
  });
});

describe("mergeUsage", () => {
  test("returns the patch when base is undefined", () => {
    expect(mergeUsage(undefined, { inputTokens: 1 })).toEqual({ inputTokens: 1 });
    expect(mergeUsage(undefined, undefined)).toBeUndefined();
  });

  test("returns base when patch is undefined", () => {
    const base = { inputTokens: 1 };
    expect(mergeUsage(base, undefined)).toBe(base);
  });

  test("prefers defined patch fields and keeps base fields", () => {
    const merged = mergeUsage(
      { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      { outputTokens: 7, reasoningTokens: 3 },
    );
    expect(merged).toEqual({
      inputTokens: 10,
      outputTokens: 7,
      totalTokens: 15,
      reasoningTokens: 3,
    });
  });

  test("handles every usage field", () => {
    const base = {
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      cachedInputTokens: 4,
      cacheWriteTokens: 5,
      reasoningTokens: 6,
    };
    expect(mergeUsage(base, {})).toEqual(base);
  });

  test("does not mutate either input", () => {
    const base = { inputTokens: 1 };
    const patch = { outputTokens: 2 };
    const merged = mergeUsage(base, patch);
    expect(merged).toEqual({ inputTokens: 1, outputTokens: 2 });
    expect(base).toEqual({ inputTokens: 1 });
    expect(patch).toEqual({ outputTokens: 2 });
  });
});

describe("withTotal", () => {
  test("returns undefined for undefined input", () => {
    expect(withTotal(undefined)).toBeUndefined();
  });

  test("keeps an existing total", () => {
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 99 };
    expect(withTotal(usage)).toBe(usage);
  });

  test("computes total from input and output", () => {
    const usage = { inputTokens: 10, outputTokens: 5 };
    expect(withTotal(usage)).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  test("leaves usage untouched when a side is missing", () => {
    expect(withTotal({ inputTokens: 10 })).toEqual({ inputTokens: 10 });
    expect(withTotal({ outputTokens: 5 })).toEqual({ outputTokens: 5 });
    expect(withTotal({})).toEqual({});
  });
});

describe("toChatFinishReason", () => {
  test("maps IR finish reasons to Chat finish reasons", () => {
    expect(toChatFinishReason("stop")).toBe("stop");
    expect(toChatFinishReason("length")).toBe("length");
    expect(toChatFinishReason("tool_calls")).toBe("tool_calls");
    expect(toChatFinishReason("content_filter")).toBe("content_filter");
    expect(toChatFinishReason("other")).toBe("stop");
  });
});

describe("toResponsesStatus", () => {
  test("maps length to incomplete max_output_tokens", () => {
    expect(toResponsesStatus("length")).toEqual({
      status: "incomplete",
      incompleteReason: "max_output_tokens",
    });
  });

  test("maps content_filter to incomplete content_filter", () => {
    expect(toResponsesStatus("content_filter")).toEqual({
      status: "incomplete",
      incompleteReason: "content_filter",
    });
  });

  test("maps everything else to completed", () => {
    expect(toResponsesStatus("stop")).toEqual({ status: "completed" });
    expect(toResponsesStatus("tool_calls")).toEqual({ status: "completed" });
    expect(toResponsesStatus("other")).toEqual({ status: "completed" });
  });
});
