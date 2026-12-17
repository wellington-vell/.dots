{
  inputs,
  config,
  ...
}:
let
  inherit (config.flake.lib) mkEditorWrapper;
in
{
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
        dotsPath = dots;
      };

      vscodePackage = pkgs.symlinkJoin {
        name = "vscode-with-extensions";
        paths = [
          codeBin
          vscodeBase
        ];
      };

      dots = config.host.dotsPath;
    in
    {
      environment.sessionVariables.NIXOS_OZONE_WL = "1";
      environment.systemPackages = [ vscodePackage ];

      hjem.extraModules = [
        {
          xdg.config.files = {
            "Code/User/settings.json".source = "${dots}/config/vscode/settings.json";
            "Code/User/keybindings.json".source = "${dots}/config/vscode/keybindings.json";
          };
        }
      ];
    };
}
