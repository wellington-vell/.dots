{
  # Linear CLI (https://github.com/schpet/linear-cli).
  # Wrap the prebuilt Linux x86_64 release tarball.
  # Bump from https://github.com/schpet/linear-cli/releases/latest
  # (`nix hash convert --to sri --hash-algo sha256 <hex>`).
  flake.modules.nixos.base =
    { pkgs, ... }:
    let
      linearCli = pkgs.stdenv.mkDerivation rec {
        pname = "linear-cli";
        version = "4.2.2";
        src = pkgs.fetchurl {
          url = "https://github.com/schpet/linear-cli/releases/download/v${version}/linear-x86_64-unknown-linux-gnu.tar.xz";
          hash = "sha256-tE2gG3og2NFUsEzVDEJbp8zdglkAdLgaeOpRL6gf5PQ=";
        };
        nativeBuildInputs = [ pkgs.autoPatchelfHook ];
        buildInputs = [ pkgs.stdenv.cc.cc.lib ];
        dontConfigure = true;
        dontBuild = true;
        installPhase = ''
          runHook preInstall
          install -Dm755 linear $out/bin/linear
          runHook postInstall
        '';
        meta.mainProgram = "linear";
      };
    in
    {
      environment.systemPackages = [ linearCli ];
    };
}
