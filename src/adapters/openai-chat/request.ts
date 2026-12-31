import {
  isImagePart,
  isTextPart,
  resultText,
  textOf,
  toolCallParts,
  toolResultParts,
} from "../../ir/content";
import { ensureToolCallId } from "../../ir/tool";
import type {
  IRContentPart,
  IRImagePart,
  IRMessage,
  IRRequest,
  IRResponseFormat,
  IRTool,
  IRToolChoice,
} from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import type { UpstreamRequest } from "../types";
import { buildOpenAIHeaders, openAIEndpoint } from "./http";

function normalizeArguments(argumentsText: string): string {
  return argumentsText.length > 0 ? argumentsText : "{}";
}

function buildChatTool(tool: IRTool): Record<string, unknown> {
  const fn: Record<string, unknown> = { name: tool.name };
  if (tool.description !== undefined) fn.description = tool.description;
  if (tool.parameters !== undefined) fn.parameters = tool.parameters;
  if (tool.strict !== undefined) fn.strict = tool.strict;
  return { type: "function", function: fn };
}

function buildChatToolChoice(choice: IRToolChoice | undefined): unknown {
  if (choice === undefined) return undefined;
  switch (choice.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "required":
      return "required";
    case "tool":
      return { type: "function", function: { name: choice.name } };
  }
}

function buildChatResponseFormat(format: IRResponseFormat | undefined): unknown {
  if (format === undefined) return undefined;
  if (format.type === "text") return { type: "text" };
  if (format.type === "json_object") return { type: "json_object" };
  const jsonSchema: Record<string, unknown> = {
    name: format.name !== undefined && format.name.length > 0 ? format.name : "response",
  };
  if (format.description !== undefined) jsonSchema.description = format.description;
  if (format.schema !== undefined) jsonSchema.schema = format.schema;
  if (format.strict !== undefined) jsonSchema.strict = format.strict;
  return { type: "json_schema", json_schema: jsonSchema };
}

function buildChatImagePart(part: IRImagePart): Record<string, unknown> {
  const imageUrl: Record<string, unknown> = { url: part.url };
  if (part.detail !== undefined && part.detail.length > 0) imageUrl.detail = part.detail;
  return { type: "image_url", image_url: imageUrl };
}

function buildUserContent(parts: readonly IRContentPart[]): string | Record<string, unknown>[] {
  if (!parts.some(isImagePart)) return textOf(parts);
  const content: Record<string, unknown>[] = [];
  for (const part of parts) {
    if (isTextPart(part)) content.push({ type: "text", text: part.text });
    else if (isImagePart(part)) content.push(buildChatImagePart(part));
  }
  return content;
}

function buildAssistantMessage(parts: readonly IRContentPart[]): Record<string, unknown> {
  const text = textOf(parts);
  const toolCalls = toolCallParts(parts).map((call) => ({
    id: ensureToolCallId(call.id, "call_"),
    type: "function",
    function: { name: call.name, arguments: normalizeArguments(call.arguments) },
  }));
  const message: Record<string, unknown> = { role: "assistant" };
  if (text.length > 0) message.content = text;
  else message.content = toolCalls.length > 0 ? null : "";
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return message;
}

function appendToolMessages(out: Record<string, unknown>[], parts: readonly IRContentPart[]): void {
  for (const part of toolResultParts(parts)) {
    out.push({ role: "tool", tool_call_id: part.toolCallId, content: resultText(part.content) });
  }
}

function appendChatMessage(out: Record<string, unknown>[], message: IRMessage): void {
  switch (message.role) {
    case "system":
      out.push({ role: "system", content: textOf(message.content) });
      break;
    case "user":
      out.push({ role: "user", content: buildUserContent(message.content) });
      break;
    case "assistant":
      out.push(buildAssistantMessage(message.content));
      break;
    case "tool":
      appendToolMessages(out, message.content);
      break;
  }
}

function buildChatMessages(request: IRRequest): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  if (request.instructions !== undefined && request.instructions.length > 0) {
    messages.push({ role: "system", content: request.instructions });
  }
  for (const message of request.messages) appendChatMessage(messages, message);
  return messages;
}

function buildChatPayload(
  target: ResolvedTarget,
  request: IRRequest,
  stream: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: request.model,
    messages: buildChatMessages(request),
    stream,
  };
  if (stream) payload.stream_options = { include_usage: true };
  if (request.tools !== undefined && request.tools.length > 0) {
    payload.tools = request.tools.map(buildChatTool);
  }
  const toolChoice = buildChatToolChoice(request.toolChoice);
  if (toolChoice !== undefined) payload.tool_choice = toolChoice;
  if (request.maxTokens !== undefined) payload[target.provider.maxTokensField] = request.maxTokens;
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  if (request.topP !== undefined) payload.top_p = request.topP;
  if (request.stop !== undefined && request.stop.length > 0) payload.stop = request.stop;
  const responseFormat = buildChatResponseFormat(request.responseFormat);
  if (responseFormat !== undefined) payload.response_format = responseFormat;
  const effort = request.reasoning?.effort;
  if (effort !== undefined && effort.length > 0) payload.reasoning_effort = effort;
  if (request.parallelToolCalls !== undefined) {
    payload.parallel_tool_calls = request.parallelToolCalls;
  }
  return payload;
}

/** Build an OpenAI Chat Completions request (`POST {baseUrl}/chat/completions`). */
export function buildChatRequest(
  target: ResolvedTarget,
  request: IRRequest,
  options: { stream: boolean },
): UpstreamRequest {
  return {
    url: openAIEndpoint(target.provider.baseUrl, "/chat/completions"),
    headers: buildOpenAIHeaders(target, options.stream),
    body: JSON.stringify(buildChatPayload(target, request, options.stream)),
  };
}
