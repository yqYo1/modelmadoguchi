import { createApp } from "./app";
import { loadConfig, resolveConfigPath } from "./config/load";
import { ConfigError, type ConfigParseResult } from "./config/schema";
import { missingApiKeyWarnings } from "./routing/resolve";
import { createLogger } from "./server/log";

const VERSION = "0.1.0";

const USAGE = `ModelMadoguchi ${VERSION} — multi-provider LLM reverse proxy

Usage:
  modelmadoguchi [options]

Options:
  --config <path>   Path to TOML config (default: $MODELMADOGUCHI_CONFIG or ./modelmadoguchi.toml)
  --host <host>     Bind host (default: config server.host or 127.0.0.1)
  --port <port>     Bind port (default: config server.port or 8787)
  --help, -h        Show this help
  --version, -v     Show version

Environment:
  MODELMADOGUCHI_CONFIG     Config file path
  MODELMADOGUCHI_API_KEYS   Comma-separated downstream API keys (overrides [auth] api_keys)
`;

interface CliOptions {
  configPath?: string;
  host?: string;
  port?: number;
  help: boolean;
  version: boolean;
}

function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new ConfigError(`Missing value for ${flag}`);
  return value;
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`Invalid port: ${raw}`);
  }
  return port;
}

function splitFlag(arg: string): { flag: string; inlineValue?: string } {
  const equals = arg.indexOf("=");
  if (equals === -1) return { flag: arg };
  return { flag: arg.slice(0, equals), inlineValue: arg.slice(equals + 1) };
}

function applyValueOption(
  flag: string,
  inlineValue: string | undefined,
  argv: readonly string[],
  index: number,
  options: CliOptions,
): number {
  if (flag !== "--config" && flag !== "--host" && flag !== "--port") {
    throw new ConfigError(`Unknown option: ${flag}`);
  }
  const value = inlineValue ?? takeValue(argv, index, flag);
  if (flag === "--config") options.configPath = value;
  else if (flag === "--host") options.host = value;
  else options.port = parsePort(value);
  return inlineValue === undefined ? 1 : 0;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    const { flag, inlineValue } = splitFlag(arg);
    if (flag === "--help" || flag === "-h") options.help = true;
    else if (flag === "--version" || flag === "-v") options.version = true;
    else index += applyValueOption(flag, inlineValue, argv, index, options);
  }
  return options;
}

function printWarnings(
  result: ConfigParseResult,
  env: Readonly<Record<string, string | undefined>>,
): void {
  const logger = createLogger();
  for (const warning of result.warnings) logger.warn(`warning: ${warning}`);
  for (const warning of missingApiKeyWarnings(result.config, env))
    logger.warn(`warning: ${warning}`);
}

async function main(argv: readonly string[]): Promise<void> {
  const logger = createLogger();
  let cli: CliOptions;
  try {
    cli = parseArgs(argv);
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  if (cli.help) {
    console.info(USAGE);
    return;
  }
  if (cli.version) {
    console.info(VERSION);
    return;
  }
  const env = process.env;
  const configPath = cli.configPath ?? resolveConfigPath(env);
  let result: ConfigParseResult;
  try {
    result = await loadConfig({ path: configPath, env });
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  printWarnings(result, env);
  const host = cli.host ?? result.config.server.host;
  const port = cli.port ?? result.config.server.port;
  const app = createApp({ config: result.config, env });
  const server = Bun.serve({ hostname: host, port, fetch: app.fetch, idleTimeout: 0 });
  logger.info(`ModelMadoguchi ${VERSION} listening on http://${host}:${server.port}`);
  const shutdown = (signal: string): void => {
    logger.info(`Received ${signal}; shutting down.`);
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export { parseArgs, main };
