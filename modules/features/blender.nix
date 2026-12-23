{
  inputs,
  ...
}:
{
  flake.modules.nixos.blender =
    { pkgs, ... }:
    let
      # nixpkgs (26.05) packages 5.1; 5.3 is only in unstable.
      unstable = import inputs.nixpkgs-unstable {
        inherit (pkgs.stdenv.hostPlatform) system;
      };
    in
    {
      environment.systemPackages = [ unstable.blender ];
    };
}
