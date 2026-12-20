{
  config,
  inputs,
  ...
}:
{
  flake.modules.nixos.alpha = {
    imports = [ ./_hardware-configuration.nix ];
    networking.hostName = "alpha";
    # Root and /boot live on NVMe; skip sequential SATA bus scan (~1.4s) in
    # initrd. Stage 2 still loads ahci normally to mount /mnt/hd.
    boot.initrd.systemd.contents."/etc/modprobe.d/no-ahci.conf".text = "blacklist ahci\n";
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
