import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DOCKERFILE = join(ROOT, "Dockerfile");
const DOCKERIGNORE = join(ROOT, ".dockerignore");

function nonCommentLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function fromReferences(dockerfile: string): string[] {
  return nonCommentLines(dockerfile)
    .filter((line) => /^FROM\s/i.test(line))
    .map((line) => line.split(/\s+/)[1] ?? "");
}

function hasRegistryHost(reference: string): boolean {
  const name = reference.split("@")[0] ?? "";
  const first = name.split("/")[0] ?? "";
  return first.includes(".") || first.includes(":") || first === "localhost";
}

function isDigestPinned(reference: string): boolean {
  return /@sha256:[0-9a-f]{64}$/.test(reference);
}

describe("container image", () => {
  test("base images are fully qualified and digest-pinned", async () => {
    const dockerfile = await Bun.file(DOCKERFILE).text();
    const references = fromReferences(dockerfile);
    expect(references.length).toBeGreaterThanOrEqual(2);
    for (const reference of references) {
      expect(hasRegistryHost(reference)).toBe(true);
      expect(isDigestPinned(reference)).toBe(true);
    }
  });

  test("builder stage uses Nix and runtime stage uses distroless", async () => {
    const dockerfile = await Bun.file(DOCKERFILE).text();
    expect(dockerfile).toMatch(/^FROM\s+docker\.io\/nixos\/nix:\S+\s+AS\s+builder$/m);
    expect(dockerfile).toContain("nix build");
    expect(dockerfile).toContain(".#container-payload");
    expect(dockerfile).toMatch(
      /^FROM\s+gcr\.io\/distroless\/base-debian12:nonroot@sha256:[0-9a-f]{64}$/m,
    );
    expect(dockerfile).toMatch(/^COPY --from=builder \S+ \/usr\/local\/bin\/modelmadoguchi$/m);
    expect(dockerfile).toMatch(/^USER nonroot:nonroot$/m);
    expect(dockerfile).toMatch(/^ENV NODE_ENV=production$/m);
    expect(dockerfile).toMatch(
      /^ENV MODELMADOGUCHI_CONFIG=\/etc\/modelmadoguchi\/modelmadoguchi\.toml$/m,
    );
  });

  test("dockerignore excludes local state and secrets", async () => {
    const ignore = await Bun.file(DOCKERIGNORE).text();
    const entries = nonCommentLines(ignore);
    for (const required of [".git", ".env", ".env.*", "modelmadoguchi.toml", "node_modules"]) {
      expect(entries).toContain(required);
    }
  });
});
