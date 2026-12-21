{
  # Internal Seagate 1TB data volume (LUKS2 -> ext4 labeled "hd"), mounted on demand.
  flake.modules.nixos.alpha = {
    fileSystems."/mnt/hd" = {
      device = "/dev/disk/by-label/hd";
      fsType = "ext4";
      options = [
        "defaults"
        "noauto"
        "nofail"
        "x-gvfs-show"
        "x-gvfs-name=HD"
        "x-systemd.device-timeout=10"
      ];
    };

    # Allow active local wheel users to unlock/mount/lock internal disks via UDisks2
    # (LUKS2 still requires the encryption passphrase).
    security.polkit.extraConfig = ''
      polkit.addRule(function(action, subject) {
        if (
          subject.local &&
          subject.active &&
          subject.isInGroup("wheel") &&
          (
            action.id == "org.freedesktop.udisks2.encrypted-unlock-system" ||
            action.id == "org.freedesktop.udisks2.filesystem-mount-system" ||
            action.id == "org.freedesktop.udisks2.filesystem-fstab" ||
            action.id == "org.freedesktop.udisks2.filesystem-unmount-others" ||
            action.id == "org.freedesktop.udisks2.encrypted-lock-others"
          )
        ) {
          return polkit.Result.YES;
        }
      });
    '';
  };
}
