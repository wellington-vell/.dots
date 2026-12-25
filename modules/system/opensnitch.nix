{
  flake.modules.nixos.opensnitch =
    { pkgs, ... }:
    {
      services.opensnitch = {
        enable = true;
        # Upstream defaults to "deny", which blocks every outbound connection
        # until the GUI is running and rules are added. Start permissive so
        # enabling the module never breaks networking; tighten via the UI or
        # by flipping this to "deny" once rules exist.
        settings.DefaultAction = "allow";
      };

      # GUI (tray + rules editor). Starts with the graphical session so prompts
      # appear without launching it by hand.
      environment.systemPackages = [ pkgs.opensnitch-ui ];

      systemd.user.services.opensnitch-ui = {
        description = "OpenSnitch UI";
        wantedBy = [ "graphical-session.target" ];
        after = [ "graphical-session.target" ];
        partOf = [ "graphical-session.target" ];
        serviceConfig = {
          ExecStart = "${pkgs.opensnitch-ui}/bin/opensnitch-ui";
          Restart = "on-failure";
          RestartSec = "5s";
          # Guard against unbounded Qt/in-memory DB growth eating RAM + zram.
          # Hard cap without swap: past it the UI is killed and restarted.
          # MemoryHigh would only throttle it, leaving it running but frozen.
          MemoryMax = "1G";
          MemorySwapMax = "0";
        };
      };
    };
}
