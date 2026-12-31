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
  IRResultContentPart,
  IRTool,
  IRToolChoice,
} from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import type { UpstreamRequest } from "../types";
import { buildOpenAIHeaders, openAIEndpoint } from "./http";

function normalizeArguments(argumentsText: string): string {
  return argumentsText.length > 0 ? argumentsText : "{}";
}

function buildInputImage(part: IRImagePart): Record<string, unknown> {
  const image: Record<string, unknown> = { type: "input_image", image_url: part.url };
  if (part.detail !== undefined && part.detail.length > 0) image.detail = part.detail;
  return image;
}

function buildUserContent(parts: readonly IRContentPart[]): string | Record<string, unknown>[] {
  if (!parts.some(isImagePart)) return textOf(parts);
  const content: Record<string, unknown>[] = [];
  for (const part of parts) {
    if (isTextPart(part)) content.push({ type: "input_text", text: part.text });
    else if (isImagePart(part)) content.push(buildInputImage(part));
  }
  return content;
}

function buildToolResultOutput(
  content: readonly IRResultContentPart[],
): string | Record<string, unknown>[] {
  if (!content.some(isImagePart)) return resultText(content);
  const parts: Record<string, unknown>[] = [];
  for (const part of content) {
    if (isTextPart(part)) parts.push({ type: "input_text", text: part.text });
    else if (isImagePart(part)) parts.push(buildInputImage(part));
  }
  return parts;
}

function appendAssistantItems(
  items: Record<string, unknown>[],
  parts: readonly IRContentPart[],
): void {
  const text = textOf(parts);
  if (text.length > 0) items.push({ role: "assistant", content: text });
  for (const call of toolCallParts(parts)) {
    items.push({
      type: "function_call",
      call_id: ensureToolCallId(call.id, "call_"),
      name: call.name,
      arguments: normalizeArguments(call.arguments),
    });
  }
}

function appendToolResultItems(
  items: Record<string, unknown>[],
  parts: readonly IRContentPart[],
): void {
  for (const part of toolResultParts(parts)) {
    items.push({
      type: "function_call_output",
      call_id: part.toolCallId,
      output: buildToolResultOutput(part.content),
    });
  }
}

function appendResponsesItems(items: Record<string, unknown>[], message: IRMessage): void {
  switch (message.role) {
    case "system":
      items.push({ role: "system", content: textOf(message.content) });
      break;
    case "user":
      items.push({ role: "user", content: buildUserContent(message.content) });
      break;
    case "assistant":
      appendAssistantItems(items, message.content);
      break;
    case "tool":
      appendToolResultItems(items, message.content);
      break;
  }
}

function buildResponsesInput(messages: readonly IRMessage[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const message of messages) appendResponsesItems(items, message);
  return items;
}

function buildResponsesTool(tool: IRTool): Record<string, unknown> {
  const entry: Record<string, unknown> = { type: "function", name: tool.name };
  if (tool.description !== undefined) entry.description = tool.description;
  if (tool.parameters !== undefined) entry.parameters = tool.parameters;
  if (tool.strict !== undefined) entry.strict = tool.strict;
  return entry;
}

function buildResponsesToolChoice(choice: IRToolChoice | undefined): unknown {
  if (choice === undefined) return undefined;
  switch (choice.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "required":
      return "required";
    case "tool":
      return { type: "function", name: choice.name };
  }
}

function buildResponsesText(format: IRResponseFormat | undefined): unknown {
  if (format === undefined) return undefined;
  if (format.type === "text") return { format: { type: "text" } };
  if (format.type === "json_object") return { format: { type: "json_object" } };
  const jsonSchema: Record<string, unknown> = {
    type: "json_schema",
    name: format.name !== undefined && format.name.length > 0 ? format.name : "response",
    schema: format.schema ?? { type: "object" },
  };
  if (format.description !== undefined) jsonSchema.description = format.description;
  if (format.strict !== undefined) jsonSchema.strict = format.strict;
  return { format: jsonSchema };
}

function buildResponsesPayload(request: IRRequest, stream: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: request.model,
    input: buildResponsesInput(request.messages),
    stream,
    store: false,
  };
  if (request.instructions !== undefined && request.instructions.length > 0) {
    payload.instructions = request.instructions;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    payload.tools = request.tools.map(buildResponsesTool);
  }
  const toolChoice = buildResponsesToolChoice(request.toolChoice);
  if (toolChoice !== undefined) payload.tool_choice = toolChoice;
  if (request.maxTokens !== undefined) payload.max_output_tokens = request.maxTokens;
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  if (request.topP !== undefined) payload.top_p = request.topP;
  const text = buildResponsesText(request.responseFormat);
  if (text !== undefined) payload.text = text;
  const effort = request.reasoning?.effort;
  if (effort !== undefined && effort.length > 0) payload.reasoning = { effort, summary: "auto" };
  if (request.parallelToolCalls !== undefined) {
    payload.parallel_tool_calls = request.parallelToolCalls;
  }
  return payload;
}

/** Build an OpenAI Responses API request (`POST {baseUrl}/responses`). */
export function buildResponsesRequest(
  target: ResolvedTarget,
  request: IRRequest,
  options: { stream: boolean },
): UpstreamRequest {
  return {
    url: openAIEndpoint(target.provider.baseUrl, "/responses"),
    headers: buildOpenAIHeaders(target, options.stream),
    body: JSON.stringify(buildResponsesPayload(request, options.stream)),
  };
}
