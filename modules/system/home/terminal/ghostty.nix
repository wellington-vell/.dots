{
  flake.modules.nixos.terminal =
    { pkgs, ... }:
    {
      documentation.man.enable = true;

      environment.systemPackages = with pkgs; [
        ghostty
        tldr
        man-pages
        man-pages-posix
      ];

      # Ghostty only reads $XDG_CONFIG_HOME/ghostty/config.ghostty (not /etc/xdg).
      hjem.extraModules = [
        {
          xdg.config.files."ghostty/config.ghostty".text = ''
            # ble.sh + starship already own the prompt. Ghostty's bash inject emits
            # OSC 133 "fresh line" on every prompt, which shows up as a blank/duplicate
            # line on open (Cursor/VSCode terminals don't use this inject).
            shell-integration = none

            confirm-close-surface = false
            window-padding-x = 14
            window-padding-y = 14
            resize-overlay = never
            cursor-style = block
            cursor-style-blink = false

            # Noctalia renders ~/.config/ghostty/themes/noctalia; keep this in Nix so
            # the template apply.sh does not try to sed the store symlink.
            theme = noctalia

            # Default is paste_from_selection (primary). Browser copy buttons only
            # fill the clipboard, so Shift+Insert would paste empty.
            keybind = shift+insert=paste_from_clipboard

            # Default ctrl+enter toggles fullscreen, which is too easy to hit.
            keybind = ctrl+enter=unbind
            keybind = super+ctrl+enter=toggle_fullscreen
          '';
        }
      ];
    };
}
