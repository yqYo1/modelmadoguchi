import { describe, expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const README_PATH = join(ROOT, "README.md");
const AGENTS_PATH = join(ROOT, "AGENTS.md");
const DOCS_DIR = join(ROOT, "docs");
const INDEX_PATH = join(DOCS_DIR, "index.md");

const LINK_PATTERN = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const FENCED_CODE_PATTERN = /```[\s\S]*?```/g;

function isExternal(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target);
}

function localTarget(sourceFile: string, target: string): string | undefined {
  if (isExternal(target)) return undefined;
  const path = target.split("#")[0];
  if (path === undefined || path.length === 0) return undefined;
  return resolve(dirname(sourceFile), path);
}

function extractLinks(markdown: string): string[] {
  const withoutFences = markdown.replace(FENCED_CODE_PATTERN, "");
  const links: string[] = [];
  for (const match of withoutFences.matchAll(LINK_PATTERN)) {
    const target = match[1];
    if (target !== undefined) links.push(target);
  }
  return links;
}

async function isFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listMarkdownFiles(path)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(path);
    }
  }
  return files.toSorted((a, b) => a.localeCompare(b));
}

async function read(path: string): Promise<string> {
  return Bun.file(path).text();
}

async function docsPages(): Promise<string[]> {
  const files = await listMarkdownFiles(DOCS_DIR);
  return files.filter((path) => path !== INDEX_PATH);
}

interface LinkFailure {
  source: string;
  target: string;
}

async function findBrokenLinks(files: readonly string[]): Promise<LinkFailure[]> {
  const failures: LinkFailure[] = [];
  for (const source of files) {
    const content = await read(source);
    for (const target of extractLinks(content)) {
      const resolved = localTarget(source, target);
      if (resolved === undefined) continue;
      if (!(await isFile(resolved))) failures.push({ source, target });
    }
  }
  return failures;
}

describe("documentation", () => {
  test("README and docs link to existing local files", async () => {
    const files = [README_PATH, ...(await listMarkdownFiles(DOCS_DIR))];
    expect(await findBrokenLinks(files)).toEqual([]);
  });

  test("AGENTS.md links to existing local files", async () => {
    expect(await findBrokenLinks([AGENTS_PATH])).toEqual([]);
  });

  test("README and docs do not reference AGENTS.md", async () => {
    const files = [README_PATH, ...(await listMarkdownFiles(DOCS_DIR))];
    const offenders: string[] = [];
    for (const file of files) {
      const content = await read(file);
      if (content.toLowerCase().includes("agents.md")) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("docs/index.md lists every documentation page", async () => {
    const index = await read(INDEX_PATH);
    const linked = new Set<string>();
    for (const target of extractLinks(index)) {
      const resolved = localTarget(INDEX_PATH, target);
      if (resolved !== undefined) linked.add(resolved);
    }
    const missing = (await docsPages()).filter((page) => !linked.has(page));
    expect(missing).toEqual([]);
  });

  test("README links to the documentation index", async () => {
    const readme = await read(README_PATH);
    const linked = new Set<string>();
    for (const target of extractLinks(readme)) {
      const resolved = localTarget(README_PATH, target);
      if (resolved !== undefined) linked.add(resolved);
    }
    expect(linked.has(INDEX_PATH)).toBe(true);
  });
});
