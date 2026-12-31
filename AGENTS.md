# AGENTS.md

## Scope

ModelMadoguchi is a small multi-provider LLM reverse proxy (Bun + TypeScript +
Hono). User-facing behavior and configuration belong in `README.md`; this file
holds durable operating rules for agents working on the repository.

## Commands

```sh
nix develop                 # toolchain: bun, biome, treefmt, tombi, typos, ...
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
nix fmt                     # all formatters (Nix, TOML, TS/JS/JSON/MD/YAML, ...)
nix flake check             # formatting, lint, typecheck, tests, schema, tombi, build
nix build                   # compiled binary
nix run . -- --help         # run the artifact
```

Run the narrowest relevant check first, then `bun run verify` and
`nix flake check` before handing work back. Do not claim a check passed without
running it.

Dependency updates are automated by `.github/workflows/update-dependencies.yml`
(daily and `workflow_dispatch`): it updates `flake.lock`, Bun dependencies
within `package.json` ranges, the `node_modules` `outputHash` in `default.nix`,
and SHA-pinned GitHub Actions within their current major version, then
auto-merges the `automation/update-dependencies` PR after `ci` passes. Major
Bun dependency and GitHub Actions updates remain manual. When changing
`bun.lock`, `package.json`, or the nixpkgs Bun version manually, recompute the
`outputHash` with `scripts/update-dependencies.sh` (it forces a FOD build with
a fake hash so a cached old output cannot hide the change) and run
`nix flake check`.

## Architecture

- `src/ir/`: provider-agnostic request/response/stream types and helpers.
- `src/adapters/<kind>/`: upstream wire translation (`openai-chat`,
  `openai-responses`, `anthropic`, `google`). Adapters only see IR types.
- `src/downstream/`: downstream API parsing/formatting (`chat`, `responses`,
  `embeddings`, `models`).
- `src/config/`: TOML config parsing/validation and shared schema definitions.
- `src/routing/`: model alias / `provider/model` resolution and upstream model
  list discovery (`discovery.ts`).
- `src/responses/store.ts`: in-memory Responses conversation state.
- `src/server/`: SSE, upstream HTTP, response helpers, logging.
- `src/app.ts`, `src/index.ts`: Hono app and CLI entry point.

New provider formats belong behind `UpstreamAdapter`; do not add provider
conditionals to `src/app.ts` or `src/downstream/`.

## Configuration compatibility

Unknown or not-yet-supported config keys must be **ignored with a warning** and
the server must still start. Do not reject unknown config keys. Supported keys
with invalid values are startup errors. Do not add config keys for
not-yet-implemented features (fallback routing is currently architecture-only).

## Generated config schema

`modelmadoguchi.schema.json` is generated from the shared field definitions in
`src/config/spec.ts` by `src/config/generate-schema.ts`; never edit it by hand.

- Config field metadata (keys, types, defaults, constraints, descriptions,
  enums, and provider-kind applicability) lives only in `src/config/spec.ts`.
  The parser (`src/config/schema.ts`) and the JSON Schema generator
  (`src/config/json-schema.ts`) both consume it.
- Add or change a config field by editing `src/config/spec.ts` (plus typed
  config fields/mappings and consumers when the value is used at runtime).
  Adding a field must not require editing `src/config/json-schema.ts`; keep
  that file a generic spec-to-JSON-Schema converter.
- Keep config field definitions under `src/config/` so the path filter of
  `.github/workflows/update-schema.yml` triggers. Update the workflow paths if
  the definitions move.
- CI checks that a fresh schema can be generated (the `schema` flake check) and
  validates TOML files including the example against that freshly generated
  schema (the `tombi` flake check). It does not require or compare the committed
  `modelmadoguchi.schema.json`; PRs need not regenerate it. On pushes to `main`
  that touch config definitions, `.github/workflows/update-schema.yml`
  regenerates the schema, auto-merges the update after `ci` passes, and
  verifies `ci` on `main`. `bun run schema` / `bun run schema:check` are local
  conveniences only.

## Lint and type rules

Biome is strict on purpose: no `any`, no non-null assertions, no unsafe `as`
casts (use type guards), no empty catch blocks, no floating promises, functions
at most 60 lines, cognitive complexity at most 15, at most 6 parameters, at
most 4 nested blocks/callbacks, no `console.log` (use `console.error`, `info`,
or `warn`). Keep functions small and pure where possible. Use `import type` for
types. Do not silence lint/type errors with suppression comments; fix the
underlying issue.

## Testing

- Tests live in `test/` and use `bun:test`.
- Prefer pure functions and dependency injection (`now`, `env`) over globals.
- Integration tests use local mock upstreams (`Bun.serve` on port 0); never
  call real providers or require real API keys.
- Cover normal, edge, empty, null/undefined, invalid-input, error, and
  regression cases. Verify a new test fails when the behavior it guards is
  broken.

## Git and review

- Work happens in a git worktree; never commit directly to the default branch.
- Commit messages and PR titles/bodies default to English and Conventional
  Commits.
- Do not merge a PR without explicit user authorization.
- Never put real API keys or secrets in tracked files; `modelmadoguchi.toml`
  is gitignored.
