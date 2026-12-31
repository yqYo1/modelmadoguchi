import { fileURLToPath } from "node:url";
import { CONFIG_SCHEMA_FILE, renderConfigSchema } from "./json-schema";

const USAGE = `Generate the ModelMadoguchi configuration JSON Schema.

Usage:
  bun run schema [options]

Options:
  --check           Exit non-zero when the schema file is missing or stale
  --output <path>   Schema path (default: modelmadoguchi.schema.json)
  --help, -h        Show this help
`;

export interface GenerateSchemaOptions {
  check: boolean;
  help: boolean;
  output?: string;
}

export function defaultSchemaPath(): string {
  return fileURLToPath(new URL(`../../${CONFIG_SCHEMA_FILE}`, import.meta.url));
}

function splitFlag(arg: string): { flag: string; inlineValue?: string } {
  const equals = arg.indexOf("=");
  if (equals === -1) return { flag: arg };
  return { flag: arg.slice(0, equals), inlineValue: arg.slice(equals + 1) };
}

function outputValue(
  inlineValue: string | undefined,
  argv: readonly string[],
  index: number,
): { value: string; consumed: number } {
  const value = inlineValue ?? argv[index + 1];
  if (value === undefined || value.length === 0) throw new Error("Missing value for --output");
  return { value, consumed: inlineValue === undefined ? 1 : 0 };
}

export function parseGenerateSchemaArgs(argv: readonly string[]): GenerateSchemaOptions {
  const options: GenerateSchemaOptions = { check: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    const { flag, inlineValue } = splitFlag(arg);
    if (flag === "--help" || flag === "-h") {
      options.help = true;
    } else if (flag === "--check") {
      options.check = true;
    } else if (flag === "--output") {
      const parsed = outputValue(inlineValue, argv, index);
      options.output = parsed.value;
      index += parsed.consumed;
    } else {
      throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

async function checkSchema(path: string, expected: string): Promise<number> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    console.error(`Config schema is missing at ${path}. Run "bun run schema" to generate it.`);
    return 1;
  }
  const actual = await file.text();
  if (actual === expected) {
    console.info(`Config schema at ${path} is up to date.`);
    return 0;
  }
  console.error(`Config schema at ${path} is out of date. Run "bun run schema" to regenerate it.`);
  return 1;
}

async function writeSchema(path: string, content: string): Promise<number> {
  try {
    await Bun.write(path, content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to write config schema to ${path}: ${message}`);
    return 1;
  }
  console.info(`Wrote config schema to ${path}`);
  return 0;
}

export async function generateSchema(options: GenerateSchemaOptions): Promise<number> {
  const outputPath = options.output ?? defaultSchemaPath();
  const rendered = renderConfigSchema();
  if (options.check) return checkSchema(outputPath, rendered);
  return writeSchema(outputPath, rendered);
}

async function main(argv: readonly string[]): Promise<void> {
  let options: GenerateSchemaOptions;
  try {
    options = parseGenerateSchemaArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    console.info(USAGE);
    return;
  }
  process.exitCode = await generateSchema(options);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
