{
  inputs,
  self,
  ...
}:
{
  flake.modules.nixos.agents =
    {
      pkgs,
      config,
      lib,
      ...
    }:
    let
      jsonFormat = pkgs.formats.json { };
      normalUsers = lib.filter (u: u.isNormalUser) (lib.attrValues config.users.users);

      claudeKeybindings = jsonFormat.generate "claude-keybindings.json" {
        "$schema" = "https://www.schemastore.org/claude-code-keybindings.json";
        bindings = [
          {
            context = "Chat";
            bindings = {
              f5 = "voice:pushToTalk";
            };
          }
        ];
      };

      # Merged into writable ~/.claude/settings.json on activation so Claude Code
      # can still mutate runtime keys (model, plugins, theme, ...) freely.
      claudeSettingsPatch = jsonFormat.generate "claude-settings-patch.json" {
        voice = {
          enabled = true;
          mode = "tap";
        };
        voiceEnabled = true;
      };

      # Merged into writable ~/.gemini/antigravity-cli/settings.json on activation
      # so agy can still mutate runtime keys (model, permissions, workspaces, ...).
      # Keep inline rendering (`"default"`) so agy does not capture the mouse and
      # Herdr's native highlight-to-copy (`copy_on_select`) works identically to
      # Claude Code across both chat history and the prompt box.
      agySettingsPatch = jsonFormat.generate "agy-settings-patch.json" {
        altScreenMode = "default";
      };

      unstable = import inputs.nixpkgs-unstable {
        inherit (pkgs.stdenv.hostPlatform) system;
        config.allowUnfreePredicate =
          pkg:
          builtins.elem (lib.getName pkg) [
            "antigravity-cli"
            "claude-code"
            "grok-build"
          ];
      };
      # nixos-unstable ships the legacy 1.x stock build; pin the unified Grok
      # Build (Cursor CLI + Grok CLI merge) and expose it as `grok` only: the other
      # names (`agent`, `agent-host`, `cursor-agent`) are the same program, and
      # `agent` makes Herdr list Cursor next to Grok. Bump from https://x.ai/cli/unified/latest
      # and https://x.ai/cli/unified/agent-host-<ver>-linux-x86_64.sha256.
      grokBuild = unstable.grok-build.overrideAttrs (old: rec {
        version = "2.0.25";
        src = pkgs.fetchurl {
          url = "https://x.ai/cli/unified/agent-host-${version}-linux-x86_64";
          hash = "sha256-vqtVh02ADQwSlG80nyUI6Dxkz0dzwD83dhHa/PMOb28=";
        };
        dontStrip = true;
        # After the install check, which insists on the `agent` link.
        postInstallCheck = (old.postInstallCheck or "") + ''
          rm "$out/bin/agent"
        '';
      });
      # nixos-unstable trails upstream releases; pin claude-code to a newer
      # build via the package's `manifest` arg. Bump from
      # https://downloads.claude.ai/claude-code-releases/<ver>/manifest.zst.json
      claudeCode = unstable.claude-code.override {
        manifest = {
          version = "2.1.354";
          platforms.linux-x64 = {
            binary = "claude.zst";
            checksum = "0c55b4b22dc71e21a9083c3850a413c9659d820ef7fd56dd3faaacd463317b3b";
          };
        };
      };
      # nixos-unstable trails upstream; pin the current Antigravity CLI on top of
      # the packaged release (one `antigravity` binary, installed as `agy`).
      # Bump from
      # https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
      antigravityCli = unstable.antigravity-cli.overrideAttrs (old: {
        version = "1.6.1";
        src = pkgs.fetchurl {
          url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/linux-x64/cli_linux_x64.tar.gz";
          hash = "sha512-MLn0a401dPayZOpFmdmO8CbjK0bgvLFgUiHY4nlpaK33q15fr+/ec3Gbyl/DzEgf3CcWBh0EY8dpYVM+PrzywA==";
        };
        # Store paths are read-only, so the background self-updater can never
        # replace the binary; disable it instead of letting it fail on every run.
        nativeBuildInputs = (old.nativeBuildInputs or [ ]) ++ [ pkgs.makeWrapper ];
        postInstall = (old.postInstall or "") + ''
          wrapProgram $out/bin/agy --set-default AGY_CLI_DISABLE_AUTO_UPDATE true
        '';
      });
    in
    {
      environment.systemPackages = [
        unstable.opencode
        grokBuild
        claudeCode
        antigravityCli
      ];

      hjem.extraModules = [
        {
          files = {
            ".claude/keybindings.json".source = claudeKeybindings;
            # Agent skill: transcript of an online video, from captions or local
            # whisper.cpp. SKILL.md invokes the script by its ~/.claude path so
            # agents reading ~/.agents share the same copy.
            ".agents/skills/video-transcribe/SKILL.md" = {
              source = "${self}/harness/skills/video-transcribe/SKILL.md";
              type = "copy";
            };
            ".claude/skills/video-transcribe/SKILL.md" = {
              source = "${self}/harness/skills/video-transcribe/SKILL.md";
              type = "copy";
            };
            ".claude/skills/video-transcribe/scripts/transcribe.sh" = {
              source = "${self}/harness/skills/video-transcribe/scripts/transcribe.sh";
              type = "copy";
              permissions = "755";
            };
          };
        }
      ];

      system.activationScripts.claudeSettings = lib.stringAfter [ "users" ] ''
        ${lib.concatMapStringsSep "\n" (u: ''
          dir=${lib.escapeShellArg "${u.home}/.claude"}
          target="$dir/settings.json"
          mkdir -p "$dir"
          chown --reference=${lib.escapeShellArg u.home} "$dir"
          tmp="$target.tmp.$$"
          if [ -s "$target" ] && ${pkgs.jq}/bin/jq -s '.[0] * .[1]' "$target" ${claudeSettingsPatch} >"$tmp" 2>/dev/null; then
            mv "$tmp" "$target"
          else
            rm -f "$tmp"
            cp ${claudeSettingsPatch} "$target"
          fi
          chown --reference=${lib.escapeShellArg u.home} "$target"
          chmod 644 "$target"
        '') normalUsers}
      '';

      system.activationScripts.agySettings = lib.stringAfter [ "users" ] ''
        ${lib.concatMapStringsSep "\n" (u: ''
          dir=${lib.escapeShellArg "${u.home}/.gemini/antigravity-cli"}
          target="$dir/settings.json"
          mkdir -p "$dir"
          chown --reference=${lib.escapeShellArg u.home} "$dir"
          tmp="$target.tmp.$$"
          if [ -s "$target" ] && ${pkgs.jq}/bin/jq -s '.[0] * .[1]' "$target" ${agySettingsPatch} >"$tmp" 2>/dev/null; then
            mv "$tmp" "$target"
          else
            rm -f "$tmp"
            cp ${agySettingsPatch} "$target"
          fi
          chown --reference=${lib.escapeShellArg u.home} "$target"
          chmod 600 "$target"
        '') normalUsers}
      '';
    };
}
