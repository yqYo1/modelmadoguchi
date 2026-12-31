# Repository checks, all evaluated against the same source tree and pinned
# `node_modules` as the package, so lint/typecheck/tests cannot drift from what
# `nix build` actually ships.
{ pkgs, package }:
let
  inherit (pkgs)
    biome
    bun
    lib
    runCommandLocal
    stdenvNoCC
    tombi
    ;
  inherit (package) nodeModules source;

  packageJson = lib.importJSON ../package.json;

  # Unpack the shared source into a writable build directory and link in the
  # pinned dependencies. Every check runs offline with HOME and caches under
  # $TMPDIR.
  mkCheck =
    name: nativeBuildInputs: script:
    stdenvNoCC.mkDerivation {
      pname = "modelmadoguchi-${name}";
      inherit (packageJson) version;
      src = source;
      inherit nativeBuildInputs;
      dontConfigure = true;
      dontPatch = true;
      dontFixup = true;

      buildPhase = ''
        runHook preBuild
        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/xdg-cache"
        export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
        chmod -R u+w .
        # Copy rather than symlink: `bun check` does not resolve `types` through
        # a symlinked node_modules, and a real copy also keeps Biome's
        # type-aware rules working.
        cp -r ${nodeModules} node_modules
        chmod -R u+w node_modules
        ${script}
        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall
        mkdir -p "$out"
        runHook postInstall
      '';
    };
in
{
  # Biome needs `node_modules` for its type-aware rules (`@types/bun`).
  lint = mkCheck "lint" [ biome ] ''
    biome lint .
  '';

  typecheck = mkCheck "typecheck" [ bun ] ''
    bun check
  '';

  # treefmt runs `tombi format`; linting the TOML configs is a separate gate.
  # The check tree contains only the project's own TOML files (no node_modules,
  # no local modelmadoguchi.toml). The example is excluded here because its
  # `#:schema` directive validates against the committed schema, which would
  # make PR CI depend on the schema already being regenerated. Instead, the
  # update-schema workflow validates the example after regenerating the schema
  # on main, and the example is parser-validated by the test suite.
  tombi = mkCheck "tombi" [ tombi ] ''
    find . -name '*.toml' ! -name 'modelmadoguchi.example.toml' -exec tombi lint --offline {} +
  '';

  test = mkCheck "test" [ bun ] ''
    bun test
  '';

  # Smoke-check the compiled artifact the way `nix run .` invokes it.
  smoke = runCommandLocal "modelmadoguchi-smoke" { } ''
    set -e
    export HOME="$TMPDIR"
    ${package}/bin/modelmadoguchi --help > help.txt
    grep -q -- "--config" help.txt
    grep -q -- "--port" help.txt
    touch "$out"
  '';
}
