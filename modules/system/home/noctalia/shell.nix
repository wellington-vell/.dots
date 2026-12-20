{
  self,
  inputs,
  ...
}:
{
  flake.modules.nixos.noctalia =
    {
      pkgs,
      lib,
      config,
      ...
    }:
    let
      toml = pkgs.formats.toml { };

      normalHomes = lib.pipe config.users.users [
        lib.attrValues
        (lib.filter (u: u.isNormalUser))
        (map (u: u.home))
      ];

      # Noctalia's built-in "Screenshot saved" toast has no open action.
      # Pipe the capture into this helper so click/Open runs Loupe directly
      # (xdg-open would hit Chromium's image/png MIME claim on this system).
      noctaliaScreenshotNotify = pkgs.writeShellApplication {
        name = "noctalia-screenshot-notify";
        runtimeInputs = [
          pkgs.libnotify
          pkgs.loupe
        ];
        text = ''
          # Drain PNG stdin from Noctalia's pipe_command.
          cat >/dev/null
          path="''${NOCTALIA_SCREENSHOT_PATH:-}"
          if [[ -z "$path" || ! -f "$path" ]]; then
            exit 0
          fi
          action="$(notify-send \
            --app-name=Screenshot \
            --icon="$path" \
            --action=default=Open \
            --wait \
            --expire-time=10000 \
            "Screenshot saved" \
            "$path")"
          if [[ "$action" == "default" ]]; then
            loupe "$path"
          fi
        '';
      };

      wallpapers = "${self}/assets/wallpapers";

      # Local plugins: the SUPER+K keybinds cheat sheet (./plugins/keybinds).
      localPlugins = pkgs.linkFarm "noctalia-local-plugins" [
        {
          name = "keybinds";
          path = ./plugins/keybinds;
        }
      ];

      # After templates rewrite theme files, nudge running apps to pick them up.
      # Umbriel watches ~/.config/umbriel/noctalia.toml directly and Ghostty is
      # reloaded by its builtin apply.sh; Neovim needs a SIGUSR1 nudge.
      noctaliaOnColorsChanged = pkgs.writeShellApplication {
        name = "noctalia-on-colors-changed";
        runtimeInputs = [ pkgs.procps ];
        text = ''
          # LazyVim / neovim: community apply.sh also signals; nudge again after writes.
          pkill -SIGUSR1 -x nvim >/dev/null 2>&1 || true
        '';
      };

      settings = {
        bar.default = {
          start = [
            "control-center"
            "launcher"
            "wallpaper"
            "workspaces"
          ];
          end = [
            "media"
            "yt_music"
            "tray"
            "notifications"
            "clipboard"
            "screenshot"
            "noctalia/screen_recorder:recorder"
            "network"
            "bluetooth"
            "input_volume"
            "volume"
            "brightness"
            "battery"
            "session"
          ];
        };

        # Stable /etc path so persisted wallpaper selections in settings.toml
        # don't break when old /nix/store/*-source paths are garbage-collected.
        wallpaper = {
          directory = "/etc/noctalia/wallpapers";
          default.path = "/etc/noctalia/wallpapers/nix-wallpaper-moonscape.png";
        };

        # Skip the 1.5s exit transition (which wipes to black while
        # ext-session-lock-v1 is still held) so unlock reveals the desktop
        # immediately without a black flash.
        lockscreen = {
          transition = [ ];
          transition_duration = 0.0;
        };

        # Feeds Weather, Night Light, and Theme auto (not host.timeZone —
        # clocks already follow the system TZ from host.timeZone).
        location.auto_locate = true;

        # App theming: IDs only — palette/mode stay in settings.toml (GUI).
        # After rebuild, drop [theme.templates] from settings.toml so it cannot
        # shadow this list (arrays replace wholesale, they do not merge).
        theme.templates = {
          enable_builtin_templates = true;
          enable_community_templates = true;
          builtin_ids = [
            "gtk3"
            "gtk4"
            "ghostty"
            "umbriel"
            "kcolorscheme"
            "qt"
            "starship"
          ];
          community_ids = [
            "opencode"
            "neovim"
            "steam"
            "fzf"
            "lazygit"
          ];
        };

        # Builtin ghostty apply.sh reloads the terminal and Umbriel watches
        # noctalia.toml directly; neovim needs the colors_changed hook below.
        # Stable /etc path so rebuilds update the script without a Noctalia restart
        # (store-absolute paths stay frozen in the long-lived daemon env).
        hooks.colors_changed = [ "/etc/noctalia/on-colors-changed" ];

        widget.media.hide_when_no_media = true;
        widget.yt_music = {
          type = "custom_button";
          glyph = "brand-youtube-filled";
          tooltip = "YouTube Music (left: toggle, right: play/pause, scroll: next/prev)";
          actions = {
            left = "exec umbriel msg scratchpad-toggle ytmusic";
            right = "exec yt-music-ctl toggle";
            scroll_up = "exec yt-music-ctl next";
            scroll_down = "exec yt-music-ctl previous";
          };
        };
        widget.network.show_label = false;
        widget.input_volume = {
          type = "volume";
          device = "input";
          hide_when_inactive = false;
          actions = {
            left = "mic-mute";
            scroll_up = "mic-volume-up";
            scroll_down = "mic-volume-down";
          };
        };

        plugins.enabled = [
          "noctalia/screen_recorder"
          "wellington-vell/keybinds"
        ];
        # Declaring sources replaces Noctalia's defaults, so keep official +
        # community listed.
        plugins.source = [
          {
            name = "official";
            kind = "git";
            location = "https://github.com/noctalia-dev/official-plugins";
            enabled = true;
          }
          {
            name = "community";
            kind = "git";
            location = "https://github.com/noctalia-dev/community-plugins";
            enabled = true;
          }
          {
            name = "local";
            kind = "path";
            location = "${localPlugins}";
            enabled = true;
          }
        ];
        # Screen glyphs instead of the default "video" one.
        # AAC audio: the default Opus-in-MP4 is rejected by WhatsApp and some players.
        plugin_settings."noctalia/screen_recorder" = {
          audio_codec = "aac";
          glyph_unavailable = "screen-share-off";
          glyph_idle = "screen-share";
          glyph_pending = "screen-share";
          glyph_recording = "screen-share";
        };

        shell.avatar_path = "/etc/noctalia/avatar.jpg";
        shell.screenshot = {
          pipe_to_command = true;
          pipe_command = lib.getExe noctaliaScreenshotNotify;
        };

        notification.filter."hide-screenshot-saved" = {
          enabled = true;
          match = "Noctalia";
          match_content = "Screenshot saved";
          show_toast = false;
          play_sound = false;
        };

        control_center.shortcuts = [
          { type = "wifi"; }
          { type = "bluetooth"; }
          { type = "caffeine"; }
          { type = "nightlight"; }
          { type = "notification"; }
          { type = "power_profile"; }
          { type = "noctalia/screen_recorder:toggle"; }
        ];
      };

      # Minimal placeholder so first login before a template resolve is safe.
      ghosttyThemeSeed = pkgs.writeText "ghostty-noctalia-theme" ''
        # Seeded until Noctalia's ghostty template overwrites this file.
        background = #1a1b26
        foreground = #c0caf5
      '';

      noctaliaPkg = inputs.noctalia.packages.${pkgs.stdenv.hostPlatform.system}.default;

      # Store-managed config home: Noctalia reads $NOCTALIA_CONFIG_HOME/noctalia/*.toml
      # (no ~/.config symlink / activationScripts).
      configHome =
        let
          configToml = toml.generate "config.toml" settings;
        in
        pkgs.runCommand "noctalia-config-home" { } ''
          ${lib.getExe noctaliaPkg} config validate ${configToml}
          mkdir -p $out/noctalia
          ln -s ${configToml} $out/noctalia/config.toml
        '';

      noctaliaWrapped = pkgs.symlinkJoin {
        name = "noctalia-with-config";
        paths = [ noctaliaPkg ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        postBuild = ''
          wrapProgram $out/bin/noctalia \
            --set NOCTALIA_CONFIG_HOME /etc/noctalia-config-home \
            --run 'export STARSHIP_CONFIG="''${STARSHIP_CONFIG:-$HOME/.config/starship.toml}"'
        '';
      };

      # Activation runs while a changed NetworkManager is stopped; Noctalia
      # started then shows no networks, so wait (bounded) for it to return.
      noctaliaRelaunch = pkgs.writeShellScript "noctalia-relaunch" ''
        for _ in $(${pkgs.coreutils}/bin/seq 60); do
          ${pkgs.systemd}/bin/busctl --system status org.freedesktop.NetworkManager >/dev/null 2>&1 && break
          ${pkgs.coreutils}/bin/sleep 0.5
        done
        exec ${noctaliaWrapped}/bin/noctalia
      '';
    in
    {
      imports = [ inputs.noctalia.nixosModules.default ];

      programs.noctalia = {
        enable = true;
        package = noctaliaWrapped;
        recommendedServices.enable = true;
      };

      # Installs gpu-screen-recorder and wraps gsr-kms-server with cap_sys_admin.
      programs.gpu-screen-recorder.enable = true;

      environment.sessionVariables.QT_QPA_PLATFORMTHEME = "qt6ct";

      # Stable paths: long-lived Noctalia keeps env from launch, and persisted
      # state (settings.toml) records wallpaper paths verbatim; /etc symlinks
      # update on rebuild so hooks/config/assets survive Nix GC.
      environment.etc."noctalia-config-home".source = configHome;
      environment.etc."noctalia/on-colors-changed".source = lib.getExe noctaliaOnColorsChanged;
      environment.etc."noctalia/wallpapers".source = wallpapers;
      environment.etc."noctalia/avatar.jpg".source = "${self}/assets/avatar.jpg";

      environment.systemPackages = [
        noctaliaScreenshotNotify
        pkgs.slurp
        pkgs.libnotify
        pkgs.xdg-utils
        pkgs.loupe
        pkgs.adw-gtk3
        pkgs.kdePackages.qt6ct
      ];

      # qt6ct pointing at Noctalia's generated scheme.
      hjem.extraModules = [
        (
          { config, ... }:
          {
            xdg.config.files."qt6ct/qt6ct.conf".text = ''
              [Appearance]
              custom_palette=true
              color_scheme_path=${config.xdg.config.directory}/qt6ct/colors/noctalia.conf
              style=Fusion
            '';
          }
        )
      ];

      # Writable theme targets — Noctalia's apply hooks overwrite these at runtime.
      # Do not manage gtk.css / qt colors / noctalia.toml via hjem.
      system.activationScripts.noctaliaTheming = lib.stringAfter [ "users" ] (
        lib.concatMapStrings (
          home:
          let
            h = lib.escapeShellArg home;
          in
          ''
            mkdir -p ${h}/.config/ghostty/themes \
                     ${h}/.config/qt6ct/colors

            if [ ! -e ${h}/.config/ghostty/themes/noctalia ]; then
              cp ${ghosttyThemeSeed} ${h}/.config/ghostty/themes/noctalia
              chmod u+w ${h}/.config/ghostty/themes/noctalia
            fi

            # Editors use Bearded Theme now — drop the old Noctalia sideload so
            # VS Code falls back to the Nix-provided BeardedBear theme.
            rm -rf ${h}/.vscode/extensions/noctalia.noctaliatheme-0.0.5 \
                   ${h}/.vscode/extensions/noctalia.noctaliatheme-*-universal

            # Migrate persisted /nix/store/*-source/assets/wallpapers/ paths in
            # settings.toml to the stable /etc/noctalia/wallpapers symlink.
            if [ -f ${h}/.local/state/noctalia/settings.toml ] && \
               ${pkgs.gnugrep}/bin/grep -q '/nix/store/[^"/]*-source/assets/wallpapers/' ${h}/.local/state/noctalia/settings.toml; then
              ${pkgs.gnused}/bin/sed -i -E \
                's|/nix/store/[^"/]+-source/assets/wallpapers/|/etc/noctalia/wallpapers/|g' \
                ${h}/.local/state/noctalia/settings.toml
              chown --reference=${h} ${h}/.local/state/noctalia/settings.toml 2>/dev/null || true
            fi

            chown -R --reference=${h} \
              ${h}/.config/ghostty \
              ${h}/.config/qt6ct \
              2>/dev/null || true
          ''
        ) normalHomes
      );

      # Relaunch Noctalia when its package or config changed, so a rebuild applies
      # without a manual restart. Activation runs as root with a minimal PATH (no
      # umbriel/pkill), so use store paths, and borrow the compositor session from
      # the running Noctalia's environment. Starting the new store path directly
      # avoids resolving `noctalia` through a not-yet-switched /run/current-system.
      system.activationScripts.noctaliaRelaunch = lib.stringAfter [ "etc" "noctaliaTheming" "users" ] ''
        stamp=/run/noctalia-generation
        want=${lib.escapeShellArg "${noctaliaWrapped} ${configHome}"}
        if [ "$(cat "$stamp" 2>/dev/null)" != "$want" ]; then
          user=""
          sessionEnv=""
          for pid in $(${pkgs.procps}/bin/pgrep -f '[.]noctalia-wrapped'); do
            if [ -z "$user" ]; then
              user="$(stat -c %U "/proc/$pid" 2>/dev/null)" || user=""
              sessionEnv="$(tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null \
                | grep -E '^(XDG_RUNTIME_DIR|UMBRIEL_SOCKET|WAYLAND_DISPLAY)=')" || sessionEnv=""
            fi
            kill "$pid" 2>/dev/null || true
          done
          for _ in $(seq 30); do
            ${pkgs.procps}/bin/pgrep -f '[.]noctalia-wrapped' >/dev/null || break
            sleep 0.1
          done
          ${pkgs.procps}/bin/pkill -9 -f '[.]noctalia-wrapped' || true

          if [ -n "$user" ] && printf '%s\n' "$sessionEnv" | grep -q '^UMBRIEL_SOCKET='; then
            # shellcheck disable=SC2086
            runuser -u "$user" -- env $sessionEnv \
              ${config.programs.umbriel.package}/bin/umbriel msg spawn \
              ${noctaliaRelaunch} >/dev/null 2>&1 || true
          fi
          echo "$want" >"$stamp"
        fi
      '';
    };
}
