import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../src/config/schema";
import { parseArgs } from "../src/index";

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("Expected a ConfigError to be thrown");
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: readonly string[]): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, "src/index.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("parseArgs", () => {
  test("returns defaults with no arguments", () => {
    expect(parseArgs([])).toEqual({ help: false, version: false });
  });

  test("parses help and version flags", () => {
    expect(parseArgs(["--help"])).toEqual({ help: true, version: false });
    expect(parseArgs(["-h"])).toEqual({ help: true, version: false });
    expect(parseArgs(["--version"])).toEqual({ help: false, version: true });
    expect(parseArgs(["-v"])).toEqual({ help: false, version: true });
  });

  test("parses config, host and port options in both forms", () => {
    expect(parseArgs(["--config", "a.toml", "--host", "0.0.0.0", "--port", "9000"])).toEqual({
      help: false,
      version: false,
      configPath: "a.toml",
      host: "0.0.0.0",
      port: 9000,
    });
    expect(parseArgs(["--config=b.toml", "--host=127.0.0.1", "--port=8080"])).toEqual({
      help: false,
      version: false,
      configPath: "b.toml",
      host: "127.0.0.1",
      port: 8080,
    });
  });

  test("rejects missing values, unknown options and invalid ports", () => {
    expect(errorOf(() => parseArgs(["--config"])).message).toBe("Missing value for --config");
    expect(errorOf(() => parseArgs(["--host"])).message).toBe("Missing value for --host");
    expect(errorOf(() => parseArgs(["--port"])).message).toBe("Missing value for --port");
    expect(errorOf(() => parseArgs(["--bogus"])).message).toBe("Unknown option: --bogus");
    expect(errorOf(() => parseArgs(["--port", "0"])).message).toBe("Invalid port: 0");
    expect(errorOf(() => parseArgs(["--port", "70000"])).message).toBe("Invalid port: 70000");
    expect(errorOf(() => parseArgs(["--port", "abc"])).message).toBe("Invalid port: abc");
    expect(errorOf(() => parseArgs(["--port", "1.5"])).message).toBe("Invalid port: 1.5");
  });
});

describe("CLI process behavior", () => {
  let tempDir = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "modelmadoguchi-cli-"));
  });

  afterAll(async () => {
    if (tempDir.length > 0) await rm(tempDir, { recursive: true, force: true });
  });

  test("--help prints usage and exits 0", async () => {
    const result = await runCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ModelMadoguchi 0.1.0");
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("--config");
    expect(result.stderr).toBe("");
  });

  test("--version prints the version and exits 0", async () => {
    const result = await runCli(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("0.1.0");
    expect(result.stderr).toBe("");
  });

  test("unknown options exit 1 with an error on stderr", async () => {
    const result = await runCli(["--bogus"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unknown option: --bogus");
    expect(result.stdout).toBe("");
  });

  test("a missing config file exits 1 with an error on stderr", async () => {
    const missing = join(tempDir, "missing.toml");
    const result = await runCli(["--config", missing]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Failed to read config file");
    expect(result.stderr).toContain(missing);
    expect(result.stdout).toBe("");
  });

  test("an invalid config exits 1 with a validation error", async () => {
    const path = join(tempDir, "invalid.toml");
    await writeFile(path, ["[auth]", "api_keys = []", ""].join("\n"), "utf8");
    const result = await runCli(["--config", path]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No downstream API keys configured");
    expect(result.stdout).toBe("");
  });

  test("invalid TOML exits 1 with a parse error", async () => {
    const path = join(tempDir, "broken.toml");
    await writeFile(path, "[auth\napi_keys = [", "utf8");
    const result = await runCli(["--config", path]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Invalid TOML");
    expect(result.stdout).toBe("");
  });
});
