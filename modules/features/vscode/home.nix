{
  # VS Code's user config: ./config mirrors ~/.config/Code/User one to one.
  flake.modules.nixos.vscode =
    { lib, ... }:
    let
      walk =
        rel:
        lib.concatLists (
          lib.mapAttrsToList (
            name: type:
            let
              child = if rel == "" then name else "${rel}/${name}";
            in
            if type == "directory" then walk child else [ child ]
          ) (builtins.readDir (./config + "/${rel}"))
        );

      configFiles = lib.listToAttrs (
        map (
          rel:
          lib.nameValuePair "Code/User/${rel}" {
            source = ./config + "/${rel}";
            type = "copy";
          }
        ) (walk "")
      );
    in
    {
      hjem.extraModules = [
        {
          xdg.config.files = configFiles;
        }
      ];
    };
}
