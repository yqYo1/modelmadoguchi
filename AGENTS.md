# AGENTS.md

## Scope

ModelMadoguchi is a small multi-provider LLM reverse proxy (Bun + TypeScript +
Hono). `README.md` is the project overview. `docs/` holds the shared
documentation for humans and agents; `docs/index.md` is its entry point. This
file holds durable operating rules for agents only and is not mentioned in
`README.md` or `docs/`.

## Documentation

- `README.md` stays an overview: what the project is, high-level capabilities,
  and links into `docs/`.
- `docs/` is the single home for user-facing behavior, configuration, API,
  architecture, development, and limitations. Keep one home per fact; link
  instead of repeating.
- Update the relevant `docs/` page when user-facing behavior or configuration
  changes. Keep `docs/index.md` complete.
- Never mention or link to `AGENTS.md` from `README.md` or `docs/`. Agents
  receive this file from the harness; human-facing docs must stand on their own.
- `test/docs.test.ts` checks internal docs links, index coverage, and that
  README/docs do not reference `AGENTS.md`.

## Where to look

Start at [docs/index.md](docs/index.md). Key pages:

- [Architecture and extension rules](docs/architecture.md)
- [Configuration contract and CLI/environment](docs/configuration.md)
- [Lint/type rules, testing, config schema, dependency updates, Git workflow](docs/development.md)
- [Current limitations](docs/limitations.md)

## Commands

```sh
nix develop                 # toolchain: bun, biome, treefmt, tombi, typos, actionlint, ...
bun install --frozen-lockfile
bun run dev                 # watch mode
bun run start               # run the proxy
bun run lint                # biome lint .
bun run format              # biome format --write .
bun run typecheck           # bun check
bun test                    # bun test
bun run schema              # regenerate modelmadoguchi.schema.json locally
bun run schema:check        # local check; CI does not gate on committed schema
bun run verify              # lint + typecheck + test
nix fmt                     # format/lint Nix, TOML, TS/JS/JSON/MD/YAML, shell, workflows, typos
nix flake check             # formatting, lint, typecheck, tests, schema, tombi, build, smoke, container
nix build                   # compiled binary
nix run . -- --help         # run the artifact
```

Run the narrowest relevant check first, then `bun run verify` and
`nix flake check` before handing work back. Do not claim a check passed without
running it.

## Architecture

Read [docs/architecture.md](docs/architecture.md) for the code layout and request
flow. Put provider-specific wire translation in `src/adapters/<kind>/` behind
`UpstreamAdapter`; adapters see only IR types. Keep `src/app.ts` and
`src/downstream/` provider-agnostic.

## Configuration compatibility

Preserve the contract in [docs/configuration.md](docs/configuration.md):
unknown or not-yet-supported config keys are ignored with a warning and the
server still starts; invalid values for supported keys fail startup. Do not add
config keys for not-yet-implemented features (fallback routing is currently
architecture-only).

## Generated config schema

`modelmadoguchi.schema.json` is generated from the shared field definitions in
`src/config/spec.ts` by `src/config/generate-schema.ts`; never edit it by hand.

- Config field metadata (keys, types, defaults, constraints, descriptions,
  enums, and provider-kind applicability) lives only in `src/config/spec.ts`.
  The parser (`src/config/schema.ts`) and the JSON Schema generator
  (`src/config/json-schema.ts`) both consume it.
- Add or change a config field by editing `src/config/spec.ts` (plus typed
  config fields, mappings, and consumers when the value is used at runtime).
  Keep `src/config/json-schema.ts` a generic spec-to-JSON-Schema converter.
- Keep config field definitions under `src/config/` so the path filter of
  `.github/workflows/update-schema.yml` triggers; update the workflow paths if
  the definitions move.
- CI checks that a fresh schema can be generated and validates TOML files
  against the freshly generated schema. It does not require the committed
  schema to be updated in a PR; `main` updates it automatically. See
  [docs/development.md](docs/development.md) for the full workflow.

## Code and tests

Before editing source or tests, read [docs/development.md](docs/development.md)
in full; it defines the Biome lint/type rules, testing policy, and Git workflow.
Keep these hard rules in mind:

- Do not silence lint or type errors with suppression comments; fix the
  underlying issue.
- Tests live in `test/` and use `bun:test`; never call real providers or require
  real API keys.
- Prefer pure functions and dependency injection (`now`, `env`) over globals.

## Dependency updates

Dependency updates are automated by `.github/workflows/update-dependencies.yml`;
see [docs/development.md](docs/development.md) for the workflow. When changing
`bun.lock`, `package.json`, or the nixpkgs Bun version manually, run
`scripts/update-dependencies.sh` and `nix flake check`.

## Git and review

- Work happens in a git worktree; never commit directly to the default branch.
- Commit messages and PR titles/bodies default to English and Conventional
  Commits; see [docs/development.md](docs/development.md).
- Do not merge a PR without explicit user authorization.
- Never put real API keys or secrets in tracked files; `modelmadoguchi.toml` is
  gitignored.
