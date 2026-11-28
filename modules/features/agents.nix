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
    in
    {
      environment.systemPackages = [
        unstable.opencode
        pkgs.pi-coding-agent
        unstable.cursor-cli
        agentAlias
        claudeCode
      ];
    };
}
