{
  flake.modules.nixos.sbx =
    { pkgs, ... }:
    let
      version = "0.55.0";

      # nixpkgs (26.05) packages 0.34.0 and nixpkgs-unstable 0.51.0; pin the
      # current upstream release on top of the existing packaging recipe
      # (install.sh layout, completions, autoPatchelf inputs).
      platform = {
        x86_64-linux = {
          asset = "linux-amd64";
          hash = "sha256-grpQDg2hwTm87wd/FqMYQOBLGaDinjLeULD8jlX87AQ=";
        };
        aarch64-linux = {
          asset = "linux-arm64";
          hash = "sha256-rBBflGJWvJzzrjIZYsQD4SCuPRhARo1QTybVIpYc0a4=";
        };
      };
      target = platform.${pkgs.stdenv.hostPlatform.system};

      sbx = pkgs.docker-sbx.overrideAttrs (_: {
        inherit version;
        src = pkgs.fetchurl {
          url = "https://github.com/docker/sbx-releases/releases/download/v${version}/DockerSandboxes-${target.asset}.tar.gz";
          hash = target.hash;
        };
      });
    in
    {
      # Local sandboxes boot microVMs through KVM, so the user needs /dev/kvm.
      # No Docker Engine required: sbx manages its own runtime.
      users.users.well.extraGroups = [ "kvm" ];

      environment.systemPackages = [ sbx ];
    };
}
