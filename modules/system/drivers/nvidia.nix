{
  flake.modules.nixos.nvidia =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    {
      boot.kernelParams = [ "nvidia-drm.fbdev=1" ];
      # Skip probing unused Turing VirtualLink USB-C I2C controller (avoids ~1.3s -110 timeout).
      boot.blacklistedKernelModules = [
        "i2c_nvidia_gpu"
        "ucsi_ccg"
      ];

      # NixOS adds nvidia_uvm to boot.kernelModules when open=true, which stalls
      # systemd-modules-load.service (~3s) and blocks sysinit.target. Keep it out
      # of early modules-load and load it asynchronously after nvidia-drm is up.
      environment.etc."modules-load.d/nixos.conf".source = lib.mkForce (
        pkgs.writeText "nixos.conf" (
          lib.concatStringsSep "\n" (lib.remove "nvidia_uvm" config.boot.kernelModules) + "\n"
        )
      );
      systemd.services.nvidia-uvm-load = {
        description = "Load NVIDIA UVM module asynchronously";
        wantedBy = [ "multi-user.target" ];
        after = [ "dev-dri-nvidiacard.device" ];
        wants = [ "dev-dri-nvidiacard.device" ];
        serviceConfig = {
          Type = "simple";
          ExecStart = "${pkgs.kmod}/bin/modprobe -q nvidia_uvm";
        };
      };

      # Expose NVIDIA DRM card readiness to systemd so Type=simple greetd
      # launches right when nvidia-drm is ready without racing simpledrm/iGPU.
      services.udev.extraRules = ''
        ACTION=="add|change", SUBSYSTEM=="drm", KERNEL=="card[0-9]*", DRIVERS=="nvidia", TAG+="systemd", ENV{SYSTEMD_ALIAS}="/dev/dri/nvidiacard"
      '';
      systemd.services.greetd = lib.mkIf config.services.greetd.enable {
        wants = [ "dev-dri-nvidiacard.device" ];
        after = [ "dev-dri-nvidiacard.device" ];
      };

      services.xserver.videoDrivers = [ "nvidia" ];
      hardware.nvidia = {
        modesetting.enable = true;
        nvidiaSettings = true;
        powerManagement.enable = true;
        # Open kernel modules (supported on Turing/GTX 1660+): much smaller than
        # the ~81MB proprietary nvidia.ko.xz and avoids multi-second load stalls.
        open = true;
      };

      environment.sessionVariables = {
        GBM_BACKEND = "nvidia-drm";
        __GLX_VENDOR_LIBRARY_NAME = "nvidia";
        # VA-API hardware video decode via nvidia-vaapi-driver (Firefox)
        LIBVA_DRIVER_NAME = "nvidia";
        NVD_BACKEND = "direct";
        MOZ_DISABLE_RDD_SANDBOX = "1";
      };
    };
}
