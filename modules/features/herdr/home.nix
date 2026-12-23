{
  # Herdr's interface: ./config mirrors ~/.config/herdr-app one to one
  # (keys.json, layouts/, mods/<name>/, assets/).
  #
  # Mods are named <domain>-<role> (github-panel, tab-bar, file-view); the role
  # suffix keeps them clear of the mods Herdr ships (agents, tabs, pane, ...).
  #
  # Shared JavaScript lives in ./lib. A mod opts in with a symlink under its own
  # lib/ (config/mods/github-view/lib/rich -> ../../../../lib/rich) and imports
  # "./lib/rich/markdown.js". Herdr's loader only takes real files inside the
  # mod folder, so the deploy follows those links and copies. `herdr-sync` does
  # the same from the working tree for hot reload, and lints every reference
  # between mods, layouts and keys; the same lint gates the system build, and so
  # do the tests in ./tests.
  flake.modules.nixos.herdr =
    {
      pkgs,
      config,
      lib,
      ...
    }:
    let
      jsonFormat = pkgs.formats.json { };
      normalUsers = lib.filter (u: u.isNormalUser) (lib.attrValues config.users.users);

      # Merged into writable ~/.gemini/config/hooks.json on activation so user
      # hooks added via agy's `/hooks` UI are preserved alongside this entry.
      agyHooksPatch = jsonFormat.generate "herdr-agy-hooks-patch.json" {
        herdr-image-preview = {
          PostToolUse = [
            {
              matcher = "read_file|view_file";
              hooks = [
                {
                  type = "command";
                  command = "python3 ~/.config/herdr-app/mods/image-strip/hook.py";
                  timeout = 10;
                }
              ];
            }
          ];
        };
      };

      materialIcons = import ./_material-icons.nix { inherit pkgs; };

      # Files built by Nix, by their path under lib/. The repo keeps a
      # placeholder at that path (first line `// @generated-placeholder`).
      generated = {
        "material-icons/data.js" = materialIcons.data;
        "rich/emoji-data.js" = emojiData;
      };

      # GitHub's `:alias:` emoji, one `alias emoji` pair per line
      # (MIT, Copyright (c) 2019 GitHub, Inc.).
      emojiData =
        pkgs.runCommand "herdr-emoji-data.js"
          {
            nativeBuildInputs = [ pkgs.jq ];
            gemoji = pkgs.fetchurl {
              url = "https://raw.githubusercontent.com/github/gemoji/fadaeaf1f1a9be82b321316a6c5502e43138b2f6/db/emoji.json";
              hash = "sha256-sXSuKusyG1L2Stuf9BL5ZqfzOIOdeAeE3RXcrXAsLdY=";
            };
          }
          ''
            {
              echo 'export const GITHUB_EMOJI_ALIASES = `'
              jq -r '.[] | .emoji as $e | .aliases[] | "\(.) \($e)"' "$gemoji"
              echo '`;'
            } > $out
          '';

      # Every file under ./config, with symlinks followed.
      isDir = path: builtins.pathExists (toString path + "/.");
      walk =
        rel:
        lib.concatLists (
          lib.mapAttrsToList (
            name: type:
            let
              child = if rel == "" then name else "${rel}/${name}";
              directory = type == "directory" || (type == "symlink" && isDir (./config + "/${child}"));
            in
            if directory then walk child else [ child ]
          ) (builtins.readDir (./config + "/${rel}"))
        );

      sourceOf =
        rel:
        let
          shared = builtins.match "mods/[^/]+/lib/(.+)" rel;
        in
        if shared == null then
          ./config + "/${rel}"
        else
          # A mod's lib/ holds only links to ./lib entries of the same name, so
          # read the original and keep symlinks out of the deployed sources.
          generated.${lib.head shared} or (./lib + "/${lib.head shared}");

      configFiles = lib.listToAttrs (
        map (
          rel:
          lib.nameValuePair "herdr-app/${rel}" {
            source = sourceOf rel;
            type = "copy";
          }
        ) (walk "")
      );

      generatedEnv = lib.concatStringsSep ":" (
        lib.mapAttrsToList (name: path: "${name}=${path}") generated
      );

      # Sync ./config from ~/.dots straight into ~/.config/herdr-app for hot
      # reload while iterating, without a nixos-rebuild switch.
      herdrSync = pkgs.writeShellApplication {
        name = "herdr-sync";
        runtimeInputs = [ pkgs.python3 ];
        text = ''
          export HERDR_GENERATED="''${HERDR_GENERATED:-${generatedEnv}}"
          exec python3 ${./tools/herdr-sync.py} "$@"
        '';
      };

      # Local SQLite + FTS5 cache CLI for GitHub Issues & PRs (shared by Herdr
      # mods and coding agents).
      ghCache = pkgs.writeShellApplication {
        name = "gh-cache";
        runtimeInputs = [
          pkgs.python3
          pkgs.gh
          pkgs.git
        ];
        text = ''
          exec python3 ${./config/tools/gh-cache.py} "$@"
        '';
      };

      # Let coordinator agents publish status updates, progress, and interactive
      # asks into Herdr's "How it's going" panel.
      herdrPulse = pkgs.writeShellApplication {
        name = "herdr-pulse";
        runtimeInputs = [ pkgs.python3 ];
        text = ''
          exec python3 ${./config/tools/herdr-pulse.py} "$@"
        '';
      };

      herdrLint =
        pkgs.runCommand "herdr-config-lint"
          {
            nativeBuildInputs = [ pkgs.python3 ];
            HERDR_GENERATED = generatedEnv;
          }
          ''
            python3 ${./tools/herdr-sync.py} --lint --src ${./.} --dst /var/empty
            touch $out
          '';

      # The mods run against stand-ins for Herdr's modules (./tests/support).
      herdrTests =
        pkgs.runCommand "herdr-config-tests"
          {
            nativeBuildInputs = [
              pkgs.nodejs
              pkgs.python3
            ];
          }
          ''
            cd ${./.}
            node --import ./tests/support/register.js --test tests/*.test.js
            python3 tests/test_tools.py
            touch $out
          '';
    in
    {
      environment.systemPackages = [
        herdrSync
        ghCache
        herdrPulse
      ];

      system.checks = [
        herdrLint
        herdrTests
      ];

      hjem.extraModules = [
        {
          xdg.config.files = configFiles // {
            "herdr-app/material-icons".source = materialIcons.dir;
            "herdr-core/config.toml".text = ''
              # Hold incoming `hc send` and parent notes while a typed draft sits in the
              # prompt (default 60s expires if you pause to read or think).
              draft_wait = 3600

              # Quiet pause after any key (default 3s) before delivering when no typed draft
              # is detected.
              notes_quiet = 3
            '';
          };
          files = {
            ".agents/skills/gh-cache/SKILL.md" = {
              source = ./skills/gh-cache/SKILL.md;
              type = "copy";
            };
            ".claude/skills/gh-cache/SKILL.md" = {
              source = ./skills/gh-cache/SKILL.md;
              type = "copy";
            };
            ".agents/skills/herdr-pulse/SKILL.md" = {
              source = ./skills/herdr-pulse/SKILL.md;
              type = "copy";
            };
            ".claude/skills/herdr-pulse/SKILL.md" = {
              source = ./skills/herdr-pulse/SKILL.md;
              type = "copy";
            };
          };
        }
      ];

      system.activationScripts.herdrAgyHooks = lib.stringAfter [ "users" ] ''
        ${lib.concatMapStringsSep "\n" (u: ''
          dir=${lib.escapeShellArg "${u.home}/.gemini/config"}
          target="$dir/hooks.json"
          mkdir -p "$dir"
          chown --reference=${lib.escapeShellArg u.home} "$dir"
          tmp="$target.tmp.$$"
          if [ -s "$target" ] && ${pkgs.jq}/bin/jq -s '.[0] * .[1]' "$target" ${agyHooksPatch} >"$tmp" 2>/dev/null; then
            mv "$tmp" "$target"
          else
            rm -f "$tmp"
            cp ${agyHooksPatch} "$target"
          fi
          chown --reference=${lib.escapeShellArg u.home} "$target"
          chmod 644 "$target"
        '') normalUsers}
      '';
    };
}
