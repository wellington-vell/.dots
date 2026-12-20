{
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

      # Wayland greetd session; Umbriel does not need an X11 display manager.
      services.xserver.enable = false;

      # Smooth greeter -> Umbriel handoff: keep tty1 blank while the greeter
      # compositor exits and Umbriel takes over the display. Without this the
      # VT briefly shows kernel/systemd messages, greeter logs and a cursor.
      boot.consoleLogLevel = 3;
      boot.initrd.verbose = false;
      boot.kernelParams = [
        "quiet"
        "udev.log_level=3"
        "rd.udev.log_level=3"
        "systemd.show_status=auto"
        "vt.global_cursor_default=0"
      ];

      # Start greetd immediately instead of waiting up to 5s+ for Type=idle
      # (boot output on tty1 is already silenced above and redirected via systemd-cat).
      systemd.services.greetd.serviceConfig.Type = lib.mkForce "simple";

      # Same command the noctalia-greeter module sets (mkDefault), but with
      # the greeter's stdout/stderr going to the journal instead of tty1.
      services.greetd.settings.default_session.command =
        "${lib.getExe' pkgs.systemd "systemd-cat"} -t noctalia-greeter "
        + "${lib.getExe' pkgs.coreutils "env"} "
        + "XDG_DATA_DIRS=${config.services.displayManager.sessionData.desktops}/share "
        + "${config.services.displayManager.noctalia-greeter.package}/bin/noctalia-greeter-session --";

      users.users.greeter.extraGroups = [
        "video"
        "render"
        "input"
      ];

      services.displayManager.noctalia-greeter = {
        enable = true;
        passwordless-sync-users = lib.attrNames (lib.filterAttrs (_: u: u.isNormalUser) config.users.users);
        settings = {
          session.default = "Umbriel";
          user.default = "well";
          appearance = {
            # Wallpaper comes from Noctalia's greeter sync (shell.nix auto_sync)
            # so the greeter shows the same wallpaper the desktop opens on.
            # A declared [appearance.wallpaper] here would override it.
            scheme = "Synced";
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
