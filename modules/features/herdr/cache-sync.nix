{
  # Keeps the local GitHub and Linear caches fresh while Herdr is closed, and
  # shrinks them once a week. Optional: a host opts in by importing it.
  #
  # Only caches that already exist are synced; Herdr makes one for each
  # repository it opens. A cache Herdr synced lately is skipped.
  flake.modules.nixos.herdr-cache-sync =
    { ... }:
    let
      # gh-cache, linear-cache (./home.nix) and `linear` come from the system.
      service = description: github: linear: {
        inherit description;
        path = [ "/run/current-system/sw" ];
        # One failing doesn't stop the other.
        script = ''
          status=0
          ${github} || status=1
          if [ -e "$HOME/.cache/herdr-linear/linear.sqlite" ]; then
            ${linear} || status=1
          fi
          exit "$status"
        '';
        serviceConfig = {
          Type = "oneshot";
          Nice = 10;
        };
      };
    in
    {
      systemd.user.services.herdr-cache-sync =
        service "Sync the local GitHub and Linear caches" "gh-cache sync --all --max-age 600 --non-blocking"
          "linear-cache sync --quiet --max-age 600 --non-blocking";
      systemd.user.timers.herdr-cache-sync = {
        description = "Sync the local GitHub and Linear caches";
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnStartupSec = "5min";
          # Counted from the end of a run, so runs never overlap.
          OnUnitInactiveSec = "15min";
        };
      };

      systemd.user.services.herdr-cache-vacuum =
        service "Shrink the local GitHub and Linear caches" "gh-cache vacuum --all"
          "linear-cache vacuum";
      systemd.user.timers.herdr-cache-vacuum = {
        description = "Shrink the local GitHub and Linear caches";
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnCalendar = "weekly";
          Persistent = true;
        };
      };
    };
}
