{
  inputs,
  ...
}:
{
  # Super+E opens Luciole (host.apps.fileManager). GVfs covers trash, USB,
  # and network mounts that Luciole talks to over GIO.
  flake.modules.nixos.filemanager = {
    imports = [ inputs.luciole.nixosModules.default ];
    programs.luciole.enable = true;
    services.gvfs.enable = true;
    # Prevent code.desktop (alphabetically first in mimeinfo.cache) from claiming directories.
    xdg.mime.defaultApplications = {
      "inode/directory" = "dev.noctalia.luciole.desktop";
    };
  };
}
