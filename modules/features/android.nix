{
  flake.modules.nixos.android =
    { pkgs, ... }:
    {
      # adb, to install and debug apps on a phone.
      environment.systemPackages = [ pkgs.android-tools ];
    };
}
