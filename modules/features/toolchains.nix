{
  inputs,
  ...
}:
{
  flake.modules.nixos.toolchains =
    { pkgs, ... }:
    let
      rust = pkgs.rust-bin.stable."1.100.0".default.override {
        extensions = [
          "cargo"
          "clippy"
          "rust-analyzer"
          "rust-src"
          "rustfmt"
        ];
      };
      bun' = pkgs.bun.overrideAttrs (
        old:
        let
          version = "1.4.5";
          newSources = old.passthru.sources // {
            "aarch64-darwin" = pkgs.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-darwin-aarch64.zip";
              hash = "sha256-tda8LhPK8U5XyJZh6J79Bz/xYWW0G/5DiCYWQQYJzRA=";
            };
            "aarch64-linux" = pkgs.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-aarch64.zip";
              hash = "sha256-GGVqO/DqVkH1eWrkITt1JVV5pwoP3tLzN5M3hVaM34Q=";
            };
            "x86_64-linux" = pkgs.fetchurl {
              url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64-baseline.zip";
              hash = "sha256-3LI6GKHC//EtV7zvaW27tC62f94p9DgW7LWVRZokxGM=";
            };
          };
        in
        {
          inherit version;
          src =
            newSources.${pkgs.stdenv.hostPlatform.system}
              or (throw "Unsupported system: ${pkgs.stdenv.hostPlatform.system}");
          passthru = old.passthru // {
            sources = newSources;
          };
        }
      );
    in
    {
      nixpkgs.overlays = [ inputs.rust-overlay.overlays.default ];

      environment.systemPackages = with pkgs; [
        nodejs
        bun'
        go
        rust
        python3
        uv
        just
        openssl
        # Required by the Rust `clang` crate (https://docs.rs/clang/latest/clang/)
        # via `clang-sys`: needs `libclang.so` at build/run time.
        clang
        libclang
      ];

      environment.sessionVariables = {
        PATH = [
          "$HOME/.cargo/bin"
          "$HOME/.bun/bin"
          "$HOME/go/bin"
        ];
        LIBCLANG_PATH = "${pkgs.libclang.lib}/lib";
      };
    };
}
