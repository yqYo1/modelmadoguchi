import { guessImageMediaType, parseDataUrl, resultText } from "../../ir/content";
import { collectSystemText, nonSystemMessages } from "../../ir/messages";
import { parseToolArguments, toolResultAsObject } from "../../ir/tool";
import type {
  IRContentPart,
  IREmbeddingRequest,
  IRImagePart,
  IRMessage,
  IRReasoningPart,
  IRRequest,
  IRResponseFormat,
  IRTool,
  IRToolCallPart,
  IRToolChoice,
  IRToolResultPart,
} from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import { setHeader } from "../../util/headers";
import type { UpstreamRequest } from "../types";

type GooglePart = Record<string, unknown>;

interface GoogleContent {
  role: "user" | "model";
  parts: GooglePart[];
}

const THINKING_LEVELS: Readonly<Record<string, string>> = {
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "XHIGH",
  max: "XHIGH",
};

export function normalizeGoogleModelId(model: string): string {
  return model.replace(/^(?:models\/)+/, "");
}

function imagePart(part: IRImagePart): GooglePart {
  const dataUrl = parseDataUrl(part.url);
  if (dataUrl === undefined) {
    return {
      fileData: { mimeType: guessImageMediaType(part.url), fileUri: part.url },
    };
  }
  const data = dataUrl.base64 ? dataUrl.data : Buffer.from(dataUrl.data, "utf8").toString("base64");
  return { inlineData: { mimeType: dataUrl.mediaType, data } };
}

function collectToolNames(messages: readonly IRMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "tool_call") names.set(part.id, part.name);
    }
  }
  return names;
}

function resolveToolName(part: IRToolResultPart, toolNames: ReadonlyMap<string, string>): string {
  if (part.name !== undefined && part.name.length > 0) return part.name;
  const lookedUp = toolNames.get(part.toolCallId);
  if (lookedUp !== undefined && lookedUp.length > 0) return lookedUp;
  return "unknown_function";
}

function functionResponsePart(
  part: IRToolResultPart,
  toolNames: ReadonlyMap<string, string>,
): GooglePart {
  const response: GooglePart = {
    name: resolveToolName(part, toolNames),
    response: toolResultAsObject(resultText(part.content)),
  };
  if (part.toolCallId.length > 0) response.id = part.toolCallId;
  return { functionResponse: response };
}

function functionCallPart(part: IRToolCallPart): GooglePart {
  const call: GooglePart = {
    name: part.name,
    args: parseToolArguments(part.arguments),
  };
  if (part.id.length > 0) call.id = part.id;
  return { functionCall: call };
}

function reasoningPart(part: IRReasoningPart): GooglePart | undefined {
  const signature = part.opaque?.google?.thoughtSignature;
  if (signature === undefined) return undefined;
  return { text: part.text, thought: true, thoughtSignature: signature };
}

function mapUserParts(
  parts: readonly IRContentPart[],
  toolNames: ReadonlyMap<string, string>,
): GooglePart[] {
  const result: GooglePart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.length > 0) result.push({ text: part.text });
    } else if (part.type === "image") {
      result.push(imagePart(part));
    } else if (part.type === "tool_result") {
      result.push(functionResponsePart(part, toolNames));
    }
  }
  return result;
}

function mapModelParts(parts: readonly IRContentPart[]): GooglePart[] {
  const result: GooglePart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.length > 0) result.push({ text: part.text });
    } else if (part.type === "reasoning") {
      const thought = reasoningPart(part);
      if (thought !== undefined) result.push(thought);
    } else if (part.type === "tool_call") {
      result.push(functionCallPart(part));
    }
  }
  return result;
}

function mapMessage(
  message: IRMessage,
  toolNames: ReadonlyMap<string, string>,
): GoogleContent | undefined {
  const isModel = message.role === "assistant";
  const parts = isModel ? mapModelParts(message.content) : mapUserParts(message.content, toolNames);
  if (parts.length === 0) return undefined;
  return { role: isModel ? "model" : "user", parts };
}

function mergeContents(contents: readonly GoogleContent[]): GoogleContent[] {
  const merged: GoogleContent[] = [];
  for (const content of contents) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.role === content.role) {
      last.parts.push(...content.parts);
    } else {
      merged.push({ role: content.role, parts: [...content.parts] });
    }
  }
  return merged;
}

function buildContents(messages: readonly IRMessage[]): GoogleContent[] {
  const toolNames = collectToolNames(messages);
  const contents: GoogleContent[] = [];
  for (const message of nonSystemMessages(messages)) {
    const content = mapMessage(message, toolNames);
    if (content !== undefined) contents.push(content);
  }
  return mergeContents(contents);
}

function buildTools(tools: readonly IRTool[] | undefined): GooglePart[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined;
  const declarations = tools.map((tool) => {
    const declaration: GooglePart = { name: tool.name };
    if (tool.description !== undefined) declaration.description = tool.description;
    if (tool.parameters !== undefined) declaration.parametersJsonSchema = tool.parameters;
    return declaration;
  });
  return [{ functionDeclarations: declarations }];
}

function buildToolConfig(choice: IRToolChoice | undefined): GooglePart | undefined {
  if (choice === undefined) return undefined;
  switch (choice.type) {
    case "auto":
      return { functionCallingConfig: { mode: "AUTO" } };
    case "none":
      return { functionCallingConfig: { mode: "NONE" } };
    case "required":
      return { functionCallingConfig: { mode: "ANY" } };
    case "tool":
      return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [choice.name] } };
  }
}

function buildThinkingConfig(effort: string | undefined): GooglePart | undefined {
  if (effort === undefined) return undefined;
  const normalized = effort.toLowerCase();
  if (normalized === "none") return undefined;
  return {
    includeThoughts: true,
    thinkingLevel: THINKING_LEVELS[normalized] ?? "MEDIUM",
  };
}

function applyResponseFormat(config: GooglePart, format: IRResponseFormat | undefined): void {
  if (format === undefined) return;
  if (format.type === "json_object") {
    config.responseMimeType = "application/json";
    return;
  }
  if (format.type === "json_schema") {
    config.responseMimeType = "application/json";
    if (format.schema !== undefined) config.responseJsonSchema = format.schema;
  }
}

function buildGenerationConfig(request: IRRequest): GooglePart | undefined {
  const config: GooglePart = {};
  if (request.maxTokens !== undefined) config.maxOutputTokens = request.maxTokens;
  if (request.temperature !== undefined) config.temperature = request.temperature;
  if (request.topP !== undefined) config.topP = request.topP;
  if (request.topK !== undefined) config.topK = request.topK;
  if (request.stop !== undefined && request.stop.length > 0) config.stopSequences = request.stop;
  applyResponseFormat(config, request.responseFormat);
  const thinking = buildThinkingConfig(request.reasoning?.effort);
  if (thinking !== undefined) config.thinkingConfig = thinking;
  return Object.keys(config).length > 0 ? config : undefined;
}

function buildGeneratePayload(request: IRRequest): GooglePart {
  const payload: GooglePart = { contents: buildContents(request.messages) };
  const system = collectSystemText(request.instructions, request.messages);
  if (system.length > 0) payload.systemInstruction = { parts: [{ text: system }] };
  const tools = buildTools(request.tools);
  if (tools !== undefined) payload.tools = tools;
  const toolConfig = buildToolConfig(request.toolChoice);
  if (toolConfig !== undefined) payload.toolConfig = toolConfig;
  const generationConfig = buildGenerationConfig(request);
  if (generationConfig !== undefined) payload.generationConfig = generationConfig;
  return payload;
}

function buildUrl(baseUrl: string, model: string, stream: boolean): string {
  const encoded = encodeURIComponent(normalizeGoogleModelId(model));
  const base = baseUrl.replace(/\/+$/, "");
  if (stream) return `${base}/models/${encoded}:streamGenerateContent?alt=sse`;
  return `${base}/models/${encoded}:generateContent`;
}

export function buildGoogleHeaders(
  target: ResolvedTarget,
  stream: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { ...target.provider.headers };
  if (target.apiKey !== undefined && target.apiKey.length > 0) {
    setHeader(headers, "x-goog-api-key", target.apiKey);
  }
  setHeader(headers, "content-type", "application/json");
  setHeader(headers, "accept", stream ? "text/event-stream" : "application/json");
  return headers;
}

function embeddingContent(text: string): GooglePart {
  return { parts: [{ text }] };
}

export function buildGoogleRequest(
  target: ResolvedTarget,
  request: IRRequest,
  options: { stream: boolean },
): UpstreamRequest {
  return {
    url: buildUrl(target.provider.baseUrl, request.model, options.stream),
    headers: buildGoogleHeaders(target, options.stream),
    body: JSON.stringify(buildGeneratePayload(request)),
  };
}

export function buildGoogleEmbeddingRequest(
  target: ResolvedTarget,
  request: IREmbeddingRequest,
): UpstreamRequest {
  const model = normalizeGoogleModelId(target.model);
  const encoded = encodeURIComponent(model);
  const baseUrl = target.provider.baseUrl.replace(/\/+$/, "");
  const single = request.input.length === 1 ? request.input[0] : undefined;
  if (single !== undefined) {
    const body: GooglePart = { content: embeddingContent(single) };
    if (request.dimensions !== undefined) body.outputDimensionality = request.dimensions;
    return {
      url: `${baseUrl}/models/${encoded}:embedContent`,
      headers: buildGoogleHeaders(target, false),
      body: JSON.stringify(body),
    };
  }
  const requests = request.input.map((text) => {
    const entry: GooglePart = { model: `models/${model}`, content: embeddingContent(text) };
    if (request.dimensions !== undefined) entry.outputDimensionality = request.dimensions;
    return entry;
  });
  return {
    url: `${baseUrl}/models/${encoded}:batchEmbedContents`,
    headers: buildGoogleHeaders(target, false),
    body: JSON.stringify({ requests }),
  };
}
