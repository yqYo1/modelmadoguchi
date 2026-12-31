import { toResponsesStatus } from "../../ir/finish";
import type { IRContentPart, IRFinishReason, IRResponse, IRUsage } from "../../ir/types";
import { newId } from "../../util/id";

export interface ResponsesContext {
  id: string;
  createdAt: number;
  model: string;
  previousResponseId?: string;
  store?: boolean;
}

/** Map IR usage onto the raw Responses `usage` object (zeros when absent). */
export function mapResponsesUsage(usage: IRUsage | undefined): Record<string, unknown> {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  return {
    input_tokens: inputTokens,
    input_tokens_details: {
      cached_tokens: usage?.cachedInputTokens ?? 0,
      cache_write_tokens: usage?.cacheWriteTokens ?? 0,
    },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: usage?.reasoningTokens ?? 0 },
    total_tokens: usage?.totalTokens ?? inputTokens + outputTokens,
  };
}

/** Build a completed reasoning output item with a fixed item id. */
export function createReasoningOutputItem(
  id: string,
  text: string,
  encryptedContent?: string,
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id,
    type: "reasoning",
    summary: text.length > 0 ? [{ type: "summary_text", text }] : [],
    status: "completed",
  };
  if (encryptedContent !== undefined) item.encrypted_content = encryptedContent;
  return item;
}

/** Build a completed assistant message output item with a fixed item id. */
export function createMessageOutputItem(id: string, text: string): Record<string, unknown> {
  return {
    id,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  };
}

/** Build a completed function_call output item with a fixed item id. */
export function createFunctionCallOutputItem(
  id: string,
  callId: string,
  name: string,
  args: string,
): Record<string, unknown> {
  return {
    id,
    type: "function_call",
    call_id: callId,
    name,
    arguments: args,
    status: "completed",
  };
}

/**
 * Wrap output items in the raw Responses response envelope. Used by both the
 * non-streaming formatter and the streaming writer so the final streamed
 * `response.completed` object matches the events emitted earlier.
 */
export function buildResponsesEnvelope(
  context: ResponsesContext,
  output: Record<string, unknown>[],
  finishReason: IRFinishReason,
  usage: IRUsage | undefined,
): Record<string, unknown> {
  const status = toResponsesStatus(finishReason);
  const envelope: Record<string, unknown> = {
    id: context.id,
    object: "response",
    created_at: context.createdAt,
    status: status.status,
    error: null,
    incomplete_details:
      status.incompleteReason === undefined ? null : { reason: status.incompleteReason },
    instructions: null,
    model: context.model,
    output,
    usage: mapResponsesUsage(usage),
  };
  if (context.previousResponseId !== undefined) {
    envelope.previous_response_id = context.previousResponseId;
  }
  if (context.store !== undefined) envelope.store = context.store;
  return envelope;
}

function outputItemFromPart(part: IRContentPart): Record<string, unknown> | undefined {
  switch (part.type) {
    case "reasoning":
      return createReasoningOutputItem(
        newId("rs_"),
        part.text,
        part.opaque?.openaiResponses?.encryptedContent,
      );
    case "text":
      return createMessageOutputItem(newId("msg_"), part.text);
    case "tool_call":
      return createFunctionCallOutputItem(newId("fc_"), part.id, part.name, part.arguments);
    default:
      return undefined;
  }
}

/**
 * Format an IR response as a raw OpenAI Responses object. Note that
 * `output_text` is an SDK-only convenience field and is intentionally absent.
 */
export function formatResponsesResponse(
  response: IRResponse,
  context: ResponsesContext,
): Record<string, unknown> {
  const output: Record<string, unknown>[] = [];
  for (const part of response.content) {
    const item = outputItemFromPart(part);
    if (item !== undefined) output.push(item);
  }
  return buildResponsesEnvelope(context, output, response.finishReason, response.usage);
}
