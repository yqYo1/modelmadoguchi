import { isRecord, parseJson } from "../util/json";
import { newId } from "../util/id";

export function parseToolArguments(argumentsText: string): Record<string, unknown> {
  const parsed = parseJson(argumentsText);
  return isRecord(parsed) ? parsed : {};
}

export function stringifyToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "{}";
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

export function ensureToolCallId(id: string | undefined, prefix = "call_"): string {
  if (id !== undefined && id.length > 0) return id;
  return newId(prefix);
}

export function sanitizeToolId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  return sanitized.length > 0 ? sanitized : "tool_call";
}

/**
 * Anthropic requires tool ids to match `^[a-zA-Z0-9_-]+$`. This mapper keeps
 * a stable, collision-free mapping for one request so tool_use and
 * tool_result ids stay correlated.
 */
export function createToolIdMapper(): (id: string) => string {
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  return (id: string): string => {
    const existing = mapped.get(id);
    if (existing !== undefined) return existing;
    const base = sanitizeToolId(id);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    mapped.set(id, candidate);
    used.add(candidate);
    return candidate;
  };
}

/**
 * Gemini's `functionResponse.response` must be an object. A JSON object
 * tool result is passed through; anything else is wrapped in `{ result }`.
 */
export function toolResultAsObject(text: string): Record<string, unknown> {
  const parsed = parseJson(text);
  return isRecord(parsed) ? parsed : { result: text };
}
