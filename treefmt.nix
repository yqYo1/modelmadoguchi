{
  lib,
  pkgs,
  config,
  ...
}:
{
  projectRootFile = "flake.nix";

  programs = {
    nixfmt.enable = true;
    deadnix.enable = true;
    statix.enable = true;
    shellcheck.enable = true;
    shellcheck.severity = "warning";
    shfmt.enable = true;
    actionlint.enable = !pkgs.stdenv.hostPlatform.isDarwin;
    tombi.enable = true;
    typos.enable = true;
    # Typos are reported, never auto-fixed: a wrong "correction" in prose is
    # worse than a red check.
    typos.autoFix = false;
    # Biome formats JS/TS/JSX/TSX, JSON/JSONC, Markdown and YAML (2.6); TOML is
    # tombi's job. Linting is a separate flake check (`checks.lint`), not a
    # treefmt formatter.
    biome.enable = true;
    biome.formatCommand = "format";
  };

  # treefmt-nix's biome module always appends `--config-path` with its own
  # generated config (default `{}`), which would make Biome ignore the
  # repository's `biome.json` (2-space indent, double quotes, line width 100).
  # Force the options back to the module's own args so Biome discovers
  # `biome.json` itself.
  settings.formatter.biome.options = lib.mkForce [
    config.programs.biome.formatCommand
    "--write"
    "--no-errors-on-unmatched"
  ];

  # Override the module's JS/JSON/CSS defaults: Biome 2.6 formats Markdown and
  # YAML but not TOML, and this repo has no CSS.
  programs.biome.includes = [
    "*.cjs"
    "*.cts"
    "*.js"
    "*.jsx"
    "*.json"
    "*.jsonc"
    "*.md"
    "*.mjs"
    "*.mts"
    "*.ts"
    "*.tsx"
    "*.yaml"
    "*.yml"
  ];

  # Generated lockfiles, dependency trees, and local build/agent state are
  # never formatted. `bun.lock` is JSONC with trailing commas and must not be
  # touched; `*.lock` is already excluded by treefmt's default excludes.
  settings.excludes = [
    "**/.agent-notes"
    "**/.agent-notes/**"
    "**/bun.lock"
    "**/bun.lockb"
    "**/coverage"
    "**/coverage/**"
    "**/dist"
    "**/dist/**"
    "**/node_modules"
    "**/node_modules/**"
    "**/result"
    "**/result-*"
    ".agent-notes"
    ".agent-notes/**"
    "bun.lock"
    "bun.lockb"
    "coverage"
    "coverage/**"
    "dist"
    "dist/**"
    "node_modules"
    "node_modules/**"
    "result"
    "result-*"
  ];
}
