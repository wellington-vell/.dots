{
  # Herdr: desktop app for terminals and coding agents (https://herdr.dev).
  # Upstream only ships a curl|sh installer into ~/.local; wrap its prebuilt
  # tarballs instead. The app is the GUI; herdr-core (`hc`) is the runtime
  # that keeps terminals alive, found via /run/current-system/sw/bin.
  # Bump from https://releases.herdr.dev/app/latest.json and
  # https://releases.herdr.dev/core/latest.json (sha256 there is hex:
  # `nix hash convert --to sri --hash-algo sha256 <hex>`).
  flake.modules.nixos.herdr =
    { pkgs, lib, ... }:
    let
      herdrCore = pkgs.stdenvNoCC.mkDerivation rec {
        pname = "herdr-core";
        version = "0.1.23";
        src = pkgs.fetchurl {
          url = "https://releases.herdr.dev/core/${version}/herdr-core-linux-x86_64.tar.gz";
          hash = "sha256-wneaGD2NrlGD4Io0krf8sk6V1domOGQoNlqISpwCBm0=";
        };
        sourceRoot = ".";
        # Static binary: nothing to patch.
        installPhase = ''
          runHook preInstall
          install -Dm755 herdr-core $out/bin/herdr-core
          ln -s herdr-core $out/bin/hc
          runHook postInstall
        '';
      };

      herdrApp = pkgs.stdenv.mkDerivation rec {
        pname = "herdr-app";
        version = "0.1.21";
        src = pkgs.fetchurl {
          url = "https://releases.herdr.dev/app/${version}/herdr-app-linux-x86_64.tar.gz";
          hash = "sha256-vNUFWyMJJozdnn+ktt36Pjq8XG/7Ez3L5hzqRKSlHTU=";
        };
        nativeBuildInputs = [
          pkgs.autoPatchelfHook
          pkgs.makeWrapper
        ];
        buildInputs = [
          pkgs.libxcb
          pkgs.libxkbcommon
          pkgs.stdenv.cc.cc.lib
        ];
        dontConfigure = true;
        dontBuild = true;
        installPhase = ''
          runHook preInstall
          install -Dm755 herdr-app $out/libexec/herdr-app
          install -Dm444 herdr-app.svg $out/share/icons/hicolor/scalable/apps/herdr-app.svg
          runHook postInstall
        '';
        # Wayland/EGL/Vulkan are dlopened at runtime. Self-update can't touch
        # the store, and telemetry is on by default upstream: turn both off.
        postFixup = ''
          makeWrapper $out/libexec/herdr-app $out/bin/herdr-app \
            --prefix LD_LIBRARY_PATH : ${
              lib.makeLibraryPath [
                pkgs.wayland
                pkgs.libGL
                pkgs.vulkan-loader
                pkgs.libxkbcommon
              ]
            } \
            --prefix PATH : ${
              lib.makeBinPath [
                herdrCore
                pkgs.bat
                pkgs.ripgrep
              ]
            } \
            --set-default HERDR_APP_NO_UPDATE 1 \
            --set-default HERDR_TELEMETRY 0
        '';
      };

      herdrDesktop = pkgs.makeDesktopItem {
        name = "herdr-app";
        desktopName = "Herdr";
        comment = "Terminals and coding agents that keep running";
        exec = "herdr-app";
        icon = "herdr-app";
        startupWMClass = "herdr-app";
        categories = [ "Development" ];
      };

      # Reuse the same Material Icon Theme extension as VS Code for Herdr's
      # Files and Changes panels via custom cloned mods and layout.
      materialIconsExt = "${pkgs.vscode-extensions.pkief.material-icon-theme}/share/vscode/extensions/PKief.material-icon-theme";

      materialIconsJs =
        pkgs.runCommand "herdr-material-icons.js"
          {
            nativeBuildInputs = [ pkgs.python3 ];
          }
          ''
            python3 ${./gen-icons.py} ${materialIconsExt}/dist/material-icons.json $out
          '';

      materialIconsDir = pkgs.runCommand "herdr-material-icons" { } ''
        mkdir -p $out
        ln -s ${materialIconsExt}/icons/* $out/
        ln -sf ${./icons}/*.svg $out/
      '';

      # Mirror ./layouts and ./mods into ~/.config/herdr-app/.
      # Herdr's JS module loader rejects symlinks resolving outside a mod dir,
      # so every layout and mod file is deployed with type = "copy".
      copyTree =
        prefix: root:
        lib.listToAttrs (
          map (
            path:
            let
              rel = lib.removePrefix "${toString root}/" (toString path);
            in
            lib.nameValuePair "${prefix}/${rel}" {
              source = path;
              type = "copy";
            }
          ) (lib.filesystem.listFilesRecursive root)
        );

      materialIconMods = [
        "files-material"
        "changes-material"
        "viewer-material"
        "search-material"
        "quick-open"
      ];

      materialIconFiles = lib.listToAttrs (
        map (
          mod:
          lib.nameValuePair "herdr-app/mods/${mod}/icons.js" {
            source = materialIconsJs;
            type = "copy";
          }
        ) materialIconMods
      );

      # Share cc-gh-view's low-level rendering primitives (markdown, media, highlighting,
      # diagrams, emoji, lightbox) with cc-linear-view (Herdr requires real copies inside each mod).
      ccLinearViewSharedFiles = lib.listToAttrs (
        map
          (
            file:
            lib.nameValuePair "herdr-app/mods/cc-linear-view/${file}" {
              source = ./mods/cc-gh-view/${file};
              type = "copy";
            }
          )
          [
            "diagrams.js"
            "emoji.js"
            "highlight.js"
            "lightbox.js"
            "markdown.js"
            "media.js"
          ]
      );

      # Share canonical viewer-material tab opener/registry with every mod that opens files.
      viewerTabMods = [
        "files-material"
        "changes-material"
        "quick-open"
        "search-material"
      ];

      viewerTabSharedFiles = lib.listToAttrs (
        map (
          mod:
          lib.nameValuePair "herdr-app/mods/${mod}/viewer-tabs.js" {
            source = ./mods/viewer-material/viewer-tabs.js;
            type = "copy";
          }
        ) viewerTabMods
      );
      # Sync edited Herdr keys/layouts/mods from ~/.dots directly into ~/.config/herdr-app
      # for instant hot reload while iterating, without a full nixos-rebuild switch.
      herdrSync = pkgs.writeShellApplication {
        name = "herdr-sync";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.diffutils
          pkgs.findutils
        ];
        text = ''
          src="''${HERDR_DOTS_DIR:-$HOME/.dots/modules/features/herdr}"
          dst="''${HERDR_APP_HOME:-$HOME/.config/herdr-app}"

          if [ ! -d "$src" ]; then
            echo "herdr-sync: source directory not found: $src" >&2
            exit 1
          fi

          changed=0
          sync_file() {
            local from="$1" to="$2"
            if [ ! -e "$to" ] || ! cmp -s "$from" "$to"; then
              install -Dm644 "$from" "$to"
              echo "updated: ''${to#"$dst"/}"
              changed=$((changed + 1))
            fi
          }

          sync_file "$src/keys.json" "$dst/keys.json"

          while IFS= read -r -d "" f; do
            rel="''${f#"$src"/}"
            sync_file "$f" "$dst/$rel"
          done < <(find "$src/layouts" "$src/mods" -type f -print0)

          for f in diagrams.js emoji.js highlight.js lightbox.js markdown.js media.js; do
            sync_file "$src/mods/cc-gh-view/$f" "$dst/mods/cc-linear-view/$f"
          done

          for mod in files-material changes-material quick-open search-material; do
            sync_file "$src/mods/viewer-material/viewer-tabs.js" "$dst/mods/$mod/viewer-tabs.js"
          done

          if [ "$changed" -eq 0 ]; then
            echo "herdr-sync: already up to date"
          else
            echo "herdr-sync: synced $changed file(s) -> $dst"
          fi
        '';
      };
    in
    {
      environment.systemPackages = [
        herdrApp
        herdrCore
        herdrDesktop
        herdrSync
      ];

      hjem.extraModules = [
        {
          xdg.config.files =
            (copyTree "herdr-app/layouts" ./layouts)
            // (copyTree "herdr-app/mods" ./mods)
            // materialIconFiles
            // ccLinearViewSharedFiles
            // viewerTabSharedFiles
            // {
              "herdr-app/keys.json" = {
                source = ./keys.json;
                type = "copy";
              };
              "herdr-app/material-icons".source = materialIconsDir;
            };
        }
      ];
    };
}
