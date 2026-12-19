{
  description = "NixOS dotfiles";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  # Keep system on 26.05; pull faster-moving apps (agents, editors) from unstable.
  inputs.nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixos-unstable";
  inputs.rust-overlay = {
    url = "github:oxalica/rust-overlay";
    inputs.nixpkgs.follows = "nixpkgs";
  };
  inputs.flake-parts.url = "github:hercules-ci/flake-parts";
  inputs.import-tree.url = "github:denful/import-tree";
  inputs.hjem = {
    url = "github:feel-co/hjem";
    inputs.nixpkgs.follows = "nixpkgs";
  };
  inputs.noctalia.url = "github:noctalia-dev/noctalia/cachix";
  # No `follows`: overriding nixpkgs misses noctalia.cachix.org for Luciole.
  inputs.luciole.url = "github:noctalia-dev/luciole/cachix";
  inputs.noctalia-greeter.url = "github:noctalia-dev/noctalia-greeter/cachix";
  # Umbriel compositor; `cachix` branch = last commit with binaries on
  # noctalia.cachix.org. No `follows` (store paths must match the cache).
  inputs.umbriel.url = "github:noctalia-dev/umbriel/cachix";
  inputs.identity = {
    url = "git+file:///home/well/.secrets";
    flake = false;
  };

  nixConfig = {
    extra-substituters = [
      "https://nix-community.cachix.org"
      "https://noctalia.cachix.org"
    ];
    extra-trusted-public-keys = [
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
      "noctalia.cachix.org-1:pCOR47nnMEo5thcxNDtzWpOxNFQsBRglJzxWPp3dkU4="
    ];
  };

  outputs =
    inputs@{ flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [ "x86_64-linux" ];

      imports = [
        (inputs.import-tree ./modules)
      ]
      ++ inputs.nixpkgs.lib.optional (builtins.pathExists (inputs.identity + "/modules")) (
        inputs.import-tree (inputs.identity + "/modules")
      );
    };
}
