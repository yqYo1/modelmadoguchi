import { GatewayError } from "../../errors";
import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type { IRContentPart, IRResponse, IRToolCallPart } from "../../ir/types";
import { getArray, getNumber, getRecord, getString, isRecord } from "../../util/json";
import { openAIErrorMessage, parseOpenAIError } from "./errors";
import { mapChatFinishReason } from "./finish";
import { parseChatUsage } from "./usage";

function malformedResponse(detail: string): GatewayError {
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage(`Invalid chat completion response: ${detail}`),
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

function normalizeArguments(value: unknown): string {
  if (typeof value === "string") return value.length > 0 ? value : "{}";
  if (value === undefined || value === null) return "{}";
  return stringifyToolArguments(value);
}

function partsText(parts: readonly unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    const type = getString(part, "type");
    if (type === "text" || type === "output_text") {
      const text = getString(part, "text");
      if (text !== undefined) texts.push(text);
    } else if (type === "refusal") {
      const refusal = getString(part, "refusal") ?? getString(part, "text");
      if (refusal !== undefined) texts.push(refusal);
    }
  }
  return texts.join("");
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) text = partsText(content);
  if (text.length > 0) return text;
  return getString(message, "refusal") ?? "";
}

function messageReasoning(message: Record<string, unknown>): string {
  return getString(message, "reasoning_content") ?? getString(message, "reasoning") ?? "";
}

function parseToolCalls(value: unknown): IRToolCallPart[] {
  const calls: IRToolCallPart[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (!isRecord(entry)) continue;
    const fn = getRecord(entry, "function");
    if (fn === undefined) continue;
    const name = getString(fn, "name");
    if (name === undefined || name.length === 0) continue;
    calls.push({
      type: "tool_call",
      id: ensureToolCallId(getString(entry, "id"), "call_"),
      name,
      arguments: normalizeArguments(fn.arguments),
    });
  }
  return calls;
}

function pickChoice(choices: readonly unknown[]): Record<string, unknown> | undefined {
  let fallback: Record<string, unknown> | undefined;
  for (const raw of choices) {
    if (!isRecord(raw)) continue;
    if (getNumber(raw, "index") === 0) return raw;
    fallback ??= raw;
  }
  return fallback;
}

/** Parse a non-streaming OpenAI Chat Completions response into IR. */
export function parseChatResponse(json: unknown): IRResponse {
  if (!isRecord(json)) throw malformedResponse("body is not a JSON object");
  if (json.error !== undefined && json.error !== null) {
    throw parseOpenAIError(502, json, "");
  }
  const choices = getArray(json, "choices");
  if (choices === undefined) throw malformedResponse("missing choices array");
  const choice = pickChoice(choices);
  if (choice === undefined) throw malformedResponse("choices array is empty");
  const message = getRecord(choice, "message");
  if (message === undefined) throw malformedResponse("choices[0].message is missing");
  const content: IRContentPart[] = [];
  const reasoning = messageReasoning(message);
  if (reasoning.length > 0) content.push({ type: "reasoning", text: reasoning });
  const text = messageText(message);
  if (text.length > 0) content.push({ type: "text", text });
  const toolCalls = parseToolCalls(message.tool_calls);
  for (const call of toolCalls) content.push(call);
  const response: IRResponse = {
    content,
    finishReason: mapChatFinishReason(getString(choice, "finish_reason"), toolCalls.length > 0),
  };
  const id = getString(json, "id");
  if (id !== undefined) response.id = id;
  const model = getString(json, "model");
  if (model !== undefined) response.model = model;
  const usage = parseChatUsage(json.usage);
  if (usage !== undefined) response.usage = usage;
  return response;
}
