import { GatewayError } from "../../errors";
import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type { IRContentPart, IRResponse } from "../../ir/types";
import { getArray, getRecord, getString, isRecord } from "../../util/json";
import { anthropicErrorFromJson } from "./error";
import { mapAnthropicStopReason } from "./finish";
import { parseAnthropicUsage } from "./usage";

function malformedResponse(detail: string): GatewayError {
  return new GatewayError({
    status: 502,
    message: `[anthropic] Invalid Messages response: ${detail}`,
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

function parseThinkingBlock(block: Record<string, unknown>): IRContentPart | undefined {
  const text = getString(block, "thinking") ?? "";
  const signature = getString(block, "signature");
  if (signature === undefined) {
    return text.length > 0 ? { type: "reasoning", text } : undefined;
  }
  return { type: "reasoning", text, opaque: { anthropic: { signature } } };
}

function parseRedactedThinkingBlock(block: Record<string, unknown>): IRContentPart | undefined {
  const data = getString(block, "data");
  if (data === undefined) return undefined;
  return { type: "reasoning", text: "", opaque: { anthropic: { redactedData: data } } };
}

function parseContentBlock(block: Record<string, unknown>): IRContentPart | undefined {
  const type = getString(block, "type");
  if (type === "text") {
    const text = getString(block, "text") ?? "";
    return text.length > 0 ? { type: "text", text } : undefined;
  }
  if (type === "tool_use") {
    return {
      type: "tool_call",
      id: ensureToolCallId(getString(block, "id")),
      name: getString(block, "name") ?? "",
      arguments: stringifyToolArguments(block.input),
    };
  }
  if (type === "thinking") return parseThinkingBlock(block);
  if (type === "redacted_thinking") return parseRedactedThinkingBlock(block);
  return undefined;
}

function parseContent(blocks: readonly unknown[]): IRContentPart[] {
  const content: IRContentPart[] = [];
  for (const raw of blocks) {
    if (!isRecord(raw)) continue;
    const part = parseContentBlock(raw);
    if (part !== undefined) content.push(part);
  }
  return content;
}

/** Parse a non-streaming Anthropic Messages response into IR. */
export function parseAnthropicResponse(json: unknown): IRResponse {
  if (!isRecord(json)) throw malformedResponse("body is not a JSON object");
  if (isRecord(json.error)) throw anthropicErrorFromJson(json);
  if (json.type === "error") throw malformedResponse("error payload without error details");
  const blocks = getArray(json, "content");
  if (blocks === undefined) throw malformedResponse("missing content array");
  const content = parseContent(blocks);
  const hasToolCalls = content.some((part) => part.type === "tool_call");
  const response: IRResponse = {
    content,
    finishReason: mapAnthropicStopReason(getString(json, "stop_reason"), hasToolCalls),
  };
  const id = getString(json, "id");
  if (id !== undefined) response.id = id;
  const model = getString(json, "model");
  if (model !== undefined) response.model = model;
  const usage = parseAnthropicUsage(getRecord(json, "usage"));
  if (usage !== undefined) response.usage = usage;
  return response;
}
