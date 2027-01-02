# Repository checks, all evaluated against the same source tree and pinned
# `node_modules` as the package, so lint/typecheck/tests cannot drift from what
# `nix build` actually ships.
{
  pkgs,
  package,
  containerPayload,
}:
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

  # Check that a fresh config schema can be generated. This deliberately does
  # not compare against the committed modelmadoguchi.schema.json; main updates
  # that file automatically.
  schema = mkCheck "schema" [ bun ] ''
    bun run schema
  '';

  # treefmt runs `tombi format`; linting the TOML configs is a separate gate.
  # The check tree contains only the project's own TOML files (no node_modules,
  # no local modelmadoguchi.toml). Regenerate the schema first so the example's
  # `#:schema` directive validates against the newly generated schema instead of
  # the possibly stale committed file.
  tombi = mkCheck "tombi" [ bun tombi ] ''
    bun run schema
    find . -name '*.toml' -exec tombi lint --offline {} +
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

  # The container image uses distroless base-debian12; its glibc loader lives
  # at the FHS path, not in the Nix store. CI also runs the built image.
  container =
    runCommandLocal "modelmadoguchi-container-payload-check"
      {
        nativeBuildInputs = [ pkgs.patchelf ];
      }
      ''
        set -e
        test -x ${containerPayload}/bin/modelmadoguchi
        actual="$(patchelf --print-interpreter ${containerPayload}/bin/modelmadoguchi)"
        if [ "$actual" != "${containerPayload.interpreter}" ]; then
          echo "unexpected ELF interpreter: $actual" >&2
          exit 1
        fi
        touch "$out"
      '';
}
