import { badRequest } from "../../errors";
import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type {
  IRContentPart,
  IRImagePart,
  IROpaqueState,
  IRMessage,
  IRReasoningConfig,
  IRReasoningPart,
  IRRequest,
  IRResponseFormat,
  IRResultContentPart,
  IRRole,
  IRTextPart,
  IRTool,
  IRToolCallPart,
  IRToolChoice,
  IRToolResultPart,
} from "../../ir/types";
import { getRecord, getString, isRecord } from "../../util/json";

export interface ParsedResponsesRequest {
  /** Model is the requested model name; the app overwrites it after routing. */
  request: IRRequest;
  stream: boolean;
  store: boolean;
  previousResponseId?: string;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`${field} is required and must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw badRequest(`${field} must be a string`);
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw badRequest(`${field} must be a boolean`);
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`${field} must be a number`);
  }
  return value;
}

function parseMaxOutputTokens(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw badRequest("max_output_tokens must be a positive integer");
  }
  return value;
}

function parsePreviousResponseId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest("previous_response_id must be a non-empty string");
  }
  return value;
}

function mapInputRole(role: string | undefined, location: string): IRRole {
  if (role === "user" || role === "assistant" || role === "system") return role;
  if (role === "developer") return "system";
  throw badRequest(`${location}.role must be one of: user, assistant, system, developer`);
}

function parseTextContent(part: Record<string, unknown>, location: string): IRTextPart {
  const text = getString(part, "text") ?? getString(part, "refusal");
  if (text === undefined) throw badRequest(`${location}.text must be a string`);
  return { type: "text", text };
}

function parseImageContent(part: Record<string, unknown>, location: string): IRImagePart {
  const raw = part.image_url;
  let url: string | undefined;
  if (typeof raw === "string") url = raw;
  else if (isRecord(raw)) url = getString(raw, "url");
  if (url === undefined) {
    if (getString(part, "file_id") !== undefined) {
      throw badRequest(`${location}: input_image with file_id is not supported`);
    }
    throw badRequest(`${location}.image_url must be a string or an object with a url`);
  }
  const image: IRImagePart = { type: "image", url };
  const detail = getString(part, "detail");
  if (detail !== undefined) image.detail = detail;
  return image;
}

function parseInputContentPart(part: unknown, location: string): IRResultContentPart {
  if (!isRecord(part)) throw badRequest(`${location} must be an object`);
  const type = getString(part, "type");
  switch (type) {
    case "input_text":
    case "output_text":
    case "text":
    case "refusal":
      return parseTextContent(part, location);
    case "input_image":
      return parseImageContent(part, location);
    case "input_file":
      throw badRequest("input_file content parts are not supported");
    default:
      throw badRequest(`Unsupported content part type: ${type ?? "(missing)"}`);
  }
}

function parseMessageContent(value: unknown, location: string): IRContentPart[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) {
    throw badRequest(`${location}.content must be a string or an array of content parts`);
  }
  return value.map((part, index) => parseInputContentPart(part, `${location}.content[${index}]`));
}

function parseMessageItem(item: Record<string, unknown>, index: number): IRMessage {
  const location = `input[${index}]`;
  const role = mapInputRole(getString(item, "role"), location);
  return { role, content: parseMessageContent(item.content, location) };
}

function parseFunctionCallItem(item: Record<string, unknown>, index: number): IRMessage {
  const location = `input[${index}]`;
  const name = requireNonEmptyString(item.name, `${location}.name`);
  const callId = getString(item, "call_id") ?? getString(item, "id");
  const part: IRToolCallPart = {
    type: "tool_call",
    id: ensureToolCallId(callId),
    name,
    arguments: stringifyToolArguments(item.arguments),
  };
  return { role: "assistant", content: [part] };
}

function parseToolOutput(value: unknown, location: string): IRResultContentPart[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) {
    throw badRequest(`${location}.output must be a string or an array of content parts`);
  }
  return value.map((part, index) => parseInputContentPart(part, `${location}.output[${index}]`));
}

function parseFunctionCallOutputItem(item: Record<string, unknown>, index: number): IRMessage {
  const location = `input[${index}]`;
  const callId = requireNonEmptyString(item.call_id, `${location}.call_id`);
  const result: IRToolResultPart = {
    type: "tool_result",
    toolCallId: callId,
    content: parseToolOutput(item.output, location),
  };
  const name = getString(item, "name");
  if (name !== undefined) result.name = name;
  return { role: "tool", content: [result] };
}

function readReasoningTexts(value: unknown, location: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`${location} must be an array`);
  const texts: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry)) throw badRequest(`${location}[${index}] must be an object`);
    const text = getString(entry, "text");
    if (text !== undefined) texts.push(text);
  }
  return texts;
}

function readReasoningOpaque(item: Record<string, unknown>): IROpaqueState | undefined {
  const itemId = getString(item, "id");
  const encryptedContent = getString(item, "encrypted_content");
  if (itemId === undefined && encryptedContent === undefined) return undefined;
  const openaiResponses: NonNullable<IROpaqueState["openaiResponses"]> = {};
  if (itemId !== undefined) openaiResponses.itemId = itemId;
  if (encryptedContent !== undefined) openaiResponses.encryptedContent = encryptedContent;
  return { openaiResponses };
}

function parseReasoningItem(item: Record<string, unknown>, index: number): IRMessage | undefined {
  const location = `input[${index}]`;
  const summary = readReasoningTexts(item.summary, `${location}.summary`);
  const content = readReasoningTexts(item.content, `${location}.content`);
  const text = [...summary, ...content].join("\n");
  const opaque = readReasoningOpaque(item);
  if (text.length === 0 && opaque === undefined) return undefined;
  const part: IRReasoningPart = { type: "reasoning", text };
  if (opaque !== undefined) part.opaque = opaque;
  return { role: "assistant", content: [part] };
}

function parseInputItem(item: unknown, index: number): IRMessage | undefined {
  if (!isRecord(item)) throw badRequest(`input[${index}] must be an object`);
  const type = getString(item, "type");
  if (type === undefined || type === "message") return parseMessageItem(item, index);
  switch (type) {
    case "function_call":
      return parseFunctionCallItem(item, index);
    case "function_call_output":
      return parseFunctionCallOutputItem(item, index);
    case "reasoning":
      return parseReasoningItem(item, index);
    default:
      throw badRequest(`Unsupported input item type: ${type}`);
  }
}

function appendMessage(messages: IRMessage[], message: IRMessage): void {
  const previous = messages[messages.length - 1];
  if (message.role === "assistant" && previous !== undefined && previous.role === "assistant") {
    previous.content.push(...message.content);
    return;
  }
  messages.push(message);
}

function parseInput(body: Record<string, unknown>): IRMessage[] {
  const raw = body.input;
  if (typeof raw === "string") {
    return [{ role: "user", content: [{ type: "text", text: raw }] }];
  }
  if (!Array.isArray(raw)) throw badRequest("input must be a string or an array of items");
  const messages: IRMessage[] = [];
  for (const [index, item] of raw.entries()) {
    const message = parseInputItem(item, index);
    if (message !== undefined) appendMessage(messages, message);
  }
  return messages;
}

function parseInstructionContent(value: unknown, location: string): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) {
    throw badRequest(`${location}.content must be a string or an array of text parts`);
  }
  const texts: string[] = [];
  for (const [index, part] of value.entries()) {
    if (!isRecord(part)) throw badRequest(`${location}.content[${index}] must be an object`);
    const type = getString(part, "type");
    if (type !== "input_text" && type !== "text" && type !== "output_text") {
      throw badRequest(`${location}.content[${index}] must be a text part`);
    }
    const text = getString(part, "text");
    if (text === undefined) throw badRequest(`${location}.content[${index}].text must be a string`);
    texts.push(text);
  }
  return texts.join("");
}

function parseInstructionMessage(item: unknown, index: number): string {
  const location = `instructions[${index}]`;
  if (!isRecord(item)) throw badRequest(`${location} must be an object`);
  const role = getString(item, "role");
  if (role !== "system" && role !== "developer") {
    throw badRequest(`${location}.role must be "system" or "developer"`);
  }
  const type = getString(item, "type");
  if (type !== undefined && type !== "message") {
    throw badRequest(`${location}.type must be "message"`);
  }
  return parseInstructionContent(item.content, location);
}

function parseInstructions(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (!Array.isArray(value)) {
    throw badRequest("instructions must be a string or an array of system/developer messages");
  }
  const texts: string[] = [];
  for (const [index, item] of value.entries()) {
    texts.push(parseInstructionMessage(item, index));
  }
  const joined = texts.filter((text) => text.length > 0).join("\n\n");
  return joined.length > 0 ? joined : undefined;
}

function parseTool(tool: unknown, index: number): IRTool {
  const location = `tools[${index}]`;
  if (!isRecord(tool)) throw badRequest(`${location} must be an object`);
  const type = getString(tool, "type") ?? "function";
  if (type !== "function") throw badRequest(`Unsupported tool type: ${type}`);
  const source = getRecord(tool, "function") ?? tool;
  const result: IRTool = { name: requireNonEmptyString(source.name, `${location}.name`) };
  const description = optionalString(source.description, `${location}.description`);
  if (description !== undefined) result.description = description;
  const parameters = source.parameters;
  if (parameters !== undefined && parameters !== null) {
    if (!isRecord(parameters)) throw badRequest(`${location}.parameters must be an object`);
    result.parameters = parameters;
  }
  const strict = optionalBoolean(source.strict, `${location}.strict`);
  if (strict !== undefined) result.strict = strict;
  return result;
}

function parseTools(value: unknown): IRTool[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw badRequest("tools must be an array");
  if (value.length === 0) return undefined;
  return value.map((tool, index) => parseTool(tool, index));
}

function parseToolChoiceString(value: string): IRToolChoice {
  if (value === "auto") return { type: "auto" };
  if (value === "none") return { type: "none" };
  if (value === "required") return { type: "required" };
  throw badRequest(`Unsupported tool_choice: ${value}`);
}

function parseToolChoiceObject(value: Record<string, unknown>): IRToolChoice {
  const type = getString(value, "type");
  if (type === "auto") return { type: "auto" };
  if (type === "none") return { type: "none" };
  if (type === "required") return { type: "required" };
  if (type !== "function") throw badRequest(`Unsupported tool_choice type: ${type ?? "(missing)"}`);
  const nested = getRecord(value, "function");
  const name =
    getString(value, "name") ?? (nested === undefined ? undefined : getString(nested, "name"));
  if (name === undefined || name.trim().length === 0) {
    throw badRequest("tool_choice function name is required");
  }
  return { type: "tool", name };
}

function parseToolChoice(value: unknown): IRToolChoice | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return parseToolChoiceString(value);
  if (!isRecord(value)) throw badRequest("tool_choice must be a string or an object");
  return parseToolChoiceObject(value);
}

function parseJsonSchemaFormat(
  format: Record<string, unknown>,
): Extract<IRResponseFormat, { type: "json_schema" }> {
  const result: Extract<IRResponseFormat, { type: "json_schema" }> = { type: "json_schema" };
  const name = optionalString(format.name, "text.format.name");
  if (name !== undefined) result.name = name;
  const description = optionalString(format.description, "text.format.description");
  if (description !== undefined) result.description = description;
  const schema = format.schema;
  if (schema !== undefined && schema !== null) {
    if (!isRecord(schema)) throw badRequest("text.format.schema must be an object");
    result.schema = schema;
  }
  const strict = optionalBoolean(format.strict, "text.format.strict");
  if (strict !== undefined) result.strict = strict;
  return result;
}

function parseTextConfig(value: unknown): IRResponseFormat | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw badRequest("text must be an object");
  const format = value.format;
  if (format === undefined || format === null) return undefined;
  if (!isRecord(format)) throw badRequest("text.format must be an object");
  const type = getString(format, "type") ?? "text";
  if (type === "text") return { type: "text" };
  if (type === "json_object") return { type: "json_object" };
  if (type === "json_schema") return parseJsonSchemaFormat(format);
  throw badRequest(`Unsupported text.format type: ${type}`);
}

function parseReasoning(value: unknown): IRReasoningConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw badRequest("reasoning must be an object");
  const effort = optionalString(value.effort, "reasoning.effort");
  const summary =
    optionalString(value.summary, "reasoning.summary") ??
    optionalString(value.generate_summary, "reasoning.generate_summary");
  if (effort === undefined && summary === undefined) return undefined;
  const config: IRReasoningConfig = {};
  if (effort !== undefined) config.effort = effort;
  if (summary !== undefined) config.summary = summary;
  return config;
}

function rejectUnsupportedOptions(body: Record<string, unknown>): void {
  if (body.conversation !== undefined && body.conversation !== null) {
    throw badRequest("conversation is not supported; use previous_response_id instead");
  }
  if (body.background === true) throw badRequest("background mode is not supported");
  if (
    body.background !== undefined &&
    body.background !== null &&
    body.background !== false &&
    body.background !== true
  ) {
    throw badRequest("background must be a boolean");
  }
}

function applyRequestOptions(request: IRRequest, body: Record<string, unknown>): void {
  const instructions = parseInstructions(body.instructions);
  if (instructions !== undefined) request.instructions = instructions;
  const tools = parseTools(body.tools);
  if (tools !== undefined) request.tools = tools;
  const toolChoice = parseToolChoice(body.tool_choice);
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  const maxTokens = parseMaxOutputTokens(body.max_output_tokens);
  if (maxTokens !== undefined) request.maxTokens = maxTokens;
  const temperature = optionalNumber(body.temperature, "temperature");
  if (temperature !== undefined) request.temperature = temperature;
  const topP = optionalNumber(body.top_p, "top_p");
  if (topP !== undefined) request.topP = topP;
  const responseFormat = parseTextConfig(body.text);
  if (responseFormat !== undefined) request.responseFormat = responseFormat;
  const reasoning = parseReasoning(body.reasoning);
  if (reasoning !== undefined) request.reasoning = reasoning;
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, "parallel_tool_calls");
  if (parallelToolCalls !== undefined) request.parallelToolCalls = parallelToolCalls;
}

/**
 * Parse a downstream `POST /v1/responses` request body into the IR request
 * plus Responses-specific options (stream/store/previous_response_id).
 */
export function parseResponsesRequest(body: unknown): ParsedResponsesRequest {
  if (!isRecord(body)) throw badRequest("Request body must be a JSON object");
  rejectUnsupportedOptions(body);
  const model = requireNonEmptyString(body.model, "model");
  const request: IRRequest = { model, messages: parseInput(body) };
  applyRequestOptions(request, body);
  const stream = optionalBoolean(body.stream, "stream") ?? false;
  const store = optionalBoolean(body.store, "store") ?? true;
  const previousResponseId = parsePreviousResponseId(body.previous_response_id);
  const parsed: ParsedResponsesRequest = { request, stream, store };
  if (previousResponseId !== undefined) parsed.previousResponseId = previousResponseId;
  return parsed;
}
