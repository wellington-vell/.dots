{
  flake.modules.nixos.youtube-music =
    {
      pkgs,
      lib,
      config,
      ...
    }:
    let
      umbrielEnabled = config.programs.umbriel.enable or false;

      ublockOriginLite = pkgs.fetchzip {
        url = "https://github.com/uBlockOrigin/uBOL-home/releases/download/2026.1218.1630/uBOLite_2026.1218.1630.chromium.zip";
        stripRoot = false;
        hash = "sha256-o4IyaZFdBrRU7/0AopcrHWPk7ph5PrqFeFgNxFX41M8=";
      };

      # Isolated Chromium profile with only uBlock Origin Lite loaded (disables
      # system ExtensionInstallForcelist dev extensions and regular profile add-ons).
      ytMusicLaunch = pkgs.writeShellApplication {
        name = "yt-music-launch";
        runtimeInputs = [ pkgs.chromium ];
        text = ''
          profile="''${XDG_DATA_HOME:-$HOME/.local/share}/yt-music-chromium"
          mkdir -p "$profile"
          exec chromium \
            --user-data-dir="$profile" \
            --disable-extensions-except=${ublockOriginLite} \
            --load-extension=${ublockOriginLite} \
            --app=https://music.youtube.com
        '';
      };

      ytMusicCtl = pkgs.writeShellApplication {
        name = "yt-music-ctl";
        runtimeInputs = [
          config.programs.umbriel.package
          pkgs.jq
          pkgs.systemd
          pkgs.gawk
        ];
        text = ''
          case "''${1:-}" in
            toggle) method="PlayPause" ;;
            next) method="Next" ;;
            previous) method="Previous" ;;
            *)
              echo "usage: yt-music-ctl toggle|next|previous" >&2
              exit 2
              ;;
          esac

          pid="$(umbriel windows --json 2>/dev/null \
            | jq -r 'first(.[] | select(.scratchpad == "ytmusic") | .pid) // empty')" || pid=""
          if [ -n "$pid" ]; then
            player="org.mpris.MediaPlayer2.chromium.instance''${pid}"
          else
            player="$(busctl --user list --no-legend \
              | awk '$1 ~ /^org\.mpris\.MediaPlayer2\.chromium\./ { print $1; exit }')"
          fi
          [ -n "$player" ] || exit 0

          exec busctl --user call "$player" \
            /org/mpris/MediaPlayer2 \
            org.mpris.MediaPlayer2.Player \
            "$method"
        '';
      };

      desktopItem = pkgs.makeDesktopItem {
        name = "youtube-music";
        desktopName = "YouTube Music";
        comment = "YouTube Music in a hidden Umbriel scratchpad";
        exec = "${config.programs.umbriel.package}/bin/umbriel msg scratchpad-toggle ytmusic";
        icon = "multimedia-player";
        categories = [
          "AudioVideo"
          "Audio"
          "Player"
        ];
      };
    in
    lib.mkIf umbrielEnabled {
      environment.systemPackages = [
        desktopItem
        ytMusicLaunch
        ytMusicCtl
      ];

      host.umbriel.settings = {
        scratchpad = [
          {
            name = "ytmusic";
            spawn_when_empty = lib.getExe ytMusicLaunch;
            capture_launches = false;
            hide_when_empty = true;
            proportional_size = true;
          }
        ];

        window_rule = [
          {
            match.app_id = "^chrom(e|ium)-music[.]youtube[.]com";
            default_scratchpad = "ytmusic";
            default_floating = true;
            default_floating_size_px = {
              width = 1200;
              height = 800;
            };
          }
        ];

        keybinds."Mod+Shift+M" = {
          action = "scratchpad-toggle ytmusic";
          repeat = false;
        };
      };
    };
}
