{
  flake.modules.nixos.umbriel = {
    host.umbriel.settings = {
      general = {
        # The Noctalia keybinds panel (SUPER+K) replaces the startup cheatsheet.
        show_cheatsheet = false;
        # Pin Mod to Super (Umbriel uses Alt when nested, e.g. testing in a session).
        mod_key = "Super";
      };

      input = {
        keyboard = {
          layout = "us";
          numlock_toggle = true;
        };
        focus.follows_mouse = "sloppy";
        touchpad.natural_scroll = false;
        # 3-finger horizontal swipe switches workspaces by default.
      };

      layout = {
        mode = "dwindle";
        gap = 5;
        dwindle.preserve_split = true;
        master.new_becomes_master = true;
      };

      appearance = {
        prefer_no_csd = true;
        border_width = 1;
        corner_radius = 10;
        shadow.enabled = true;
        blur = {
          enabled = true;
          radius = 3;
          passes = 1;
        };
      };

      # Border / overview colors come from Noctalia's umbriel template
      # (~/.config/umbriel/noctalia.toml). Do not set [colors.border] here:
      # the including file is applied last and would override the theme.
      colors = {
        shadow = "#1A1A1AEE";
        backdrop = "#000000FF";
      };

      window_rule = [
        {
          match.app_id = "^dev[.]noctalia[.]UmbrielSharePicker$";
          default_floating = true;
          default_floating_size_px = {
            width = 800;
            height = 600;
          };
          dim_behind = 0.3;
        }
        {
          match.app_id = "^dev[.]noctalia[.]UmbrielShortcuts$";
          default_floating = true;
          default_floating_size_px = {
            width = 940;
            height = 640;
          };
          dim_behind = 0.3;
        }
        {
          match.title = "^(Picture-in-Picture|Picture in picture)$";
          default_floating = true;
          default_maximize = false;
          default_position = {
            x = 20;
            y = 20;
            anchor = "bottom_right";
          };
        }
      ];
    };
  };
}
