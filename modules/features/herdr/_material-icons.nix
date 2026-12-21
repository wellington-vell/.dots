# Material Icon Theme for the file mods, from the same extension VS Code uses.
# Not a flake-parts module (the `_` keeps import-tree away): home.nix imports it.
{ pkgs }:
let
  extension = "${pkgs.vscode-extensions.pkief.material-icon-theme}/share/vscode/extensions/PKief.material-icon-theme";
in
{
  # The name -> svg tables that replace lib/material-icons/data.js on deploy.
  data =
    pkgs.runCommand "herdr-material-icons-data.js"
      {
        nativeBuildInputs = [ pkgs.python3 ];
      }
      ''
        python3 ${./tools/gen-icons.py} ${extension}/dist/material-icons.json $out
      '';

  # The svgs themselves, with ./material-icons on top for the icons the theme lacks.
  dir = pkgs.runCommand "herdr-material-icons" { } ''
    mkdir -p $out
    ln -s ${extension}/icons/* $out/
    ln -sf ${./material-icons}/*.svg $out/
  '';
}
