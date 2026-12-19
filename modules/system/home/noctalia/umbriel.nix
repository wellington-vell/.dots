{
  flake.modules.nixos.noctalia =
    {
      pkgs,
      lib,
      config,
      ...
    }:
    let
      umbrielEnabled = config.programs.umbriel.enable or false;

      # SUPER+Comma: swap column left in scrolling, else Noctalia settings.
      umbrielComma = pkgs.writeShellApplication {
        name = "umbriel-comma";
        runtimeInputs = [
          config.programs.umbriel.package
          pkgs.jq
        ];
        text = ''
          layout="$(umbriel workspaces --json 2>/dev/null \
            | jq -r '[.. | objects | select(has("layout") and .focused == true) | .layout][0] // ""')" || layout=""
          if [ "$layout" = scrolling ]; then
            exec umbriel msg column-move-left
          fi
          exec noctalia msg settings-toggle
        '';
      };

      ipc = cmd: "spawn noctalia msg ${cmd}";
      once = action: {
        inherit action;
        repeat = false;
      };
      locked = action: {
        inherit action;
        allow_when_locked = true;
      };
    in
    lib.mkIf umbrielEnabled {
      # Umbriel integration (kept out of the shared compositor module).
      # See docs.noctalia.dev/noctalia/compositor-settings/umbriel
      host.umbriel.settings = {
        general.autostart = [ "noctalia" ];

        # Written by Noctalia's builtin "umbriel" template (border/overview
        # colors). The store-managed config.toml cannot be patched, so include
        # it here; missing optional files are watched and loaded once created.
        include.optional.files = [ "~/.config/umbriel/noctalia.toml" ];

        keybinds = {
          "Mod+Ctrl+V" = once (ipc "panel-toggle clipboard");
          "Mod+Space" = once (ipc "panel-toggle launcher");
          "Mod+K" = once (ipc "panel-toggle wellington-vell/keybinds:panel");
          "Mod+Ctrl+O" = once (ipc "panel-toggle control-center");
          "Mod+Comma" = "spawn ${lib.getExe umbrielComma}";
          "Alt+Tab" = ipc "window-switcher";
          "Print" = once (ipc "screenshot-region");
          "Shift+Print" = once (ipc "screenshot-fullscreen");
          "Mod+Shift+R" = once (ipc "plugin noctalia/screen_recorder:service all toggle");

          # Umbriel has no implicit media-key handling; route through Noctalia
          # so its OSDs show. Safe while locked.
          "XF86AudioRaiseVolume" = locked (ipc "volume-up");
          "XF86AudioLowerVolume" = locked (ipc "volume-down");
          "XF86AudioMute" = locked (ipc "volume-mute") // {
            repeat = false;
          };
          "XF86AudioMicMute" = locked (ipc "mic-mute") // {
            repeat = false;
          };
          "Mod+A" = locked (ipc "mic-mute") // {
            repeat = false;
          };
          "Mod+G" = locked (ipc "mic-volume-up");
          "Mod+H" = locked (ipc "mic-volume-down");
          "XF86AudioPlay" = locked (ipc "media toggle") // {
            repeat = false;
          };
          "XF86AudioNext" = locked (ipc "media next");
          "XF86AudioPrev" = locked (ipc "media previous");
          "XF86MonBrightnessUp" = locked (ipc "brightness-up");
          "XF86MonBrightnessDown" = locked (ipc "brightness-down");
        };

        window_rule = [
          {
            match.app_id = "^dev[.]noctalia[.]Noctalia$";
            default_floating = true;
            default_floating_size_px = {
              width = 1080;
              height = 920;
            };
          }
        ];

        layer_rule = [
          {
            match.namespace = "^noctalia-(bar-.+|notification|dock|panel|attached-panel|osd|window-switcher)$";
            blur = true;
            blur_ignore_alpha = 0.5;
            blur_popups = true;
          }
          {
            # Surfaces over windows blur live content, not the cached wallpaper.
            match.namespace = "^noctalia-(notification|dock|panel|attached-panel|osd|window-switcher)$";
            blur_optimized = false;
          }
        ];
      };
    };
}
