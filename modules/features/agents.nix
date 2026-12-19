{
  inputs,
  ...
}:
{
  flake.modules.nixos.agents =
    { pkgs, lib, ... }:
    let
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
      # Build (Cursor CLI + Grok CLI merge) and expose `grok`, `agent`,
      # `agent-host`, and `cursor-agent`. Bump from https://x.ai/cli/unified/latest
      # and https://x.ai/cli/unified/agent-host-<ver>-linux-x86_64.sha256.
      grokBuild = unstable.grok-build.overrideAttrs (old: rec {
        version = "2.0.25";
        src = pkgs.fetchurl {
          url = "https://x.ai/cli/unified/agent-host-${version}-linux-x86_64";
          hash = "sha256-vqtVh02ADQwSlG80nyUI6Dxkz0dzwD83dhHa/PMOb28=";
        };
        dontStrip = true;
        postInstall = (old.postInstall or "") + ''
          ln -s grok "$out/bin/agent-host"
          ln -s grok "$out/bin/cursor-agent"
        '';
      });
      # nixos-unstable trails upstream releases; pin claude-code to a newer
      # build via the package's `manifest` arg. Bump from
      # https://downloads.claude.ai/claude-code-releases/<ver>/manifest.zst.json
      claudeCode = unstable.claude-code.override {
        manifest = {
          version = "2.1.348";
          platforms.linux-x64 = {
            binary = "claude.zst";
            checksum = "c6fed7cb54db2fa631dda18c49fafbbc0bac80aaec97393d909357e9879c03f9";
          };
        };
      };
      # nixos-unstable trails upstream; pin the current Antigravity CLI on top of
      # the packaged release (one `antigravity` binary, installed as `agy`).
      # Bump from
      # https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
      antigravityCli = unstable.antigravity-cli.overrideAttrs (old: {
        version = "1.5.32";
        src = pkgs.fetchurl {
          url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-x64/cli_linux_x64.tar.gz";
          hash = "sha256-4n6+UEng3THV1zQKwCN14VysyJLoeQUDQ60kRv+zWls=";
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
    };
}
