{
  flake.modules.nixos.pointer =
    {
      pkgs,
      lib,
      ...
    }:
    let
      cursorPackage = pkgs.bibata-cursors;
      theme = "Bibata-Modern-Classic";
      size = 20;
      hyprctl = lib.getExe' pkgs.hyprland "hyprctl";
      gsettings = lib.getExe' pkgs.glib "gsettings";

      defaultIndexTheme = pkgs.writeText "cursor-default-index.theme" ''
        [Icon Theme]
        Name=Default
        Comment=Default Cursor Theme
        Inherits=${theme}
      '';

      defaultCursorTheme = pkgs.runCommand "pointer-default-cursor-theme" { } ''
        mkdir -p $out/share/icons/default
        ln -s ${defaultIndexTheme} $out/share/icons/default/index.theme
      '';
    in
    {
      environment.systemPackages = [ cursorPackage ];
      xdg.icons.fallbackCursorThemes = [ theme ];
      programs.steam.extraPackages = [
        cursorPackage
        defaultCursorTheme
      ];

      environment.sessionVariables = {
        XCURSOR_THEME = theme;
        XCURSOR_SIZE = toString size;
        HYPRCURSOR_SIZE = toString size;
      };

      # Per-user default theme (first on XCURSOR_PATH).
      hjem.extraModules = [
        {
          xdg.data.files."icons/default/index.theme".source = defaultIndexTheme;
        }
      ];

      # Apply to running sessions on switch.
      system.activationScripts.applyPointer = lib.stringAfter [ "users" ] ''
        theme=${lib.escapeShellArg theme}
        size=${toString size}

        for runtime in /run/user/*; do
          [ -d "$runtime" ] || continue
          uid=''${runtime##*/}
          case "$uid" in
            *[!0-9]* | "") continue ;;
          esac

          if [ -d "$runtime/hypr" ]; then
            for instance in "$runtime"/hypr/*; do
              [ -d "$instance" ] || continue
              sig=''${instance##*/}
              ${pkgs.util-linux}/bin/runuser -u "#$uid" -- \
                env XDG_RUNTIME_DIR="$runtime" HYPRLAND_INSTANCE_SIGNATURE="$sig" \
                ${hyprctl} setcursor "$theme" "$size" >/dev/null || true
            done
          fi

          if [ -S "$runtime/bus" ]; then
            ${pkgs.util-linux}/bin/runuser -u "#$uid" -- \
              env XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" \
              ${gsettings} set org.gnome.desktop.interface cursor-theme "$theme" >/dev/null || true
            ${pkgs.util-linux}/bin/runuser -u "#$uid" -- \
              env XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" \
              ${gsettings} set org.gnome.desktop.interface cursor-size "$size" >/dev/null || true
          fi
        done
      '';
    };
}
