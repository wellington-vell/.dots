{
  flake.modules.nixos.portal =
    { pkgs, ... }:
    {
      # Browser / Electron screen sharing (Umbriel's portal and
      # umbriel-portals.conf are provided by programs.umbriel; keep GTK portal
      # for fallback file/app choosers).
      xdg.portal = {
        enable = true;
        extraPortals = [ pkgs.xdg-desktop-portal-gtk ];
      };
    };
}
