{
  self,
  inputs,
  ...
}:
{
  flake.modules.nixos.greeter =
    {
      pkgs,
      lib,
      config,
      ...
    }:
    let
      monitorLayout = lib.concatMapStringsSep "; " (
        m: "${m.output}:${lib.replaceStrings [ "x" ] [ "," ] m.position}"
      ) config.host.monitors;
    in
    {
      imports = [ inputs.noctalia-greeter.nixosModules.default ];

      # Wayland greetd session; Hyprland does not need an X11 display manager.
      services.xserver.enable = false;

      users.users.greeter.extraGroups = [
        "video"
        "render"
        "input"
      ];

      services.displayManager.noctalia-greeter = {
        enable = true;
        passwordless-sync-users = lib.attrNames (lib.filterAttrs (_: u: u.isNormalUser) config.users.users);
        settings = {
          session.default = "Hyprland";
          user.default = "well";
          appearance = {
            scheme = "Synced";
            wallpaper = {
              path = "${self}/assets/wallpapers/nix-wallpaper-moonscape.png";
              fill_mode = "crop";
            };
          };
          keyboard = {
            layout = "us";
            numlock = true;
          };
          cursor = {
            theme = "Bibata-Modern-Classic";
            size = 20;
            path = "${pkgs.bibata-cursors}";
          };
        }
        // lib.optionalAttrs (config.host.monitors != [ ]) {
          output.layout = monitorLayout;
        };
      };
    };
}
