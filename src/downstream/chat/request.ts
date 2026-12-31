import { badRequest } from "../../errors";
import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type {
  IRContentPart,
  IRImagePart,
  IRMessage,
  IRReasoningConfig,
  IRRequest,
  IRResponseFormat,
  IRResultContentPart,
  IRTextPart,
  IRTool,
  IRToolCallPart,
  IRToolChoice,
  IRToolResultPart,
} from "../../ir/types";
import { isRecord } from "../../util/json";

export interface ParsedChatRequest {
  request: IRRequest;
  stream: boolean;
  includeUsage: boolean;
}

type JsonSchemaFormat = Extract<IRResponseFormat, { type: "json_schema" }>;

function describeType(value: unknown): string {
  if (typeof value === "string") return `'${value}'`;
  if (value === undefined) return "(missing)";
  return "(invalid)";
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw badRequest(`\`${field}\` must be a string.`);
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw badRequest(`\`${field}\` must be a boolean.`);
  return value;
}

function optionalRecord(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw badRequest(`\`${field}\` must be an object.`);
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`\`${field}\` must be a number.`);
  }
  return value;
}

function parseModel(body: Record<string, unknown>): string {
  const model = body.model;
  if (typeof model !== "string" || model.trim().length === 0) {
    throw badRequest("`model` is required and must be a non-empty string.");
  }
  return model;
}

function parseTextPart(part: Record<string, unknown>, where: string): IRTextPart {
  const text = part.text;
  if (typeof text !== "string") {
    throw badRequest(`\`${where}.text\` is required and must be a string.`);
  }
  return { type: "text", text };
}

function parseImagePart(part: Record<string, unknown>, where: string): IRImagePart {
  const raw = part.image_url;
  const imageUrl = isRecord(raw) ? raw : undefined;
  const url = typeof raw === "string" ? raw : imageUrl?.url;
  if (typeof url !== "string" || url.length === 0) {
    throw badRequest(`\`${where}.image_url.url\` is required and must be a non-empty string.`);
  }
  const detail = optionalString(imageUrl?.detail, `${where}.image_url.detail`);
  const image: IRImagePart = { type: "image", url };
  if (detail !== undefined && detail.length > 0) image.detail = detail;
  return image;
}

function parseRichPart(
  value: unknown,
  messageIndex: number,
  partIndex: number,
): IRResultContentPart {
  const where = `messages[${messageIndex}].content[${partIndex}]`;
  if (!isRecord(value)) throw badRequest(`\`${where}\` must be an object.`);
  const type = value.type;
  if (type === "text") return parseTextPart(value, where);
  if (type === "image_url") return parseImagePart(value, where);
  if (type === "input_audio") throw badRequest(`Audio input is not supported (\`${where}\`).`);
  if (type === "file") throw badRequest(`File content parts are not supported (\`${where}\`).`);
  throw badRequest(`Unsupported content part type ${describeType(type)} at \`${where}\`.`);
}

function parseRichContent(content: unknown, messageIndex: number): IRResultContentPart[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    throw badRequest(
      `\`messages[${messageIndex}].content\` must be a string or an array of content parts.`,
    );
  }
  return content.map((part, partIndex) => parseRichPart(part, messageIndex, partIndex));
}

function parseSystemContent(content: unknown, messageIndex: number): IRContentPart[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    throw badRequest(
      `\`messages[${messageIndex}].content\` must be a string or an array of text parts for system messages.`,
    );
  }
  return content.map((part, partIndex) => {
    const where = `messages[${messageIndex}].content[${partIndex}]`;
    if (!isRecord(part)) throw badRequest(`\`${where}\` must be an object.`);
    if (part.type !== "text") {
      throw badRequest(`Only text content parts are supported for system messages (\`${where}\`).`);
    }
    return parseTextPart(part, where);
  });
}

function parseAssistantPart(
  value: unknown,
  messageIndex: number,
  partIndex: number,
): IRContentPart {
  const where = `messages[${messageIndex}].content[${partIndex}]`;
  if (!isRecord(value)) throw badRequest(`\`${where}\` must be an object.`);
  if (value.type === "text") return parseTextPart(value, where);
  if (value.type === "refusal") {
    const refusal = value.refusal;
    if (typeof refusal !== "string") {
      throw badRequest(`\`${where}.refusal\` is required and must be a string.`);
    }
    return { type: "text", text: refusal };
  }
  throw badRequest(
    `Unsupported assistant content part type ${describeType(value.type)} at \`${where}\`.`,
  );
}

function parseAssistantContent(content: unknown, messageIndex: number): IRContentPart[] {
  if (content === undefined || content === null) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    throw badRequest(
      `\`messages[${messageIndex}].content\` must be a string, an array of content parts, or null.`,
    );
  }
  return content.map((part, partIndex) => parseAssistantPart(part, messageIndex, partIndex));
}

function readToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "{}";
  return stringifyToolArguments(value);
}

function parseToolCall(value: unknown, messageIndex: number, callIndex: number): IRToolCallPart {
  const where = `messages[${messageIndex}].tool_calls[${callIndex}]`;
  if (!isRecord(value)) throw badRequest(`\`${where}\` must be an object.`);
  const type = value.type;
  if (type !== undefined && type !== null && type !== "function") {
    throw badRequest(`Only function tool calls are supported (\`${where}.type\`).`);
  }
  const fn = optionalRecord(value.function, `${where}.function`);
  if (fn === undefined) {
    throw badRequest(`\`${where}.function\` is required and must be an object.`);
  }
  const name = fn.name;
  if (typeof name !== "string" || name.length === 0) {
    throw badRequest(`\`${where}.function.name\` is required and must be a non-empty string.`);
  }
  const rawId = value.id;
  return {
    type: "tool_call",
    id: ensureToolCallId(typeof rawId === "string" ? rawId : undefined),
    name,
    arguments: readToolArguments(fn.arguments),
  };
}

function parseAssistantToolCalls(
  message: Record<string, unknown>,
  messageIndex: number,
): IRToolCallPart[] {
  if (message.function_call !== undefined && message.function_call !== null) {
    throw badRequest(
      `Legacy \`messages[${messageIndex}].function_call\` is not supported; use \`tool_calls\`.`,
    );
  }
  const toolCalls = message.tool_calls;
  if (toolCalls === undefined || toolCalls === null) return [];
  if (!Array.isArray(toolCalls)) {
    throw badRequest(`\`messages[${messageIndex}].tool_calls\` must be an array.`);
  }
  return toolCalls.map((call, callIndex) => parseToolCall(call, messageIndex, callIndex));
}

function parseAssistantMessage(message: Record<string, unknown>, messageIndex: number): IRMessage {
  const parts: IRContentPart[] = [];
  const reasoning = message.reasoning_content;
  if (reasoning !== undefined && reasoning !== null) {
    if (typeof reasoning !== "string") {
      throw badRequest(`\`messages[${messageIndex}].reasoning_content\` must be a string.`);
    }
    if (reasoning.length > 0) parts.push({ type: "reasoning", text: reasoning });
  }
  parts.push(...parseAssistantContent(message.content, messageIndex));
  parts.push(...parseAssistantToolCalls(message, messageIndex));
  if (parts.length === 0) {
    throw badRequest(
      `\`messages[${messageIndex}]\` must include content, tool_calls, or reasoning_content.`,
    );
  }
  return { role: "assistant", content: parts };
}

function parseToolMessage(message: Record<string, unknown>, messageIndex: number): IRMessage {
  const callId = message.tool_call_id;
  if (typeof callId !== "string" || callId.length === 0) {
    throw badRequest(
      `\`messages[${messageIndex}].tool_call_id\` is required and must be a non-empty string for tool messages.`,
    );
  }
  const part: IRToolResultPart = {
    type: "tool_result",
    toolCallId: callId,
    content: parseRichContent(message.content, messageIndex),
  };
  const name = message.name;
  if (typeof name === "string" && name.length > 0) part.name = name;
  return { role: "tool", content: [part] };
}

function parseMessage(value: unknown, messageIndex: number): IRMessage {
  if (!isRecord(value)) throw badRequest(`\`messages[${messageIndex}]\` must be an object.`);
  const role = value.role;
  if (typeof role !== "string") {
    throw badRequest(`\`messages[${messageIndex}].role\` is required and must be a string.`);
  }
  if (role === "system" || role === "developer") {
    return { role: "system", content: parseSystemContent(value.content, messageIndex) };
  }
  if (role === "user") {
    return { role: "user", content: parseRichContent(value.content, messageIndex) };
  }
  if (role === "assistant") return parseAssistantMessage(value, messageIndex);
  if (role === "tool") return parseToolMessage(value, messageIndex);
  throw badRequest(`Unsupported message role '${role}' at \`messages[${messageIndex}].role\`.`);
}

function parseMessages(body: Record<string, unknown>): IRMessage[] {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw badRequest("`messages` is required and must be a non-empty array.");
  }
  return messages.map((message, index) => parseMessage(message, index));
}

function parseTool(value: unknown, index: number): IRTool {
  const where = `tools[${index}]`;
  if (!isRecord(value)) throw badRequest(`\`${where}\` must be an object.`);
  if (value.type !== "function") {
    throw badRequest(`Only function tools are supported; \`${where}.type\` must be "function".`);
  }
  const fn = optionalRecord(value.function, `${where}.function`);
  if (fn === undefined) {
    throw badRequest(`\`${where}.function\` is required and must be an object.`);
  }
  const name = fn.name;
  if (typeof name !== "string" || name.length === 0) {
    throw badRequest(`\`${where}.function.name\` is required and must be a non-empty string.`);
  }
  const tool: IRTool = { name };
  const description = optionalString(fn.description, `${where}.function.description`);
  if (description !== undefined) tool.description = description;
  const parameters = optionalRecord(fn.parameters, `${where}.function.parameters`);
  if (parameters !== undefined) tool.parameters = parameters;
  const strict = optionalBoolean(fn.strict, `${where}.function.strict`);
  if (strict !== undefined) tool.strict = strict;
  return tool;
}

function parseTools(body: Record<string, unknown>): IRTool[] | undefined {
  const rawTools = body.tools;
  if (rawTools === undefined || rawTools === null) return undefined;
  if (!Array.isArray(rawTools)) throw badRequest("`tools` must be an array.");
  const tools = rawTools.map((tool, index) => parseTool(tool, index));
  return tools.length > 0 ? tools : undefined;
}

function parseToolChoiceString(value: string): IRToolChoice {
  switch (value) {
    case "auto":
      return { type: "auto" };
    case "none":
      return { type: "none" };
    case "required":
      return { type: "required" };
    default:
      throw badRequest(`Unsupported \`tool_choice\` value '${value}'.`);
  }
}

function parseToolChoice(body: Record<string, unknown>): IRToolChoice | undefined {
  const choice = body.tool_choice;
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") return parseToolChoiceString(choice);
  if (!isRecord(choice)) throw badRequest("`tool_choice` must be a string or an object.");
  const type = choice.type;
  if (type === "auto" || type === "none" || type === "required") {
    return parseToolChoiceString(type);
  }
  if (type !== "function") {
    throw badRequest(`Unsupported \`tool_choice\` type ${describeType(type)}.`);
  }
  const fn = optionalRecord(choice.function, "tool_choice.function");
  const rawName = fn !== undefined ? fn.name : choice.name;
  const name = optionalString(rawName, "tool_choice.function.name");
  if (name === undefined || name.length === 0) {
    throw badRequest("`tool_choice.function.name` is required and must be a non-empty string.");
  }
  return { type: "tool", name };
}

function parseMaxTokens(body: Record<string, unknown>): number | undefined {
  const raw = body.max_completion_tokens ?? body.max_tokens;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw badRequest("`max_completion_tokens` (or `max_tokens`) must be a positive integer.");
  }
  return raw;
}

function parseStop(body: Record<string, unknown>): string[] | undefined {
  const raw = body.stop;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return raw.length > 0 ? [raw] : undefined;
  if (!Array.isArray(raw)) throw badRequest("`stop` must be a string or an array of strings.");
  const values: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw badRequest("`stop` must be a string or an array of strings.");
    }
    if (item.length > 0) values.push(item);
  }
  return values.length > 0 ? values : undefined;
}

function parseJsonSchemaFormat(raw: Record<string, unknown>): JsonSchemaFormat {
  const schema = optionalRecord(raw.json_schema, "response_format.json_schema");
  if (schema === undefined) {
    throw badRequest(
      '`response_format.json_schema` is required when `response_format.type` is "json_schema".',
    );
  }
  const format: JsonSchemaFormat = { type: "json_schema" };
  const name = optionalString(schema.name, "response_format.json_schema.name");
  if (name !== undefined && name.length > 0) format.name = name;
  const description = optionalString(schema.description, "response_format.json_schema.description");
  if (description !== undefined) format.description = description;
  const jsonSchema = optionalRecord(schema.schema, "response_format.json_schema.schema");
  if (jsonSchema !== undefined) format.schema = jsonSchema;
  const strict = optionalBoolean(schema.strict, "response_format.json_schema.strict");
  if (strict !== undefined) format.strict = strict;
  return format;
}

function parseResponseFormat(body: Record<string, unknown>): IRResponseFormat | undefined {
  const raw = body.response_format;
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw badRequest("`response_format` must be an object.");
  if (raw.type === "text") return { type: "text" };
  if (raw.type === "json_object") return { type: "json_object" };
  if (raw.type === "json_schema") return parseJsonSchemaFormat(raw);
  throw badRequest(`Unsupported \`response_format.type\` ${describeType(raw.type)}.`);
}

function parseReasoning(body: Record<string, unknown>): IRReasoningConfig | undefined {
  const effort = optionalString(body.reasoning_effort, "reasoning_effort");
  if (effort === undefined || effort.length === 0) return undefined;
  return { effort };
}

function parseStream(body: Record<string, unknown>): boolean {
  const stream = optionalBoolean(body.stream, "stream");
  return stream ?? false;
}

function parseIncludeUsage(body: Record<string, unknown>): boolean {
  const options = optionalRecord(body.stream_options, "stream_options");
  if (options === undefined) return false;
  return optionalBoolean(options.include_usage, "stream_options.include_usage") === true;
}

function rejectUnsupportedOutput(body: Record<string, unknown>): void {
  const n = body.n;
  if (n !== undefined && n !== null && n !== 1) {
    throw badRequest("Only `n: 1` is supported; multiple choices are not supported.");
  }
  if (body.audio !== undefined && body.audio !== null) {
    throw badRequest("Audio output (`audio`) is not supported.");
  }
  const modalities = body.modalities;
  if (modalities === undefined || modalities === null) return;
  if (!Array.isArray(modalities) || modalities.some((item) => item !== "text")) {
    throw badRequest('Only text output modalities are supported (`modalities: ["text"]`).');
  }
}

function rejectLegacyFunctionFields(body: Record<string, unknown>): void {
  if (body.functions !== undefined && body.functions !== null) {
    throw badRequest("Legacy `functions` is not supported; use `tools`.");
  }
  if (body.function_call !== undefined && body.function_call !== null) {
    throw badRequest("Legacy `function_call` is not supported; use `tool_choice`.");
  }
}

function parseRequestOptions(body: Record<string, unknown>): Omit<IRRequest, "model" | "messages"> {
  const options: Omit<IRRequest, "model" | "messages"> = {};
  const tools = parseTools(body);
  if (tools !== undefined) options.tools = tools;
  const toolChoice = parseToolChoice(body);
  if (toolChoice !== undefined) options.toolChoice = toolChoice;
  const maxTokens = parseMaxTokens(body);
  if (maxTokens !== undefined) options.maxTokens = maxTokens;
  const temperature = optionalNumber(body.temperature, "temperature");
  if (temperature !== undefined) options.temperature = temperature;
  const topP = optionalNumber(body.top_p, "top_p");
  if (topP !== undefined) options.topP = topP;
  const stop = parseStop(body);
  if (stop !== undefined) options.stop = stop;
  const responseFormat = parseResponseFormat(body);
  if (responseFormat !== undefined) options.responseFormat = responseFormat;
  const reasoning = parseReasoning(body);
  if (reasoning !== undefined) options.reasoning = reasoning;
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, "parallel_tool_calls");
  if (parallelToolCalls !== undefined) options.parallelToolCalls = parallelToolCalls;
  return options;
}

export function parseChatRequest(body: unknown): ParsedChatRequest {
  if (!isRecord(body)) throw badRequest("Request body must be a JSON object.");
  rejectUnsupportedOutput(body);
  rejectLegacyFunctionFields(body);
  const model = parseModel(body);
  const messages = parseMessages(body);
  const stream = parseStream(body);
  const includeUsage = parseIncludeUsage(body);
  const request: IRRequest = { model, messages, ...parseRequestOptions(body) };
  return { request, stream, includeUsage };
}
