# Runtime payload for the distroless container image.
#
# The default package keeps Nix's glibc interpreter so `nix run` works on
# NixOS. The container image uses distroless base-debian12, which provides
# Debian's glibc at the standard FHS paths. Repoint only the ELF interpreter;
# the Bun runtime's glibc symbol requirements are satisfied by Debian 12.
{
  stdenvNoCC,
  patchelf,
  package,
}:
let
  interpreterBySystem = {
    x86_64-linux = "/lib64/ld-linux-x86-64.so.2";
    aarch64-linux = "/lib/ld-linux-aarch64.so.1";
  };
  interpreter =
    interpreterBySystem.${stdenvNoCC.hostPlatform.system}
      or (throw "Unsupported container platform: ${stdenvNoCC.hostPlatform.system}");
in
stdenvNoCC.mkDerivation {
  pname = "modelmadoguchi-container-payload";
  inherit (package) version;

  dontUnpack = true;
  dontConfigure = true;
  # Keep the binary exactly as patched; fixup could strip it and break Bun's
  # standalone-executable detection.
  dontFixup = true;

  nativeBuildInputs = [ patchelf ];

  buildPhase = ''
    runHook preBuild
    install -Dm755 ${package}/bin/modelmadoguchi "$out/bin/modelmadoguchi"
    patchelf --set-interpreter ${interpreter} "$out/bin/modelmadoguchi"
    runHook postBuild
  '';

  passthru = { inherit interpreter; };

  meta = {
    inherit (package.meta) description license mainProgram;
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
  };
}
