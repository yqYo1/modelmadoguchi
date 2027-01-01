import type { ProviderConfig } from "../../config/schema";
import { parseDataUrl, resultText } from "../../ir/content";
import { collectSystemText, nonSystemMessages } from "../../ir/messages";
import { createToolIdMapper, parseToolArguments } from "../../ir/tool";
import type {
  IRContentPart,
  IRImagePart,
  IRMessage,
  IRReasoningPart,
  IRRequest,
  IRResultContentPart,
  IRTool,
  IRToolCallPart,
  IRToolChoice,
  IRToolResultPart,
} from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import { setHeader } from "../../util/headers";
import type { UpstreamRequest } from "../types";

type AnthropicBlock = Record<string, unknown>;
type ToolIdMapper = (id: string) => string;

interface AnthropicMessageDraft {
  role: "user" | "assistant";
  blocks: AnthropicBlock[];
}

const EFFORT_MAP: Readonly<Record<string, string>> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

function imageBlock(part: IRImagePart): AnthropicBlock {
  const dataUrl = parseDataUrl(part.url);
  if (dataUrl === undefined) {
    return { type: "image", source: { type: "url", url: part.url } };
  }
  const data = dataUrl.base64 ? dataUrl.data : Buffer.from(dataUrl.data, "utf8").toString("base64");
  return {
    type: "image",
    source: { type: "base64", media_type: dataUrl.mediaType, data },
  };
}

function toolResultContent(
  parts: readonly IRResultContentPart[],
): string | AnthropicBlock[] | undefined {
  if (parts.length === 0) return undefined;
  if (!parts.some((part) => part.type === "image")) {
    const text = resultText(parts);
    return text.length > 0 ? text : undefined;
  }
  const blocks: AnthropicBlock[] = [];
  for (const part of parts) {
    if (part.type === "image") blocks.push(imageBlock(part));
    else if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
  }
  return blocks;
}

function toolResultBlock(part: IRToolResultPart, mapId: ToolIdMapper): AnthropicBlock {
  const block: AnthropicBlock = {
    type: "tool_result",
    tool_use_id: mapId(part.toolCallId),
  };
  const content = toolResultContent(part.content);
  if (content !== undefined) block.content = content;
  if (part.isError === true) block.is_error = true;
  return block;
}

function toolUseBlock(part: IRToolCallPart, mapId: ToolIdMapper): AnthropicBlock {
  return {
    type: "tool_use",
    id: mapId(part.id),
    name: part.name,
    input: parseToolArguments(part.arguments),
  };
}

function reasoningBlock(part: IRReasoningPart): AnthropicBlock | undefined {
  const opaque = part.opaque?.anthropic;
  if (opaque?.signature !== undefined) {
    return { type: "thinking", thinking: part.text, signature: opaque.signature };
  }
  if (opaque?.redactedData !== undefined) {
    return { type: "redacted_thinking", data: opaque.redactedData };
  }
  return undefined;
}

function mapUserBlocks(parts: readonly IRContentPart[], mapId: ToolIdMapper): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      blocks.push(imageBlock(part));
    } else if (part.type === "tool_result") {
      blocks.push(toolResultBlock(part, mapId));
    }
  }
  return blocks;
}

function mapAssistantBlocks(
  parts: readonly IRContentPart[],
  mapId: ToolIdMapper,
): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "reasoning") {
      const block = reasoningBlock(part);
      if (block !== undefined) blocks.push(block);
    } else if (part.type === "tool_call") {
      blocks.push(toolUseBlock(part, mapId));
    }
  }
  return blocks;
}

function mapMessage(message: IRMessage, mapId: ToolIdMapper): AnthropicMessageDraft | undefined {
  if (message.role === "assistant") {
    const blocks = mapAssistantBlocks(message.content, mapId);
    return blocks.length > 0 ? { role: "assistant", blocks } : undefined;
  }
  const blocks = mapUserBlocks(message.content, mapId);
  return blocks.length > 0 ? { role: "user", blocks } : undefined;
}

function mergeDrafts(drafts: readonly AnthropicMessageDraft[]): AnthropicMessageDraft[] {
  const merged: AnthropicMessageDraft[] = [];
  for (const draft of drafts) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.role === draft.role) {
      last.blocks.push(...draft.blocks);
    } else {
      merged.push({ role: draft.role, blocks: [...draft.blocks] });
    }
  }
  return merged;
}

/** Anthropic expects text blocks before `tool_result` blocks in one user turn. */
function reorderUserBlocks(draft: AnthropicMessageDraft): AnthropicMessageDraft {
  if (draft.role !== "user") return draft;
  const textBlocks = draft.blocks.filter((block) => block.type !== "tool_result");
  const toolBlocks = draft.blocks.filter((block) => block.type === "tool_result");
  if (textBlocks.length === 0 || toolBlocks.length === 0) return draft;
  return { role: "user", blocks: [...textBlocks, ...toolBlocks] };
}

function buildMessages(messages: readonly IRMessage[]): AnthropicMessageDraft[] {
  const mapId = createToolIdMapper();
  const drafts: AnthropicMessageDraft[] = [];
  for (const message of nonSystemMessages(messages)) {
    const draft = mapMessage(message, mapId);
    if (draft !== undefined) drafts.push(draft);
  }
  return mergeDrafts(drafts).map(reorderUserBlocks);
}

function toWireMessages(drafts: readonly AnthropicMessageDraft[]): AnthropicBlock[] {
  return drafts.map((draft) => ({ role: draft.role, content: draft.blocks }));
}

function buildTools(tools: readonly IRTool[] | undefined): AnthropicBlock[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined;
  return tools.map((tool) => {
    const declaration: AnthropicBlock = {
      name: tool.name,
      input_schema: tool.parameters ?? { type: "object", properties: {} },
    };
    if (tool.description !== undefined) declaration.description = tool.description;
    if (tool.strict !== undefined) declaration.strict = tool.strict;
    return declaration;
  });
}

function mapChoiceType(choice: IRToolChoice): AnthropicBlock {
  switch (choice.type) {
    case "auto":
      return { type: "auto" };
    case "none":
      return { type: "none" };
    case "required":
      return { type: "any" };
    case "tool":
      return { type: "tool", name: choice.name };
  }
}

function buildToolChoice(
  choice: IRToolChoice | undefined,
  parallelToolCalls: boolean | undefined,
  hasTools: boolean,
): AnthropicBlock | undefined {
  const disableParallel = parallelToolCalls === false;
  if (choice === undefined) {
    if (!disableParallel || !hasTools) return undefined;
    return { type: "auto", disable_parallel_tool_use: true };
  }
  const result = mapChoiceType(choice);
  if (disableParallel && result.type !== "none") result.disable_parallel_tool_use = true;
  return result;
}

function mapEffort(effort: string): string {
  return EFFORT_MAP[effort.toLowerCase()] ?? "medium";
}

function buildThinking(request: IRRequest): AnthropicBlock | undefined {
  const effort = request.reasoning?.effort;
  if (effort === undefined || effort.toLowerCase() === "none") return undefined;
  return { type: "adaptive", display: "summarized" };
}

function buildOutputConfig(request: IRRequest): AnthropicBlock | undefined {
  const config: AnthropicBlock = {};
  const effort = request.reasoning?.effort;
  if (effort !== undefined && effort.toLowerCase() !== "none") {
    config.effort = mapEffort(effort);
  }
  const format = request.responseFormat;
  if (format?.type === "json_schema") {
    config.format = { type: "json_schema", schema: format.schema ?? { type: "object" } };
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

function applySampling(payload: AnthropicBlock, request: IRRequest): void {
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  if (request.topP !== undefined) payload.top_p = request.topP;
  if (request.topK !== undefined) payload.top_k = request.topK;
}

function buildPayload(
  request: IRRequest,
  provider: ProviderConfig,
  stream: boolean,
): AnthropicBlock {
  const payload: AnthropicBlock = {
    model: request.model,
    max_tokens: request.maxTokens ?? provider.defaultMaxTokens,
    messages: toWireMessages(buildMessages(request.messages)),
    stream,
  };
  const system = collectSystemText(request.instructions, request.messages);
  if (system.length > 0) payload.system = system;
  const tools = buildTools(request.tools);
  if (tools !== undefined) payload.tools = tools;
  const toolChoice = buildToolChoice(
    request.toolChoice,
    request.parallelToolCalls,
    tools !== undefined,
  );
  if (toolChoice !== undefined) payload.tool_choice = toolChoice;
  if (provider.sendSamplingParams) applySampling(payload, request);
  if (request.stop !== undefined && request.stop.length > 0) {
    payload.stop_sequences = request.stop;
  }
  const thinking = buildThinking(request);
  if (thinking !== undefined) payload.thinking = thinking;
  const outputConfig = buildOutputConfig(request);
  if (outputConfig !== undefined) payload.output_config = outputConfig;
  return payload;
}

export function buildAnthropicHeaders(
  target: ResolvedTarget,
  stream: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { ...target.provider.headers };
  if (target.apiKey !== undefined && target.apiKey.length > 0) {
    setHeader(headers, "x-api-key", target.apiKey);
  }
  setHeader(headers, "anthropic-version", target.provider.anthropicVersion);
  setHeader(headers, "content-type", "application/json");
  setHeader(headers, "accept", stream ? "text/event-stream" : "application/json");
  return headers;
}

export function buildAnthropicRequest(
  target: ResolvedTarget,
  request: IRRequest,
  options: { stream: boolean },
): UpstreamRequest {
  const baseUrl = target.provider.baseUrl.replace(/\/+$/, "");
  return {
    url: `${baseUrl}/messages`,
    headers: buildAnthropicHeaders(target, options.stream),
    body: JSON.stringify(buildPayload(request, target.provider, options.stream)),
  };
}
