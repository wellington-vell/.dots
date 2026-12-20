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
      environment.systemPackages = [ desktopItem ];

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
