export interface CsvTable {
  header: string[];
  rows: string[][];
}

interface CsvState {
  rows: string[][];
  row: string[];
  cell: string;
  inQuotes: boolean;
}

function pushCell(state: CsvState): void {
  state.row.push(state.cell);
  state.cell = "";
}

function endRow(state: CsvState): void {
  pushCell(state);
  state.rows.push(state.row);
  state.row = [];
}

function consumeQuoted(state: CsvState, input: string, index: number): number {
  const char = input[index] ?? "";
  if (char !== '"') {
    state.cell += char;
    return index;
  }
  if (input[index + 1] === '"') {
    state.cell += '"';
    return index + 1;
  }
  state.inQuotes = false;
  return index;
}

function consumeUnquoted(state: CsvState, input: string, index: number): number {
  const char = input[index] ?? "";
  if (char === '"') {
    state.inQuotes = true;
  } else if (char === ",") {
    pushCell(state);
  } else if (char === "\r" || char === "\n") {
    endRow(state);
    if (char === "\r" && input[index + 1] === "\n") return index + 1;
  } else {
    state.cell += char;
  }
  return index;
}

/**
 * Parse RFC 4180-style CSV text (quoted cells, escaped quotes, CRLF, optional
 * UTF-8 BOM). Empty lines are dropped.
 */
export function parseCsvRows(text: string): string[][] {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const state: CsvState = { rows: [], row: [], cell: "", inQuotes: false };
  for (let index = 0; index < input.length; index += 1) {
    index = state.inQuotes
      ? consumeQuoted(state, input, index)
      : consumeUnquoted(state, input, index);
  }
  if (state.cell.length > 0 || state.row.length > 0) endRow(state);
  return state.rows.filter((line) => line.some((value) => value.length > 0));
}

export function parseCsvTable(text: string): CsvTable | undefined {
  const rows = parseCsvRows(text);
  const header = rows[0];
  if (header === undefined) return undefined;
  return { header: header.map((value) => value.trim()), rows: rows.slice(1) };
}
