import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type { IRContentPart } from "../../ir/types";
import { getArray, getBoolean, getNumber, getRecord, getString, isRecord } from "../../util/json";

export function firstCandidate(
  payload: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const candidates = getArray(payload, "candidates");
  if (candidates === undefined) return undefined;
  let fallback: Record<string, unknown> | undefined;
  for (const raw of candidates) {
    if (!isRecord(raw)) continue;
    if (getNumber(raw, "index") === 0) return raw;
    fallback ??= raw;
  }
  return fallback;
}

export function isPromptBlocked(payload: Record<string, unknown>): boolean {
  const feedback = getRecord(payload, "promptFeedback");
  if (feedback === undefined) return false;
  const reason = getString(feedback, "blockReason");
  return reason !== undefined && reason.length > 0;
}

function parseFunctionCall(call: Record<string, unknown>): IRContentPart {
  return {
    type: "tool_call",
    id: ensureToolCallId(getString(call, "id")),
    name: getString(call, "name") ?? "",
    arguments: stringifyToolArguments(call.args),
  };
}

function parseThoughtPart(part: Record<string, unknown>, text: string): IRContentPart | undefined {
  const signature = getString(part, "thoughtSignature");
  if (text.length === 0 && signature === undefined) return undefined;
  if (signature === undefined) return { type: "reasoning", text };
  return { type: "reasoning", text, opaque: { google: { thoughtSignature: signature } } };
}

function parsePart(part: Record<string, unknown>): IRContentPart | undefined {
  const functionCall = getRecord(part, "functionCall");
  if (functionCall !== undefined) return parseFunctionCall(functionCall);
  const text = getString(part, "text");
  if (text === undefined) return undefined;
  if (getBoolean(part, "thought") === true) return parseThoughtPart(part, text);
  return text.length > 0 ? { type: "text", text } : undefined;
}

export function parseGoogleContent(
  candidate: Record<string, unknown> | undefined,
): IRContentPart[] {
  if (candidate === undefined) return [];
  const content = getRecord(candidate, "content");
  if (content === undefined) return [];
  const parts = getArray(content, "parts") ?? [];
  const result: IRContentPart[] = [];
  for (const raw of parts) {
    if (!isRecord(raw)) continue;
    const part = parsePart(raw);
    if (part !== undefined) result.push(part);
  }
  return result;
}
