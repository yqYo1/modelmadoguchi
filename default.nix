# ModelMadoguchi package: pinned `node_modules` fixed-output derivation plus a
# self-contained `bun build --compile` binary. No bun2nix: the dependency tree
# is installed straight from `bun.lock` in a fixed-output derivation and the
# compiled binary embeds the Bun runtime, so it has no runtime dependencies.
{
  lib,
  stdenvNoCC,
  bun,
}:
let
  packageJson = lib.importJSON ./package.json;
  inherit (packageJson) version;

  source = import ./nix/source.nix { inherit lib; };

  # Fixed-output derivation for `node_modules`. Only the three install inputs
  # are in `src`, so the hash changes only when the lockfile, manifest, or
  # bunfig changes -- not on every source edit.
  #
  # `bun install` needs a writable HOME and cache directory; both live under
  # $TMPDIR because the build sandbox has no writable home. Fixed-output
  # derivations are allowed network access to fetch the packages named in the
  # lockfile.
  nodeModules = stdenvNoCC.mkDerivation {
    pname = "modelmadoguchi-node-modules";
    inherit version;

    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./bun.lock
        ./bunfig.toml
        ./package.json
      ];
    };

    nativeBuildInputs = [ bun ];
    dontConfigure = true;
    # Fixup would rewrite shebangs/ELF inside the dependency tree; the output
    # must be exactly what `bun install` produced.
    dontFixup = true;

    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = "sha256-GJ1j9KrgXhUQ8hCIXiOORnHY3R1tZKFTDP3a7QGyy80=";

    buildPhase = ''
      runHook preBuild
      export HOME="$TMPDIR"
      export XDG_CACHE_HOME="$TMPDIR/xdg-cache"
      export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
      bun install --frozen-lockfile --ignore-scripts --linker=hoisted --no-progress
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      cp -a node_modules "$out"
      runHook postInstall
    '';
  };
in
stdenvNoCC.mkDerivation {
  pname = packageJson.name;
  inherit version;
  src = source;

  nativeBuildInputs = [ bun ];
  dontConfigure = true;
  # `bun build --compile` emits a self-contained executable; stripping or
  # patching it would only risk corrupting the embedded runtime.
  dontFixup = true;

  # Keep the standalone executable on the JIT. AOT (`bun compile` / `--aot`) is
  # intentionally not used for this long-running server; see docs/architecture.md.
  # `--production` sets NODE_ENV=production and enables minification. Bun 1.4.x
  # does not actually imply it from `--compile` despite the CLI help.
  buildPhase = ''
    runHook preBuild
    export HOME="$TMPDIR"
    export XDG_CACHE_HOME="$TMPDIR/xdg-cache"
    export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
    ln -s ${nodeModules} node_modules
    bun build src/index.ts --compile --production --outfile modelmadoguchi
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 modelmadoguchi "$out/bin/modelmadoguchi"
    runHook postInstall
  '';

  # The checks in nix/checks.nix reuse the exact same source tree and pinned
  # node_modules as the build.
  passthru = {
    inherit nodeModules source;
  };

  meta = {
    inherit (packageJson) description;
    license = lib.licenses.mit;
    mainProgram = "modelmadoguchi";
    platforms = lib.platforms.linux;
  };
}
