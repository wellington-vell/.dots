{
  flake.modules.nixos.base =
    { lib, ... }:
    {
      hardware.graphics.enable = true;
      hardware.enableRedistributableFirmware = true;

      # Let amd-pstate-epp downclock idle cores instead of pinning all threads at boost
      # (~4.25 GHz / 66°C idle), while preserving full turbo boost under load.
      powerManagement.cpuFreqGovernor = lib.mkDefault "powersave";
      systemd.services.cpu-epp = {
        description = "Set amd-pstate energy performance preference";
        after = [ "cpufreq.service" ];
        wantedBy = [ "multi-user.target" ];
        serviceConfig.Type = "oneshot";
        script = ''
          for f in /sys/devices/system/cpu/cpu*/cpufreq/energy_performance_preference; do
            [ -w "$f" ] && echo balance_performance > "$f"
          done
          exit 0
        '';
      };

      # Compressed swap in RAM, preferred over the 4G disk partition. Paging
      # out to NVMe under memory pressure was stalling the desktop (browser freezes).
      zramSwap = {
        enable = true;
        memoryPercent = 50;
      };
      # Disable multi-page swap readahead (wastes CPU decompression on zram).
      boot.kernel.sysctl."vm.page-cluster" = 0;
    };
}
