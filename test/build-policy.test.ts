import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_NIX = join(ROOT, "default.nix");

function nixBuildLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.includes("bun build src/index.ts"));
  return line?.trim() ?? "";
}

describe("build policy", () => {
  test("Nix build produces a production JIT executable, not AOT", async () => {
    const nix = await Bun.file(DEFAULT_NIX).text();
    const buildLine = nixBuildLine(nix);
    expect(buildLine).toContain("bun build src/index.ts");
    expect(buildLine).toContain("--compile");
    expect(buildLine).toContain("--production");
    expect(buildLine).toContain("--outfile modelmadoguchi");
    expect(buildLine).not.toContain("--aot");
    expect(buildLine).not.toContain("--bytecode");
    expect(buildLine).not.toMatch(/\bbun compile\b/);
  });
});
