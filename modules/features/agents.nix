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
        # No "Co-Authored-By: Claude", "Generated with" or session link in commits and PRs.
        attribution = {
          commit = "";
          pr = "";
          sessionUrl = false;
        };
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
          version = "2.1.357";
          platforms.linux-x64 = {
            binary = "claude.zst";
            checksum = "c81b613497998c45b2e87dfb0416a35aefbe0656a7401a05b98d4b108032d2df";
          };
        };
      };
      # The stock wrapper exports unstable's alsa-lib in LD_LIBRARY_PATH, which every
      # command Claude runs inherits: programs on an older glibc (ffmpeg, dev shells)
      # then fail with "GLIBC_x.y not found". Only the embedded voice module needs it,
      # so put it in the binary instead. It must be DT_RPATH, not DT_RUNPATH, for the
      # libraries that the binary loads to inherit it.
      claudeCodeIsolated = claudeCode.overrideAttrs (old: {
        runtimeDependencies = [ unstable.alsa-lib ];
        patchelfFlags = [ "--force-rpath" ];
        postInstall = (old.postInstall or "") + ''
          sed -i '/LD_LIBRARY_PATH/d' "$out/bin/claude"
        '';
        postInstallCheck = (old.postInstallCheck or "") + ''
          if grep -q LD_LIBRARY_PATH "$out/bin/claude"; then
            echo "claude's wrapper still exports LD_LIBRARY_PATH" >&2
            exit 1
          fi
          readelf -d "$out/bin/.claude-wrapped" | grep -q '(RPATH).*alsa-lib' || {
            echo "claude's binary has no RPATH to alsa-lib" >&2
            exit 1
          }
        '';
      });
      # nixos-unstable trails upstream; pin the current Antigravity CLI on top of
      # the packaged release (one `antigravity` binary, installed as `agy`).
      # Bump from
      # https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
      antigravityCli = unstable.antigravity-cli.overrideAttrs (old: {
        version = "1.6.3";
        src = pkgs.fetchurl {
          url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.3-6436761342181376/linux-x64/cli_linux_x64.tar.gz";
          hash = "sha512-9UAH73qq/qNlNUWXgMRFD4a/N8QCUDqH2IA2NkVADqtj/aGfzy3rVeRRu/kBlo7OFZDmSKkeQ746wHIxTOEQTw==";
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
        claudeCodeIsolated
        antigravityCli
      ];

      # Rules match on the store path, so an "allow always" given in a prompt is
      # lost at every bump. Generate it from the package instead.
      services.opensnitch.rules.allow-antigravity-cli = {
        name = "allow-antigravity-cli";
        enabled = true;
        action = "allow";
        duration = "always";
        operator = {
          type = "simple";
          sensitive = false;
          operand = "process.path";
          data = "${antigravityCli}/bin/.agy-wrapped";
        };
      };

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
