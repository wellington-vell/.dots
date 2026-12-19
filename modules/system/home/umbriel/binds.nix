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

      # Virtual-keyboard chord injector using a real US XKB keymap and real evdev
      # keycodes (KEY_C, KEY_V, KEY_INSERT). wtype assigns a fake keymap with
      # <K1>=9 (KEY_ESC) and tears it down immediately, which breaks Ghostty's
      # physical_key/unshifted_codepoint matching for Ctrl+Shift+V (sending
      # ^[[86;6u into tmux instead of pasting) and Ctrl+Insert.
      umbrielVkChord = pkgs.stdenv.mkDerivation {
        pname = "umbriel-vk-chord";
        version = "1.0";
        dontUnpack = true;
        nativeBuildInputs = [
          pkgs.pkg-config
          pkgs.wayland-scanner
        ];
        buildInputs = [
          pkgs.wayland
          pkgs.libxkbcommon
        ];
        srcFile = pkgs.writeText "umbriel-vk-chord.c" ''
          #define _GNU_SOURCE
          #include <errno.h>
          #include <linux/input-event-codes.h>
          #include <stdbool.h>
          #include <stdint.h>
          #include <stdio.h>
          #include <stdlib.h>
          #include <string.h>
          #include <sys/mman.h>
          #include <unistd.h>
          #include <wayland-client.h>
          #include <xkbcommon/xkbcommon.h>
          #include "virtual-keyboard-unstable-v1-client-protocol.h"

          struct state {
            struct wl_seat *seat;
            struct zwp_virtual_keyboard_manager_v1 *vk_mgr;
          };

          static void registry_global(void *data, struct wl_registry *reg, uint32_t name,
                                      const char *iface, uint32_t ver) {
            struct state *st = data;
            (void)ver;
            if (strcmp(iface, wl_seat_interface.name) == 0 && !st->seat) {
              st->seat = wl_registry_bind(reg, name, &wl_seat_interface, 1);
            } else if (strcmp(iface, zwp_virtual_keyboard_manager_v1_interface.name) == 0 && !st->vk_mgr) {
              st->vk_mgr = wl_registry_bind(reg, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
            }
          }

          static void registry_remove(void *data, struct wl_registry *reg, uint32_t name) {
            (void)data; (void)reg; (void)name;
          }

          static const struct wl_registry_listener reg_listener = {
            .global = registry_global,
            .global_remove = registry_remove,
          };

          static int write_all(int fd, const char *buf, size_t len) {
            size_t off = 0;
            while (off < len) {
              ssize_t n = write(fd, buf + off, len - off);
              if (n < 0) {
                if (errno == EINTR) continue;
                return -1;
              }
              off += (size_t)n;
            }
            return 0;
          }

          int main(int argc, char **argv) {
            bool dry_run = false;
            const char *chord = NULL;
            for (int i = 1; i < argc; i++) {
              if (strcmp(argv[i], "--dry-run") == 0) dry_run = true;
              else chord = argv[i];
            }
            if (!chord) {
              fprintf(stderr, "usage: umbriel-vk-chord [--dry-run] <ctrl+c|ctrl+v|ctrl+insert|ctrl+shift+v>\n");
              return 2;
            }

            bool want_ctrl = false, want_shift = false;
            uint32_t keycode = 0;
            if (strcmp(chord, "ctrl+c") == 0) {
              want_ctrl = true; keycode = KEY_C;
            } else if (strcmp(chord, "ctrl+v") == 0) {
              want_ctrl = true; keycode = KEY_V;
            } else if (strcmp(chord, "ctrl+insert") == 0) {
              want_ctrl = true; keycode = KEY_INSERT;
            } else if (strcmp(chord, "ctrl+shift+v") == 0) {
              want_ctrl = true; want_shift = true; keycode = KEY_V;
            } else {
              fprintf(stderr, "unknown chord: %s\n", chord);
              return 2;
            }

            struct xkb_context *ctx = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
            if (!ctx) { fprintf(stderr, "xkb_context_new failed\n"); return 1; }
            struct xkb_rule_names names = { .layout = "us" };
            struct xkb_keymap *keymap = xkb_keymap_new_from_names(ctx, &names, XKB_KEYMAP_COMPILE_NO_FLAGS);
            if (!keymap) { fprintf(stderr, "xkb_keymap_new_from_names failed\n"); return 1; }

            uint32_t mods = 0;
            xkb_mod_index_t ctrl_idx = xkb_keymap_mod_get_index(keymap, XKB_MOD_NAME_CTRL);
            xkb_mod_index_t shift_idx = xkb_keymap_mod_get_index(keymap, XKB_MOD_NAME_SHIFT);
            if (want_ctrl && ctrl_idx != XKB_MOD_INVALID) mods |= (1u << ctrl_idx);
            if (want_shift && shift_idx != XKB_MOD_INVALID) mods |= (1u << shift_idx);

            char *km_str = xkb_keymap_get_as_string(keymap, XKB_KEYMAP_FORMAT_TEXT_V1);
            if (!km_str) { fprintf(stderr, "xkb_keymap_get_as_string failed\n"); return 1; }
            size_t km_size = strlen(km_str) + 1;

            struct wl_display *dpy = wl_display_connect(NULL);
            if (!dpy) { fprintf(stderr, "wl_display_connect failed\n"); return 1; }
            struct state st = {0};
            struct wl_registry *reg = wl_display_get_registry(dpy);
            wl_registry_add_listener(reg, &reg_listener, &st);
            wl_display_roundtrip(dpy);
            if (!st.seat || !st.vk_mgr) {
              fprintf(stderr, "missing wl_seat or zwp_virtual_keyboard_manager_v1\n");
              return 1;
            }

            if (dry_run) {
              printf("ok: chord=%s keycode=%u mods=0x%x keymap_bytes=%zu\n", chord, keycode, mods, km_size);
              return 0;
            }

            int fd = memfd_create("umbriel-vk-keymap", MFD_CLOEXEC);
            if (fd < 0 || write_all(fd, km_str, km_size) < 0) {
              fprintf(stderr, "memfd write failed\n");
              return 1;
            }

            struct zwp_virtual_keyboard_v1 *vk =
                zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(st.vk_mgr, st.seat);
            zwp_virtual_keyboard_v1_keymap(vk, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, (uint32_t)km_size);
            wl_display_roundtrip(dpy);
            close(fd);

            zwp_virtual_keyboard_v1_modifiers(vk, mods, 0, 0, 0);
            wl_display_roundtrip(dpy);
            zwp_virtual_keyboard_v1_key(vk, 0, keycode, WL_KEYBOARD_KEY_STATE_PRESSED);
            wl_display_roundtrip(dpy);
            usleep(2000);
            zwp_virtual_keyboard_v1_key(vk, 0, keycode, WL_KEYBOARD_KEY_STATE_RELEASED);
            wl_display_roundtrip(dpy);
            zwp_virtual_keyboard_v1_modifiers(vk, 0, 0, 0, 0);
            wl_display_roundtrip(dpy);

            zwp_virtual_keyboard_v1_destroy(vk);
            wl_display_roundtrip(dpy);
            free(km_str);
            xkb_keymap_unref(keymap);
            xkb_context_unref(ctx);
            wl_display_disconnect(dpy);
            return 0;
          }
        '';
        buildPhase = ''
          wayland-scanner client-header \
            ${pkgs.wtype.src}/protocol/virtual-keyboard-unstable-v1.xml \
            virtual-keyboard-unstable-v1-client-protocol.h
          wayland-scanner private-code \
            ${pkgs.wtype.src}/protocol/virtual-keyboard-unstable-v1.xml \
            virtual-keyboard-unstable-v1-protocol.c
          $CC -O2 -Wall -Wextra -I. \
            "$srcFile" virtual-keyboard-unstable-v1-protocol.c \
            $(pkg-config --cflags --libs wayland-client xkbcommon) \
            -o umbriel-vk-chord
        '';
        installPhase = ''
          install -Dm755 umbriel-vk-chord $out/bin/umbriel-vk-chord
        '';
      };

      # Super+C / Super+V: universal copy/paste.
      # Terminals get Ctrl+Insert / Ctrl+Shift+V so copy never sends SIGINT and
      # paste reads the clipboard (Ghostty's Shift+Insert is primary selection).
      # Separate virtual keyboard, so the held Super is not seen.
      umbrielClip = pkgs.writeShellApplication {
        name = "umbriel-clip";
        runtimeInputs = [
          umbriel
          pkgs.jq
          umbrielVkChord
        ];
        text = ''
          app="$(umbriel focused-window --json 2>/dev/null \
            | jq -r '[.. | objects | select(has("app_id")) | .app_id][0] // ""' \
            | tr '[:upper:]' '[:lower:]')" || app=""
          term=false
          case "$app" in
            *ghostty* | *kitty* | *alacritty* | *foot* | *herdr*) term=true ;;
          esac
          case "''${1:-}" in
            copy)
              if $term; then umbriel-vk-chord ctrl+insert; else umbriel-vk-chord ctrl+c; fi
              ;;
            paste)
              if $term; then umbriel-vk-chord ctrl+shift+v; else umbriel-vk-chord ctrl+v; fi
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
