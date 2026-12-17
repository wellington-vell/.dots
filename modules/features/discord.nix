{
  inputs,
  ...
}:
{
  flake.modules.nixos.discord =
    { pkgs, lib, ... }:
    let
      unstable = import inputs.nixpkgs-unstable {
        inherit (pkgs.stdenv.hostPlatform) system;
        config.allowUnfreePredicate =
          pkg:
          builtins.elem (lib.getName pkg) [
            "discord"
            "discord-unwrapped"
          ];
      };
    in
    {
      environment.systemPackages = [ unstable.discord ];
    };
}
