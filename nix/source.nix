# Source tree shared by the package and its checks.
#
# The flake only sees git-tracked files, but local builds (`nix build path:.`)
# also see the working tree. Filter out local-only state so neither the build
# nor the checks depend on caches, Nix results, or a local config file that may
# contain real API keys.
{ lib }:
builtins.path {
  path = ../.;
  name = "modelmadoguchi-source";
  filter =
    path: _type:
    let
      base = builtins.baseNameOf path;
    in
    !(builtins.elem base [
      ".agent-notes"
      ".direnv"
      ".git"
      "coverage"
      "dist"
      "modelmadoguchi.toml"
      "node_modules"
      "result"
    ])
    && !(lib.hasPrefix "result-" base)
    && !(lib.hasSuffix ".log" base);
}
