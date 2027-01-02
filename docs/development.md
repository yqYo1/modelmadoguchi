# Development

This page covers the development environment, checks, coding standards, testing,
documentation rules, config schema, dependency updates, and Git workflow.

## Environment

- Nix with flakes enabled on Linux is the pinned toolchain. `nix develop`
  provides Bun, Biome, treefmt, tombi, typos, actionlint, and the other tools.
- Bun can be used directly for running, testing, and typechecking if Nix is
  unavailable; Biome is required for lint and format.
- Install dependencies with `bun install --frozen-lockfile`.

## Commands

| Command                                       | Purpose                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `nix develop`                                 | Enter the dev shell with the pinned toolchain.                                                                |
| `bun install --frozen-lockfile`               | Install dependencies from `bun.lock`.                                                                         |
| `bun run dev`                                 | Run the proxy in watch mode.                                                                                  |
| `bun run start`                               | Run the proxy.                                                                                                |
| `bun run lint`                                | Run Biome lint.                                                                                               |
| `bun run format`                              | Run Biome format and write changes.                                                                           |
| `bun run typecheck`                           | Run `bun check`.                                                                                              |
| `bun test`                                    | Run the test suite.                                                                                           |
| `bun run schema`                              | Regenerate `modelmadoguchi.schema.json` locally.                                                              |
| `bun run schema:check`                        | Verify the committed schema is current (local convenience).                                                   |
| `bun run verify`                              | Run lint, typecheck, and tests.                                                                               |
| `nix fmt`                                     | Format and lint Nix, TOML, TS/JS/JSON/Markdown/YAML, shell, workflows, and typos.                             |
| `nix flake check`                             | Run all gates: formatting, lint, typecheck, tests, config schema, TOML lint, build, smoke, container payload. |
| `nix build`                                   | Build the compiled binary at `result/bin/modelmadoguchi`.                                                     |
| `nix build .#container-payload`               | Build the distroless-linked binary used by the container image.                                               |
| `nix run . -- --help`                         | Run the built artifact and show help.                                                                         |
| `nix run . -- --config ./modelmadoguchi.toml` | Run the built artifact with a config file.                                                                    |

Run the narrowest relevant check first, then `bun run verify` and
`nix flake check` before handing work back. Do not claim a check passed without
running it.

## Code style

Biome enforces the rules in `biome.json`. The important rules are:

- no `any`
- no non-null assertions
- no unsafe `as` casts; use type guards
- no empty catch blocks
- no floating or misused promises
- functions at most 60 lines
- cognitive complexity at most 15
- at most 6 parameters
- at most 4 nested blocks or callbacks
- no `console.log`; use `console.error`, `console.info`, or `console.warn`
- `import type` for types
- keep functions small and pure where possible
- do not silence lint or type errors with suppression comments; fix the
  underlying issue

## Testing

- Tests live in `test/` and use `bun:test`.
- Prefer pure functions and dependency injection (`now`, `env`) over globals.
- Integration tests use local mock upstreams (`Bun.serve` on port 0); never call
  real providers or require real API keys.
- Cover normal, edge, empty, null/undefined, invalid-input, error, and
  regression cases. Verify a new test fails when the behavior it guards is
  broken.
- `test/example-config.test.ts` validates
  [`modelmadoguchi.example.toml`](../modelmadoguchi.example.toml).
- `test/config-schema.test.ts` covers schema generation and parser/schema
  consistency.
- `test/docs.test.ts` checks internal documentation links and that
  `docs/index.md` lists every documentation page.
- `test/container.test.ts` checks the container image's qualified/digest-pinned
  base images, Nix builder/distroless runtime split, and `.dockerignore`
  exclusions.

## Documentation

- `README.md` is the project overview. Keep it short and link into `docs/`.
- `docs/` holds the shared documentation for human and AI readers.
  `docs/index.md` is the entry point.
- See [Architecture](architecture.md) for code layout and
  [Configuration](configuration.md) for the configuration contract.
- Keep one home per fact; link instead of repeating it.
- Update the relevant documentation page when behavior or configuration changes.
- Keep `docs/index.md` complete; `test/docs.test.ts` enforces links and index
  coverage.

## Nix build

`default.nix` builds a self-contained binary with `bun build --compile`. It does
not use bun2nix; a fixed-output derivation installs `node_modules` from
`bun.lock`. The dev shell uses the same nixpkgs Bun version as the build.

When changing `bun.lock`, `package.json`, or the nixpkgs Bun version manually,
recompute the `outputHash` with `scripts/update-dependencies.sh` and run
`nix flake check`. The script forces a fresh fixed-output build with a fake hash
so a cached old output cannot hide the change.

## Container image

[`Dockerfile`](../Dockerfile) is a multi-stage build. The builder stage uses
`docker.io/nixos/nix` to run `nix build .#container-payload`; the runtime stage
is `gcr.io/distroless/base-debian12:nonroot`; the image adds only the compiled
binary and license to that base. `nix/container.nix` produces the container
payload by repointing the ELF interpreter from the Nix store to Debian's FHS
loader; the normal `.#default` package keeps the Nix store interpreter for
`nix run`. The `container` flake check asserts the payload's interpreter, and
CI builds and smoke-tests the image with Docker and Podman.

See [Container image](container.md) for build/run commands, base-image pins,
distroless selection, and image behavior.

## Config schema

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
- CI checks that a fresh schema can be generated (the `schema` flake check) and
  validates TOML files including the example against that freshly generated
  schema (the `tombi` flake check). It does not require or compare the committed
  `modelmadoguchi.schema.json`; pull requests need not regenerate it.
- On pushes to `main` that touch config definitions,
  `.github/workflows/update-schema.yml` regenerates the schema, auto-merges the
  update after `ci` passes, and verifies `ci` on `main`. `bun run schema` and
  `bun run schema:check` are local conveniences only.

## Dependency updates

Dependency updates are automated by `.github/workflows/update-dependencies.yml`
(daily and `workflow_dispatch`). It updates `flake.lock`, Bun dependencies
within `package.json` ranges, the `node_modules` `outputHash` in `default.nix`,
and SHA-pinned GitHub Actions within their current major version. It auto-merges
the `automation/update-dependencies` PR after CI passes. Major Bun dependency
and GitHub Actions updates remain manual.

## Git and review

- Work happens in a git worktree; never commit directly to the default branch.
- Commit messages and PR titles/bodies default to English and Conventional
  Commits.
- Do not merge a PR without explicit user authorization.
- Never put real API keys or secrets in tracked files; `modelmadoguchi.toml` is
  gitignored.
- Run `nix fmt` before committing formatting changes.
