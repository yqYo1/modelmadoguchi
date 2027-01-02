{
  description = "ModelMadoguchi — a small multi-provider LLM reverse proxy";

  nixConfig = {
    extra-substituters = [
      "https://yqyo1.cachix.org"
    ];
    # The cache proxies the nix-community and devenv caches, so Cachix
    # advertises their keys too.
    extra-trusted-public-keys = [
      "yqyo1.cachix.org-1:8v2GAv9lm0AURGOHo92N4+lgAhVE0+v8ou3DFT7hDEg="
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
      "devenv.cachix.org-1:w1cLUi8dv3hnoSPGAuibQv+f9TZLr6cv/Hm9XgU50cw="
    ];
  };

  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.zst";
  inputs.systems.url = "github:nix-systems/default-linux";
  inputs.flake-parts = {
    url = "github:hercules-ci/flake-parts";
    inputs.nixpkgs-lib.follows = "nixpkgs";
  };
  inputs.treefmt-nix = {
    url = "github:numtide/treefmt-nix";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    inputs@{
      nixpkgs,
      systems,
      flake-parts,
      treefmt-nix,
      ...
    }:
    let
      supportedSystems = import systems;
      forAllSystems = f: nixpkgs.lib.genAttrs supportedSystems f;
      treefmtEval = forAllSystems (
        system: treefmt-nix.lib.evalModule nixpkgs.legacyPackages.${system} ./treefmt.nix
      );
    in
    flake-parts.lib.mkFlake { inherit inputs; } {
      systems = supportedSystems;

      perSystem =
        { pkgs, ... }:
        let
          system = pkgs.stdenv.hostPlatform.system;
          package = pkgs.callPackage ./default.nix { };
          containerPayload = pkgs.callPackage ./nix/container.nix { inherit package; };
          checks = import ./nix/checks.nix { inherit pkgs package containerPayload; };
          treefmt = treefmtEval.${system}.config.build;
        in
        {
          packages = {
            default = package;
            modelmadoguchi = package;
            container-payload = containerPayload;
          };

          # `nix flake check` runs every gate: the artifact itself, formatting,
          # lint, typecheck, tests, config schema generation and TOML lint, a
          # smoke run of the compiled binary, and the container payload check.
          checks = {
            default = package;
            # Use the filtered project source rather than `self`: in a git
            # worktree `path:.` includes the `.git` gitfile, which breaks the
            # check's own `git init` (and local caches must not be copied).
            formatting = treefmt.check package.source;
            inherit (checks)
              lint
              typecheck
              test
              schema
              tombi
              smoke
              container
              ;
          };

          devShells.default = pkgs.mkShell {
            packages = with pkgs; [
              bun
              biome
              tombi
              typos
              actionlint
              shellcheck
              shfmt
              nixfmt
              deadnix
              statix
              treefmt.wrapper
            ];
          };

          formatter = treefmt.wrapper;
        };
    };
}
