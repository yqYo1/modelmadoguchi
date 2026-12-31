import type { Hono } from "hono";
import { createApp } from "../../src/app";
import { type Config, parseConfig } from "../../src/config/schema";
import { parseSseStream, type SseEvent } from "../../src/server/sse";
import { isRecord, parseJsonObject } from "../../src/util/json";
import { collectEvents } from "./streams";
import {
  jsonResponse,
  type MockHandler,
  type MockServer,
  sseFrame,
  sseResponse,
  startMockServer,
} from "./mock-upstream";

export const DOWNSTREAM_KEY = "test-downstream-key";
export const FIXED_NOW_MS = 1_700_000_000_000;
export const FIXED_CREATED = 1_700_000_000;
export const UPSTREAM_TEXT = "Hello from upstream";

export const PROVIDER_ENV: Readonly<Record<string, string>> = {
  OA_KEY: "sk-openai",
  ANTHROPIC_KEY: "sk-anthropic",
  GOOGLE_KEY: "goog-key",
};

export type UpstreamKind = "openai-chat" | "openai-responses" | "anthropic" | "google";

export const UPSTREAM_KINDS: readonly UpstreamKind[] = [
  "openai-chat",
  "openai-responses",
  "anthropic",
  "google",
];

export const ALIASES: Readonly<Record<UpstreamKind, string>> = {
  "openai-chat": "chat-alias",
  "openai-responses": "resp-alias",
  anthropic: "claude-alias",
  google: "gemini-alias",
};

export const UPSTREAM_MODELS: Readonly<Record<UpstreamKind, string>> = {
  "openai-chat": "gpt-up",
  "openai-responses": "gpt-up",
  anthropic: "claude-up",
  google: "gemini-up",
};

export const EXPECTED_TOOL_CALL_IDS: Readonly<Record<UpstreamKind, string>> = {
  "openai-chat": "call_1",
  "openai-responses": "call_1",
  anthropic: "toolu_1",
  google: "call_1",
};

export const EXPECTED_CHAT_USAGE = {
  prompt_tokens: 10,
  completion_tokens: 5,
  total_tokens: 15,
};

export const EXPECTED_RESPONSES_USAGE = {
  input_tokens: 10,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: 5,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 15,
};

export interface E2E {
  mock: MockServer;
  app: Hono;
  config: Config;
}

const running: MockServer[] = [];

export function stopE2E(): void {
  for (const mock of running.splice(0)) mock.stop();
}

export function buildE2EConfig(
  baseUrl: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Config {
  const result = parseConfig(
    {
      auth: { api_keys: [DOWNSTREAM_KEY] },
      providers: {
        "oa-chat": { kind: "openai-chat", base_url: `${baseUrl}/openai/v1`, api_key_env: "OA_KEY" },
        "oa-resp": {
          kind: "openai-responses",
          base_url: `${baseUrl}/openai/v1`,
          api_key_env: "OA_KEY",
        },
        claude: {
          kind: "anthropic",
          base_url: `${baseUrl}/anthropic`,
          api_key_env: "ANTHROPIC_KEY",
        },
        gemini: { kind: "google", base_url: `${baseUrl}/google/v1beta`, api_key_env: "GOOGLE_KEY" },
      },
      models: {
        "chat-alias": { target: "oa-chat/gpt-up" },
        "resp-alias": { target: "oa-resp/gpt-up" },
        "claude-alias": { target: "claude/claude-up" },
        "gemini-alias": { target: "gemini/gemini-up" },
        "embed-alias": { target: "oa-chat/text-embedding-3-small" },
        "gemini-embed-alias": { target: "gemini/gemini-embed" },
      },
    },
    { env },
  );
  return result.config;
}

export interface E2EOptions {
  env?: Readonly<Record<string, string | undefined>>;
  configEnv?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
}

export function startE2E(handler: MockHandler, options: E2EOptions = {}): E2E {
  const mock = startMockServer(handler);
  running.push(mock);
  const config = buildE2EConfig(mock.url, options.configEnv ?? {});
  const app = createApp({
    config,
    env: options.env ?? PROVIDER_ENV,
    now: options.now ?? (() => FIXED_NOW_MS),
  });
  return { mock, app, config };
}

export interface PostOptions {
  auth?: string | null;
  headers?: Record<string, string>;
}

export async function apiPost(
  app: Hono,
  path: string,
  body: unknown,
  options: PostOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.headers ?? {}),
  };
  const auth = options.auth === undefined ? `Bearer ${DOWNSTREAM_KEY}` : options.auth;
  if (auth !== null) headers.authorization = auth;
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  return await app.request(`http://localhost${path}`, { method: "POST", headers, body: rawBody });
}

export async function apiGet(
  app: Hono,
  path: string,
  auth: string | null = `Bearer ${DOWNSTREAM_KEY}`,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (auth !== null) headers.authorization = auth;
  return await app.request(`http://localhost${path}`, { method: "GET", headers });
}

export async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) throw new Error("response body is not a JSON object");
  return parsed;
}

export async function sseEvents(response: Response): Promise<SseEvent[]> {
  if (response.body === null) return [];
  return await collectEvents(parseSseStream(response.body));
}

export interface ParsedFrame {
  event: string | undefined;
  payload: Record<string, unknown>;
}

export function parseEventData(events: readonly SseEvent[]): ParsedFrame[] {
  const frames: ParsedFrame[] = [];
  for (const sseEvent of events) {
    if (sseEvent.data === "[DONE]") continue;
    const payload = parseJsonObject(sseEvent.data);
    if (payload === undefined) throw new Error(`SSE data is not JSON: ${sseEvent.data}`);
    frames.push({ event: sseEvent.event, payload });
  }
  return frames;
}

export function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected an object");
  return value;
}

export function expectedUpstreamPath(kind: UpstreamKind, stream: boolean): string {
  switch (kind) {
    case "openai-chat":
      return "/openai/v1/chat/completions";
    case "openai-responses":
      return "/openai/v1/responses";
    case "anthropic":
      return "/anthropic/messages";
    case "google":
      return stream
        ? "/google/v1beta/models/gemini-up:streamGenerateContent"
        : "/google/v1beta/models/gemini-up:generateContent";
  }
}

export interface AuthExpectation {
  header: string;
  value: string;
}

export function expectedUpstreamAuth(kind: UpstreamKind): AuthExpectation {
  switch (kind) {
    case "openai-chat":
    case "openai-responses":
      return { header: "authorization", value: "Bearer sk-openai" };
    case "anthropic":
      return { header: "x-api-key", value: "sk-anthropic" };
    case "google":
      return { header: "x-goog-api-key", value: "goog-key" };
  }
}

export function eventFrame(name: string, payload: Record<string, unknown>): string {
  return sseFrame(JSON.stringify({ type: name, ...payload }), name);
}

function responsesOutput(text: string): Record<string, unknown>[] {
  return [
    {
      id: "msg_up",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text }],
    },
  ];
}

function responsesUsage(): Record<string, unknown> {
  return { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
}

/** Build a successful upstream response for the given provider kind. */
export function fixtureFor(
  kind: UpstreamKind,
  stream: boolean,
  text: string = UPSTREAM_TEXT,
): Response {
  switch (kind) {
    case "openai-chat":
      return stream ? openAIChatStream(text) : openAIChatJson(text);
    case "openai-responses":
      return stream ? openAIResponsesStream(text) : openAIResponsesJson(text);
    case "anthropic":
      return stream ? anthropicStream(text) : anthropicJson(text);
    case "google":
      return stream ? googleStream(text) : googleJson(text);
  }
}

function openAIChatJson(text: string): Response {
  return jsonResponse({
    id: "chatcmpl-up",
    object: "chat.completion",
    created: 1,
    model: "gpt-up",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function openAIChatStream(text: string): Response {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
    sseFrame(
      JSON.stringify({
        id: "chatcmpl-up",
        model: "gpt-up",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      }),
    );
  return sseResponse([
    chunk({ role: "assistant" }, null),
    chunk({ content: text }, null),
    chunk({}, "stop"),
    sseFrame(
      JSON.stringify({
        id: "chatcmpl-up",
        model: "gpt-up",
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    ),
    sseFrame("[DONE]"),
  ]);
}

function openAIResponsesJson(text: string): Response {
  return jsonResponse({
    id: "resp_up",
    object: "response",
    status: "completed",
    model: "gpt-up",
    output: responsesOutput(text),
    usage: responsesUsage(),
  });
}

export function openAIResponsesStream(text: string): Response {
  return sseResponse([
    eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
    eventFrame("response.output_text.delta", { delta: text }),
    eventFrame("response.completed", {
      response: {
        id: "resp_up",
        model: "gpt-up",
        status: "completed",
        output: responsesOutput(text),
        usage: responsesUsage(),
      },
    }),
  ]);
}

function anthropicJson(text: string): Response {
  return jsonResponse({
    id: "msg_up",
    type: "message",
    role: "assistant",
    model: "claude-up",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

function anthropicStream(text: string): Response {
  return sseResponse([
    eventFrame("message_start", {
      message: { id: "msg_up", model: "claude-up", usage: { input_tokens: 10, output_tokens: 0 } },
    }),
    eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    eventFrame("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
    eventFrame("content_block_stop", { index: 0 }),
    eventFrame("message_delta", {
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 5 },
    }),
    eventFrame("message_stop", {}),
  ]);
}

function googleJson(text: string): Response {
  return jsonResponse({
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    modelVersion: "gemini-up",
    responseId: "resp_g",
  });
}

function googleStream(text: string): Response {
  return sseResponse([
    sseFrame(
      JSON.stringify({
        responseId: "resp_g",
        modelVersion: "gemini-up",
        candidates: [
          {
            index: 0,
            content: { role: "model", parts: [{ text }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }),
    ),
  ]);
}

/** Build a successful upstream tool-call response for the given provider kind. */
export function toolCallFixture(kind: UpstreamKind): Response {
  const args = '{"city":"Tokyo"}';
  switch (kind) {
    case "openai-chat":
      return jsonResponse({
        id: "chatcmpl-up",
        model: "gpt-up",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "get_weather", arguments: args },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      });
    case "openai-responses":
      return jsonResponse({
        id: "resp_up",
        object: "response",
        status: "completed",
        model: "gpt-up",
        output: [
          {
            id: "fc_up",
            type: "function_call",
            call_id: "call_1",
            name: "get_weather",
            arguments: args,
          },
        ],
      });
    case "anthropic":
      return jsonResponse({
        id: "msg_up",
        type: "message",
        role: "assistant",
        model: "claude-up",
        content: [
          { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Tokyo" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    case "google":
      return jsonResponse({
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "call_1", name: "get_weather", args: { city: "Tokyo" } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        modelVersion: "gemini-up",
        responseId: "resp_g",
      });
  }
}

export interface UpstreamErrorSpec {
  status: number;
  body: unknown;
  expected: { status: number; type: string; code: string | null; message: string };
}

export const ERROR_SPECS: Readonly<Record<UpstreamKind, UpstreamErrorSpec>> = {
  "openai-chat": {
    status: 429,
    body: {
      error: {
        message: "slow down",
        type: "rate_limit_error",
        param: null,
        code: "rate_limit_exceeded",
      },
    },
    expected: {
      status: 429,
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: "[openai] slow down",
    },
  },
  "openai-responses": {
    status: 401,
    body: { error: { message: "bad key", type: "authentication_error", code: null } },
    expected: {
      status: 401,
      type: "authentication_error",
      code: null,
      message: "[openai] bad key",
    },
  },
  anthropic: {
    status: 529,
    body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    expected: {
      status: 503,
      type: "server_error",
      code: null,
      message: "[anthropic] Overloaded",
    },
  },
  google: {
    status: 429,
    body: { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } },
    expected: {
      status: 429,
      type: "rate_limit_error",
      code: "RESOURCE_EXHAUSTED",
      message: "[google] quota",
    },
  },
};

/** Extract the assistant text from a raw Responses response object. */
export function outputItems(payload: Record<string, unknown>): Record<string, unknown>[] {
  const output = payload.output;
  if (!Array.isArray(output)) return [];
  const items: Record<string, unknown>[] = [];
  for (const item of output) {
    if (isRecord(item)) items.push(item);
  }
  return items;
}

export function outputText(payload: Record<string, unknown>): string {
  const texts: string[] = [];
  for (const item of outputItems(payload)) {
    if (item.type !== "message") continue;
    const content = item.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!isRecord(part) || part.type !== "output_text") continue;
      if (typeof part.text === "string") texts.push(part.text);
    }
  }
  return texts.join("");
}

/** Extract the text content delta from a downstream Chat stream chunk. */
export function chatChunkContent(payload: Record<string, unknown>): string {
  const choices = payload.choices;
  if (!Array.isArray(choices)) return "";
  const choice = choices[0];
  if (!isRecord(choice)) return "";
  const delta = choice.delta;
  if (!isRecord(delta)) return "";
  return typeof delta.content === "string" ? delta.content : "";
}

export function chatChunkFinish(payload: Record<string, unknown>): unknown {
  const choices = payload.choices;
  if (!Array.isArray(choices)) return null;
  const choice = choices[0];
  if (!isRecord(choice)) return null;
  return choice.finish_reason;
}

/** Handler that dispatches on the upstream path for multi-provider tests. */
export function routingHandler(routes: Readonly<Record<string, () => Response>>): MockHandler {
  return (request) => {
    const handler = routes[request.path];
    if (handler === undefined)
      return jsonResponse({ error: { message: `unexpected path ${request.path}` } }, 404);
    return handler();
  };
}
