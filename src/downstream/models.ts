export function formatModelsResponse(
  ids: readonly string[],
  created: number,
): Record<string, unknown> {
  return {
    object: "list",
    data: ids.map((id) => ({ id, object: "model", created, owned_by: "modelmadoguchi" })),
  };
}
