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
  # between mods, layouts and keys; the same lint gates the system build.
  flake.modules.nixos.herdr =
    { pkgs, lib, ... }:
    let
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
    in
    {
      environment.systemPackages = [ herdrSync ];

      system.checks = [ herdrLint ];

      hjem.extraModules = [
        {
          xdg.config.files = configFiles // {
            "herdr-app/material-icons".source = materialIcons.dir;
          };
        }
      ];
    };
}
