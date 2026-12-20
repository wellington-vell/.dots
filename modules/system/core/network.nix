{
  flake.modules.nixos.base = {
    networking.networkmanager.enable = true;
    # Desktop does not need boot blocked waiting for Wi-Fi/DHCP online state.
    systemd.services.NetworkManager-wait-online.enable = false;
  };
}
