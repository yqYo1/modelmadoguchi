import {
  isReasoningPart,
  isTextPart,
  isToolCallPart,
  reasoningOf,
  textOf,
  toolCallParts,
} from "../../ir/content";
import type { ChatFinishReason } from "../../ir/finish";
import { toChatFinishReason } from "../../ir/finish";
import type { IRFinishReason, IRResponse, IRToolCallPart, IRUsage } from "../../ir/types";

export interface ChatResponseContext {
  id: string;
  created: number;
  model: string;
}

export function resolveChatFinishReason(
  reason: IRFinishReason,
  hasToolCalls: boolean,
): ChatFinishReason {
  if (reason === "length") return "length";
  if (reason === "content_filter") return "content_filter";
  if (hasToolCalls) return "tool_calls";
  return toChatFinishReason(reason);
}

export function formatChatUsage(usage: IRUsage): Record<string, unknown> {
  const promptTokens = usage.inputTokens ?? 0;
  const completionTokens = usage.outputTokens ?? 0;
  const formatted: Record<string, unknown> = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: usage.totalTokens ?? promptTokens + completionTokens,
  };
  const promptDetails: Record<string, unknown> = {};
  if (usage.cachedInputTokens !== undefined) promptDetails.cached_tokens = usage.cachedInputTokens;
  if (usage.cacheWriteTokens !== undefined) {
    promptDetails.cache_write_tokens = usage.cacheWriteTokens;
  }
  if (Object.keys(promptDetails).length > 0) formatted.prompt_tokens_details = promptDetails;
  if (usage.reasoningTokens !== undefined) {
    formatted.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
  }
  return formatted;
}

function formatToolCalls(parts: readonly IRToolCallPart[]): Record<string, unknown>[] {
  return parts.map((part) => ({
    id: part.id,
    type: "function",
    function: { name: part.name, arguments: part.arguments },
  }));
}

function formatAssistantMessage(response: IRResponse): Record<string, unknown> {
  const message: Record<string, unknown> = {
    role: "assistant",
    content: response.content.some(isTextPart) ? textOf(response.content) : null,
  };
  if (response.content.some(isReasoningPart)) {
    message.reasoning_content = reasoningOf(response.content);
  }
  const toolCalls = toolCallParts(response.content);
  if (toolCalls.length > 0) message.tool_calls = formatToolCalls(toolCalls);
  return message;
}

export function formatChatResponse(
  response: IRResponse,
  context: ChatResponseContext,
): Record<string, unknown> {
  const hasToolCalls = response.content.some(isToolCallPart);
  const formatted: Record<string, unknown> = {
    id: context.id,
    object: "chat.completion",
    created: context.created,
    model: context.model,
    choices: [
      {
        index: 0,
        message: formatAssistantMessage(response),
        finish_reason: resolveChatFinishReason(response.finishReason, hasToolCalls),
      },
    ],
  };
  if (response.usage !== undefined) formatted.usage = formatChatUsage(response.usage);
  return formatted;
}
