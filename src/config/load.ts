import { ConfigError, parseConfig, type ConfigParseResult } from "./schema";

export interface LoadConfigOptions {
  path: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export function resolveConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env.MODELMADOGUCHI_CONFIG ?? "modelmadoguchi.toml";
}

export async function loadConfig(options: LoadConfigOptions): Promise<ConfigParseResult> {
  const env = options.env ?? process.env;
  const path = options.path;
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Failed to read config file "${path}": ${message}`);
  }
  if (path.endsWith(".toml")) {
    let raw: unknown;
    try {
      raw = Bun.TOML.parse(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ConfigError(`Invalid TOML in "${path}": ${message}`);
    }
    return parseConfig(raw, { env });
  }
  if (path.endsWith(".ts") || path.endsWith(".js") || path.endsWith(".mjs")) {
    throw new ConfigError(
      `JavaScript/TypeScript config files are not supported yet (${path}); use a TOML file.`,
    );
  }
  throw new ConfigError(`Unsupported config file type: "${path}" (expected .toml)`);
}
