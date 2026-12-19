{
  flake.modules.nixos.umbriel =
    {
      pkgs,
      lib,
      config,
      ...
    }:
    let
      apps = config.host.apps;
      umbriel = config.programs.umbriel.package;

      # Super+C / Super+V: universal copy/paste.
      # Terminals get Ctrl+Insert / Ctrl+Shift+V so copy never sends SIGINT and
      # paste reads the clipboard (Ghostty's Shift+Insert is primary selection).
      # wtype is a separate virtual keyboard, so the held Super is not seen.
      umbrielClip = pkgs.writeShellApplication {
        name = "umbriel-clip";
        runtimeInputs = [
          umbriel
          pkgs.jq
          pkgs.wtype
        ];
        text = ''
          app="$(umbriel focused-window --json 2>/dev/null \
            | jq -r '[.. | objects | select(has("app_id")) | .app_id][0] // ""' \
            | tr '[:upper:]' '[:lower:]')" || app=""
          term=false
          case "$app" in
            *ghostty* | *kitty* | *alacritty* | *foot*) term=true ;;
          esac
          case "''${1:-}" in
            copy)
              if $term; then wtype -M ctrl -k Insert -m ctrl; else wtype -M ctrl -k c -m ctrl; fi
              ;;
            paste)
              if $term; then wtype -M ctrl -M shift -k v -m shift -m ctrl; else wtype -M ctrl -k v -m ctrl; fi
              ;;
            *)
              echo "usage: umbriel-clip copy|paste" >&2
              exit 2
              ;;
          esac
        '';
      };

      # Number of workspaces bound to Mod+1..0.
      named = lib.any (m: m.workspaces != [ ] || m.defaultWorkspace != null) config.host.monitors;
      # With host.monitors workspaces they are global named workspaces ("1".."10")
      # homed per monitor; otherwise positional slots on the focused monitor.
      wsSelector = i: if named then "${toString i} --create" else "--index ${toString i}";

      workspaceBinds = lib.listToAttrs (
        lib.concatMap (
          i:
          let
            key = toString (lib.mod i 10);
          in
          [
            (lib.nameValuePair "Mod+${key}" "workspace-switch ${wsSelector i}")
            (lib.nameValuePair "Mod+Shift+${key}" "window-move-to-workspace ${wsSelector i}")
          ]
        ) (lib.range 1 10)
      );

      once = action: {
        inherit action;
        repeat = false;
      };
      spawn = cmd: once "spawn ${cmd}";
    in
    {
      environment.systemPackages = [ umbrielClip ];

      # Defining [keybinds] replaces Umbriel's built-in set; everything wanted is
      # listed here. Mod+drag moves and Mod+right-drag resizes are built in.
      host.umbriel.settings.keybinds =
        workspaceBinds
        // lib.optionalAttrs (apps.menu != null) {
          "Mod+R" = spawn apps.menu;
        }
        // {
          "Mod+Return" = spawn "${apps.terminal} -e tmux";
          "Mod+Alt+Return" = spawn apps.terminal;
          "Mod+Shift+Return" = spawn apps.terminal;
          "Mod+Shift+B" = spawn apps.browser;
          "Mod+Shift+D" = spawn "${apps.terminal} -e lazydocker";
          "Mod+Shift+N" = spawn "${apps.terminal} -e nvim";
          "Mod+E" = spawn apps.fileManager;
          "Mod+Print" = spawn "pkill hyprpicker || hyprpicker -a";

          "Mod+W" = once "window-close";
          "Mod+M" = once "session-quit";
          "Mod+C" = spawn "${lib.getExe umbrielClip} copy";
          "Mod+V" = spawn "${lib.getExe umbrielClip} paste";

          # Window state
          "Mod+T" = once "window-toggle-floating";
          "Mod+O" = once "window-toggle-pinned";
          "Mod+J" = "layout-toggle-split";
          "Mod+F" = once "window-toggle-fullscreen";
          "Mod+Ctrl+F" = once "window-toggle-windowed-fullscreen";
          "Mod+Alt+F" = once "window-toggle-maximize";
          # Umbriel layouts are per workspace.
          "Mod+L" = once "workspace-set-layout toggle dwindle scrolling";

          # Scrolling layout controls (Mod+Comma lives in noctalia/umbriel.nix)
          "Mod+Period" = "layout-scroll-right";
          "Mod+Semicolon" = "column-move-right";
          "Mod+Shift+Period" = "window-cycle-primary-extent";
          "Mod+Shift+Comma" = "window-cycle-primary-extent-back";

          # Focus
          "Mod+Left" = "window-focus-left";
          "Mod+Right" = "window-focus-right";
          "Mod+Up" = "window-focus-up";
          "Mod+Down" = "window-focus-down";

          # Cycle workspaces on the wheel
          "Mod+WheelDown" = {
            action = "workspace-next";
            cooldown_ms = 150;
          };
          "Mod+WheelUp" = {
            action = "workspace-previous";
            cooldown_ms = 150;
          };

          # Escape hatch when a game/VM inhibits compositor shortcuts.
          "Mod+Shift+Escape" = {
            action = "shortcuts-inhibit-toggle";
            allow_when_inhibited = true;
            repeat = false;
          };
        };
    };
}
