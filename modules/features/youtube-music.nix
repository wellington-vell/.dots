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

      ytMusicCtl = pkgs.writeShellApplication {
        name = "yt-music-ctl";
        runtimeInputs = [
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

          player="$(busctl --user list --no-legend \
            | awk '$1 ~ /^org\.mpris\.MediaPlayer2\.chromium\./ { print $1; exit }')"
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
        ytMusicCtl
      ];

      host.umbriel.settings = {
        scratchpad = [
          {
            name = "ytmusic";
            spawn_when_empty = "${lib.getExe pkgs.chromium} --app=https://music.youtube.com";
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
