import { describe, expect, test } from "bun:test";
import { parseResponsesRequest } from "../src/downstream/responses/request";
import { GatewayError } from "../src/errors";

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

function responsesBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: "test-model", input: "hello", ...extra };
}

describe("parseResponsesRequest input items", () => {
  test("parses a string input with defaults", () => {
    const parsed = parseResponsesRequest(responsesBody());
    expect(parsed.request).toEqual({
      model: "test-model",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    });
    expect(parsed.stream).toBe(false);
    expect(parsed.store).toBe(true);
    expect(parsed.previousResponseId).toBeUndefined();
  });

  test("maps message roles and content parts", () => {
    const parsed = parseResponsesRequest({
      model: "m",
      input: [
        { role: "system", content: "sys" },
        { role: "developer", content: [{ type: "input_text", text: "dev" }] },
        {
          role: "user",
          content: [
            { type: "input_text", text: "look" },
            { type: "input_image", image_url: "https://example.com/a.png", detail: "low" },
          ],
        },
        { role: "assistant", content: [{ type: "output_text", text: "seen" }] },
        { role: "assistant", content: [{ type: "refusal", refusal: "nope" }] },
      ],
    });
    expect(parsed.request.messages).toEqual([
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "system", content: [{ type: "text", text: "dev" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", url: "https://example.com/a.png", detail: "low" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "seen" },
          { type: "text", text: "nope" },
        ],
      },
    ]);
  });
});

describe("parseResponsesRequest tool and reasoning items", () => {
  test("maps function_call and function_call_output items", () => {
    const parsed = parseResponsesRequest({
      model: "m",
      input: [
        { role: "user", content: "weather?" },
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Tokyo"}',
        },
        { type: "function_call_output", call_id: "call_1", output: "sunny" },
      ],
    });
    expect(parsed.request.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "weather?" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "call_1", content: [{ type: "text", text: "sunny" }] },
        ],
      },
    ]);
  });

  test("maps reasoning items and keeps opaque state", () => {
    const parsed = parseResponsesRequest({
      model: "m",
      input: [
        { role: "user", content: "why?" },
        {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "thinking" }],
          encrypted_content: "enc",
        },
      ],
    });
    expect(parsed.request.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "why?" }] },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "thinking",
            opaque: { openaiResponses: { itemId: "rs_1", encryptedContent: "enc" } },
          },
        ],
      },
    ]);
  });

  test("merges reasoning and function_call into one assistant message", () => {
    const parsed = parseResponsesRequest({
      model: "m",
      input: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "why" }] },
        { type: "function_call", call_id: "call_1", name: "f", arguments: "{}" },
      ],
    });
    expect(parsed.request.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "why" },
          { type: "tool_call", id: "call_1", name: "f", arguments: "{}" },
        ],
      },
    ]);
  });
});

describe("parseResponsesRequest reasoning normalization", () => {
  test("drops empty reasoning items and stringifies object arguments", () => {
    const parsed = parseResponsesRequest({
      model: "m",
      input: [
        { type: "reasoning", summary: [] },
        { type: "function_call", call_id: "call_1", name: "f", arguments: { a: 1 } },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [{ type: "input_text", text: "ok" }],
        },
      ],
    });
    expect(parsed.request.messages).toEqual([
      {
        role: "assistant",
        content: [{ type: "tool_call", id: "call_1", name: "f", arguments: '{"a":1}' }],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "call_1", content: [{ type: "text", text: "ok" }] },
        ],
      },
    ]);
  });
});

describe("parseResponsesRequest input validation", () => {
  test("rejects unsupported input item types", () => {
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ input: [{ type: "item_reference", id: "x" }] })),
      ).message,
    ).toContain("Unsupported input item type: item_reference");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ input: [{ type: "web_search_call" }] })),
      ).message,
    ).toContain("Unsupported input item type: web_search_call");
  });

  test("rejects unsupported content parts", () => {
    const inputFile = {
      role: "user",
      content: [{ type: "input_file", file_id: "f1" }],
    };
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ input: [inputFile] }))).message,
    ).toContain("input_file content parts are not supported");
    const fileIdImage = {
      role: "user",
      content: [{ type: "input_image", file_id: "f1" }],
    };
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ input: [fileIdImage] })))
        .message,
    ).toContain("input_image with file_id is not supported");
    const unknownPart = { role: "user", content: [{ type: "input_video" }] };
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ input: [unknownPart] })))
        .message,
    ).toContain("Unsupported content part type");
  });

  test("requires fields on function items and message roles", () => {
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ input: [{ type: "function_call", call_id: "c" }] })),
      ).message,
    ).toContain("input[0].name");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(
          responsesBody({ input: [{ type: "function_call_output", output: "x" }] }),
        ),
      ).message,
    ).toContain("input[0].call_id");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ input: [{ role: "wizard", content: "x" }] })),
      ).message,
    ).toContain("input[0].role must be one of");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ input: [5] }))).message,
    ).toContain("input[0] must be an object");
  });
});

describe("parseResponsesRequest instructions", () => {
  test("maps string and message-array instructions", () => {
    expect(
      parseResponsesRequest(responsesBody({ instructions: "be brief" })).request.instructions,
    ).toBe("be brief");
    const array = parseResponsesRequest(
      responsesBody({
        instructions: [
          { role: "system", content: "one" },
          { role: "developer", content: [{ type: "input_text", text: "two" }] },
        ],
      }),
    );
    expect(array.request.instructions).toBe("one\n\ntwo");
  });

  test("omits empty instructions", () => {
    expect(
      parseResponsesRequest(responsesBody({ instructions: "" })).request.instructions,
    ).toBeUndefined();
    expect(
      parseResponsesRequest(responsesBody({ instructions: [] })).request.instructions,
    ).toBeUndefined();
  });

  test("rejects malformed instructions", () => {
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ instructions: 5 }))).message,
    ).toContain("instructions must be a string or an array");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ instructions: [{ role: "user", content: "x" }] })),
      ).message,
    ).toContain('instructions[0].role must be "system" or "developer"');
  });
});

describe("parseResponsesRequest tools", () => {
  test("maps flat function tools", () => {
    const parsed = parseResponsesRequest(
      responsesBody({
        tools: [
          {
            type: "function",
            name: "get_weather",
            description: "Get weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
            strict: true,
          },
        ],
      }),
    );
    expect(parsed.request.tools).toEqual([
      {
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
        strict: true,
      },
    ]);
  });

  test("rejects built-in and malformed tools", () => {
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ tools: [{ type: "web_search" }] })),
      ).message,
    ).toContain("Unsupported tool type: web_search");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ tools: [{ type: "file_search" }] })),
      ).message,
    ).toContain("Unsupported tool type: file_search");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ tools: [{ type: "function" }] })),
      ).message,
    ).toContain("tools[0].name");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ tools: "x" }))).message,
    ).toContain("tools must be an array");
  });

  test("drops an empty tools array", () => {
    expect(parseResponsesRequest(responsesBody({ tools: [] })).request.tools).toBeUndefined();
  });
});

describe("parseResponsesRequest tool_choice", () => {
  test("maps tool_choice variants", () => {
    for (const [input, expected] of [
      ["auto", { type: "auto" }],
      ["none", { type: "none" }],
      ["required", { type: "required" }],
    ] as const) {
      expect(
        parseResponsesRequest(responsesBody({ tool_choice: input })).request.toolChoice,
      ).toEqual(expected);
    }
    expect(
      parseResponsesRequest(responsesBody({ tool_choice: { type: "function", name: "f" } })).request
        .toolChoice,
    ).toEqual({ type: "tool", name: "f" });
    expect(
      parseResponsesRequest(
        responsesBody({ tool_choice: { type: "function", function: { name: "f" } } }),
      ).request.toolChoice,
    ).toEqual({ type: "tool", name: "f" });
  });

  test("rejects unsupported tool_choice values", () => {
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ tool_choice: "any" }))).message,
    ).toContain("Unsupported tool_choice: any");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ tool_choice: { type: "web_search" } })),
      ).message,
    ).toContain("Unsupported tool_choice type");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ tool_choice: { type: "function" } })),
      ).message,
    ).toContain("tool_choice function name is required");
  });
});

describe("parseResponsesRequest token and sampling options", () => {
  test("maps token limits and sampling parameters", () => {
    const parsed = parseResponsesRequest(
      responsesBody({
        max_output_tokens: 100,
        temperature: 0.5,
        top_p: 0.9,
        parallel_tool_calls: false,
      }),
    );
    expect(parsed.request.maxTokens).toBe(100);
    expect(parsed.request.temperature).toBe(0.5);
    expect(parsed.request.topP).toBe(0.9);
    expect(parsed.request.parallelToolCalls).toBe(false);
  });

  test("rejects invalid token limits and sampling parameters", () => {
    for (const value of [0, -1, 1.5, "100"]) {
      expect(
        expectBadRequest(() => parseResponsesRequest(responsesBody({ max_output_tokens: value })))
          .message,
      ).toBe("max_output_tokens must be a positive integer");
    }
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ temperature: "hot" }))).message,
    ).toBe("temperature must be a number");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ top_p: "high" }))).message,
    ).toBe("top_p must be a number");
  });
});

describe("parseResponsesRequest text format and reasoning", () => {
  test("maps text.format variants", () => {
    expect(
      parseResponsesRequest(responsesBody({ text: { format: { type: "text" } } })).request
        .responseFormat,
    ).toEqual({ type: "text" });
    expect(
      parseResponsesRequest(responsesBody({ text: { format: { type: "json_object" } } })).request
        .responseFormat,
    ).toEqual({ type: "json_object" });
    const schema = parseResponsesRequest(
      responsesBody({
        text: {
          format: {
            type: "json_schema",
            name: "answer",
            description: "desc",
            schema: { type: "object" },
            strict: true,
          },
        },
      }),
    );
    expect(schema.request.responseFormat).toEqual({
      type: "json_schema",
      name: "answer",
      description: "desc",
      schema: { type: "object" },
      strict: true,
    });
    expect(
      parseResponsesRequest(responsesBody({ text: {} })).request.responseFormat,
    ).toBeUndefined();
  });

  test("rejects malformed text.format values", () => {
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ text: "x" }))).message,
    ).toBe("text must be an object");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ text: { format: "x" } })))
        .message,
    ).toBe("text.format must be an object");
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ text: { format: { type: "grammar" } } })),
      ).message,
    ).toContain("Unsupported text.format type: grammar");
  });
});

describe("parseResponsesRequest reasoning options", () => {
  test("maps reasoning configuration", () => {
    expect(
      parseResponsesRequest(responsesBody({ reasoning: { effort: "high", summary: "auto" } }))
        .request.reasoning,
    ).toEqual({ effort: "high", summary: "auto" });
    expect(
      parseResponsesRequest(responsesBody({ reasoning: { generate_summary: "concise" } })).request
        .reasoning,
    ).toEqual({ summary: "concise" });
    expect(
      parseResponsesRequest(responsesBody({ reasoning: {} })).request.reasoning,
    ).toBeUndefined();
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ reasoning: "high" }))).message,
    ).toBe("reasoning must be an object");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ reasoning: { effort: 1 } })))
        .message,
    ).toBe("reasoning.effort must be a string");
  });
});

describe("parseResponsesRequest response state options", () => {
  test("maps stream, store and previous_response_id", () => {
    const parsed = parseResponsesRequest(
      responsesBody({ stream: true, store: false, previous_response_id: "resp_prev" }),
    );
    expect(parsed.stream).toBe(true);
    expect(parsed.store).toBe(false);
    expect(parsed.previousResponseId).toBe("resp_prev");
    expect(parseResponsesRequest(responsesBody({ stream: false })).stream).toBe(false);
  });

  test("rejects invalid previous_response_id values", () => {
    for (const value of ["", "  ", 5]) {
      expect(
        expectBadRequest(() =>
          parseResponsesRequest(responsesBody({ previous_response_id: value })),
        ).message,
      ).toContain("previous_response_id");
    }
  });

  test("rejects conversation and background options", () => {
    expect(
      expectBadRequest(() =>
        parseResponsesRequest(responsesBody({ conversation: { id: "conv_1" } })),
      ).message,
    ).toContain("conversation is not supported");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ background: true }))).message,
    ).toContain("background mode is not supported");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ background: "yes" }))).message,
    ).toContain("background must be a boolean");
    expect(parseResponsesRequest(responsesBody({ background: false })).request.model).toBe(
      "test-model",
    );
  });
});

describe("parseResponsesRequest invalid bodies", () => {
  test("rejects non-object bodies and missing model or input", () => {
    expect(expectBadRequest(() => parseResponsesRequest(null)).message).toBe(
      "Request body must be a JSON object",
    );
    expect(expectBadRequest(() => parseResponsesRequest({ input: "hi" })).message).toContain(
      "model is required",
    );
    expect(
      expectBadRequest(() => parseResponsesRequest({ model: " ", input: "hi" })).message,
    ).toContain("model is required");
    expect(expectBadRequest(() => parseResponsesRequest({ model: "m" })).message).toBe(
      "input must be a string or an array of items",
    );
    expect(expectBadRequest(() => parseResponsesRequest({ model: "m", input: 5 })).message).toBe(
      "input must be a string or an array of items",
    );
  });

  test("rejects malformed stream and store values", () => {
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ stream: "yes" }))).message,
    ).toBe("stream must be a boolean");
    expect(
      expectBadRequest(() => parseResponsesRequest(responsesBody({ store: "no" }))).message,
    ).toBe("store must be a boolean");
  });
});
