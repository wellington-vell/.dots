{
  flake.modules.nixos.base =
    { pkgs, ... }:
    {
      boot.loader.systemd-boot.enable = true;
      boot.loader.efi.canTouchEfiVariables = true;
      # Skip the 5s menu wait (hold Space during POST to open the menu).
      boot.loader.timeout = 0;
      boot.kernelPackages = pkgs.linuxPackages_latest;
      boot.tmp.cleanOnBoot = true;
      # Preload FAT modules before udev loads heavy GPU drivers so /boot does
      # not stall local-fs.target waiting on request_module.
      boot.kernelModules = [
        "vfat"
        "nls_cp437"
        "nls_iso8859_1"
      ];
    };
}
