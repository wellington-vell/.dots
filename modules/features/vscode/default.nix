{
  inputs,
  config,
  ...
}:
let
  inherit (config.flake.lib) mkEditorWrapper;
in
{
  # VS Code: this file packages the wrapped editor; home.nix deploys ./config.
  flake.modules.nixos.vscode =
    {
      pkgs,
      config,
      lib,
      ...
    }:
    let
      unstable = import inputs.nixpkgs-unstable {
        inherit (pkgs.stdenv.hostPlatform) system;
        config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) [ "vscode" ];
      };
      vscodeBase = unstable.vscode;
      codeBin = mkEditorWrapper {
        inherit pkgs lib;
        inherit (pkgs) vscode-extensions vscode-utils;
        name = "code";
        exe = lib.getExe vscodeBase;
        processPattern = "/lib/vscode/code";
        userExtensionsDir = ".vscode/extensions";
        extensionsDir = ".local/share/code-extensions";
        userDataDir = ".config/Code";
        dotsPath = config.host.dotsPath;
      };

      vscodePackage = pkgs.symlinkJoin {
        name = "vscode-with-extensions";
        paths = [
          codeBin
          vscodeBase
        ];
      };
    in
    {
      environment.sessionVariables.NIXOS_OZONE_WL = "1";
      environment.systemPackages = [ vscodePackage ];
    };
}
