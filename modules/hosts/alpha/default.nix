{
  config,
  inputs,
  ...
}:
{
  flake.modules.nixos.alpha = {
    imports = [ ./_hardware-configuration.nix ];
    networking.hostName = "alpha";
    # Preload NVMe and ext4 in initrd so /sysroot mounts right after fsck
    # without waiting behind USB coldplug.
    boot.initrd.kernelModules = [
      "nvme"
      "ext4"
    ];
    # Root and /boot live on NVMe; skip sequential SATA bus scan (~1.4s) in
    # initrd. Stage 2 still loads ahci normally to mount /mnt/hd.
    boot.initrd.systemd.contents."/etc/modprobe.d/no-ahci.conf".text = "blacklist ahci\n";
    # All monitors connect to the GTX 1660; disabling the unused Ryzen iGPU
    # keeps DRM connector names deterministically HDMI-A-1/DVI-D-1 and skips
    # unused amdgpu/radeonsi initialization during boot.
    boot.blacklistedKernelModules = [ "amdgpu" ];
  };

  flake.nixosConfigurations.alpha = inputs.nixpkgs.lib.nixosSystem {
    modules = with config.flake.modules.nixos; [
      base
      desktop
      nvidia
      bcm43569-usb3
      noctalia
      tailscale
      alpha
    ];
  };
}
