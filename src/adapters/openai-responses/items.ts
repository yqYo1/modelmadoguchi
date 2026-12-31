import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type {
  IROpaqueState,
  IRContentPart,
  IRFinishReason,
  IRReasoningPart,
  IRToolCallPart,
} from "../../ir/types";
import { getString, isRecord } from "../../util/json";

function normalizeArguments(value: unknown): string {
  if (typeof value === "string") return value.length > 0 ? value : "{}";
  if (value === undefined || value === null) return "{}";
  return stringifyToolArguments(value);
}

function extractTexts(value: unknown): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (!Array.isArray(value)) return [];
  const texts: string[] = [];
  for (const rawPart of value) {
    if (!isRecord(rawPart)) continue;
    const text = getString(rawPart, "text");
    if (text !== undefined) texts.push(text);
  }
  return texts;
}

function buildReasoningOpaque(item: Record<string, unknown>): IROpaqueState | undefined {
  const itemId = getString(item, "id");
  const encrypted = getString(item, "encrypted_content");
  if (itemId === undefined && encrypted === undefined) return undefined;
  const state: { itemId?: string; encryptedContent?: string } = {};
  if (itemId !== undefined) state.itemId = itemId;
  if (encrypted !== undefined) state.encryptedContent = encrypted;
  return { openaiResponses: state };
}

function parseReasoningItem(item: Record<string, unknown>): IRReasoningPart | undefined {
  const text = [...extractTexts(item.summary), ...extractTexts(item.content)].join("\n");
  const opaque = buildReasoningOpaque(item);
  if (text.length === 0 && opaque === undefined) return undefined;
  const part: IRReasoningPart = { type: "reasoning", text };
  if (opaque !== undefined) part.opaque = opaque;
  return part;
}

function parseFunctionCallItem(item: Record<string, unknown>): IRToolCallPart | undefined {
  const name = getString(item, "name");
  if (name === undefined || name.length === 0) return undefined;
  const id = getString(item, "call_id") ?? getString(item, "id");
  return {
    type: "tool_call",
    id: ensureToolCallId(id, "call_"),
    name,
    arguments: normalizeArguments(item.arguments),
  };
}

function outputPartText(rawPart: unknown): string {
  if (!isRecord(rawPart)) return "";
  const partType = getString(rawPart, "type");
  if (partType === "output_text" || partType === "text") {
    return getString(rawPart, "text") ?? "";
  }
  if (partType === "refusal") {
    return getString(rawPart, "refusal") ?? getString(rawPart, "text") ?? "";
  }
  return "";
}

function messageText(item: Record<string, unknown>): string {
  const content = item.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(outputPartText).join("");
}

function appendOutputItem(parts: IRContentPart[], item: Record<string, unknown>): void {
  const type = getString(item, "type");
  if (type === "message") {
    const text = messageText(item);
    if (text.length > 0) parts.push({ type: "text", text });
  } else if (type === "function_call") {
    const call = parseFunctionCallItem(item);
    if (call !== undefined) parts.push(call);
  } else if (type === "reasoning") {
    const reasoning = parseReasoningItem(item);
    if (reasoning !== undefined) parts.push(reasoning);
  }
}

/** Parse a Responses `output` array into ordered IR content parts. */
export function parseResponsesOutput(output: readonly unknown[]): IRContentPart[] {
  const parts: IRContentPart[] = [];
  for (const item of output) {
    if (!isRecord(item)) continue;
    appendOutputItem(parts, item);
  }
  return parts;
}

/** Read `incomplete_details.reason` from a raw Responses response object. */
export function incompleteReasonOf(response: Record<string, unknown>): string | undefined {
  const details = response.incomplete_details;
  if (!isRecord(details)) return undefined;
  return getString(details, "reason");
}

/**
 * Derive the IR finish reason from a Responses `status` and
 * `incomplete_details.reason`, plus whether output function calls exist.
 */
export function deriveFinishReason(
  status: string | undefined,
  incompleteReason: string | undefined,
  hasToolCalls: boolean,
): IRFinishReason {
  if (status === "incomplete") {
    if (incompleteReason === "max_output_tokens") return "length";
    if (incompleteReason === "content_filter") return "content_filter";
    return "other";
  }
  if (status === "failed" || status === "cancelled") return "other";
  return hasToolCalls ? "tool_calls" : "stop";
}
