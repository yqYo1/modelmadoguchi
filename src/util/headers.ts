/** Remove a header by name, case-insensitively. */
export function deleteHeader(headers: Record<string, string>, name: string): void {
  const lower = name.trim().toLowerCase();
  if (lower.length === 0) return;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

/** Set a header, replacing existing headers with the same name case-insensitively. */
export function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const headerName = name.trim();
  if (headerName.length === 0) return;
  deleteHeader(headers, headerName);
  headers[headerName] = value;
}

/** Merge `override` into `base`, replacing same-name headers case-insensitively. */
export function mergeHeaders(
  base: Readonly<Record<string, string>>,
  override: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = { ...base };
  for (const [name, value] of Object.entries(override)) setHeader(result, name, value);
  return result;
}
