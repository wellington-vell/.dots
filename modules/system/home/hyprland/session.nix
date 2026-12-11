{
  flake.modules.nixos.hyprland =
    { pkgs, lib, ... }:
    let
      dbusUpdate = lib.getExe' pkgs.dbus "dbus-update-activation-environment";
      systemctl = lib.getExe' pkgs.systemd "systemctl";
    in
    {
      # greetd starts Hyprland's Exec= directly, so graphical-session.target
      # (RefuseManualStart) never comes up. Bind it to this target and start
      # that from Hyprland — user units WantedBy graphical-session.target
      # (opensnitch-ui, keyring, …) then follow.
      systemd.user.targets.hyprland-session = {
        description = "Hyprland compositor session";
        bindsTo = [ "graphical-session.target" ];
        wants = [ "graphical-session-pre.target" ];
        after = [ "graphical-session-pre.target" ];
      };

      host.hyprland.extraLua = ''
        hl.on("hyprland.start", function ()
          hl.exec_cmd("${dbusUpdate} --systemd --all")
          hl.exec_cmd("${systemctl} --user start hyprland-session.target")
        end)
      '';
    };
}
