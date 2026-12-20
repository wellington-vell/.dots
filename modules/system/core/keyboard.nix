{
  flake.modules.nixos.base =
    { pkgs, ... }:
    {
      # Console TTYs (getty). The Noctalia greeter sets Num Lock via
      # services.displayManager.noctalia-greeter.settings.keyboard.numlock.
      systemd.services.numlock = {
        description = "Turn on NumLock at boot";
        wantedBy = [ "multi-user.target" ];
        path = [ pkgs.kbd ];
        serviceConfig.Type = "oneshot";
        script = "for tty in /dev/tty{1..6}; do setleds -D +num < \"$tty\" || true; done";
      };

      # Solid Gear Diamond 60 (SEMICO 1a2c:97f5). Its firmware Fn layer sends
      # empty reports for the four arrow-legend keys and never exposes Fn to the
      # host, so the arrows are rebuilt here: hold CapsLock for the arrow layer,
      # tap it for CapsLock. Only this keyboard is grabbed.
      services.keyd = {
        enable = true;
        keyboards.diamond60 = {
          ids = [ "1a2c:97f5" ];
          settings = {
            main.capslock = "overload(arrows, capslock)";
            arrows = {
              "/" = "up";
              rightalt = "left";
              compose = "down";
              rightcontrol = "right";
            };
          };
        };
      };
    };
}
