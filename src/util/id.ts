/**
 * Generate a prefixed, URL-safe identifier. Prefixes usually include their
 * own separator, e.g. `newId("resp_")` or `newId("chatcmpl-")`.
 */
export function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;
}
