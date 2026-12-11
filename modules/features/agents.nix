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
            "cursor-cli"
          ];
      };
      # Upstream install script links both `agent` (primary) and `cursor-agent`
      # (legacy) to the same binary; nixpkgs only ships `cursor-agent`.
      # nixos-unstable trails upstream releases; pin claude-code to a newer
      # build via the package's `manifest` arg. Bump from
      # https://downloads.claude.ai/claude-code-releases/<ver>/manifest.zst.json
      claudeCode = unstable.claude-code.override {
        manifest = {
          version = "2.1.332";
          platforms.linux-x64 = {
            binary = "claude.zst";
            checksum = "e9f53728e093fb9bea7e9c75094b6cfd7e6a82ee3791efbbf22238d6695f6220";
          };
        };
      };
      agentAlias = pkgs.runCommand "cursor-agent-alias" { } ''
        mkdir -p $out/bin
        ln -s ${lib.getExe unstable.cursor-cli} $out/bin/agent
      '';
      # nixos-unstable trails upstream; pin the current Antigravity CLI on top of
      # the packaged release (one `antigravity` binary, installed as `agy`).
      # Bump from
      # https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json
      antigravityCli = unstable.antigravity-cli.overrideAttrs (old: {
        version = "1.5.29";
        src = pkgs.fetchurl {
          url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.29-4984632496750592/linux-x64/cli_linux_x64.tar.gz";
          hash = "sha256-YXq1O+jHetbElsqdPRCPVpYSuCeF1jnGnEWwB1smNVU=";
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
        pkgs.pi-coding-agent
        unstable.cursor-cli
        agentAlias
        claudeCode
        antigravityCli
      ];
    };
}
