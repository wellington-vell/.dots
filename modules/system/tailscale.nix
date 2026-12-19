{
  # Tailscale mesh VPN + Tailscale SSH (for remote access, e.g. Herdr Mobile).
  # After switching, authenticate once with `sudo tailscale up --ssh`.
  flake.modules.nixos.tailscale =
    { config, ... }:
    {
      services.tailscale = {
        enable = true;
        openFirewall = true;
      };

      networking.firewall = {
        trustedInterfaces = [ config.services.tailscale.interfaceName ];
        checkReversePath = "loose";
      };

      # Ensure non-interactive Tailscale SSH commands (e.g. `hc connect`) find
      # NixOS system binaries in /run/current-system/sw/bin.
      systemd.services.tailscaled.environment.TAILSCALE_SSH_DEFAULT_PATH =
        "/run/current-system/sw/bin:/usr/local/bin:/usr/bin:/bin";
    };
}
