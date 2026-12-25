{
  # Application firewall. What has no rule here is blocked; every rule lives in
  # this file, so allow a program here rather than with "always" in a prompt.
  flake.modules.nixos.opensnitch =
    {
      pkgs,
      config,
      lib,
      ...
    }:
    let
      home = lib.escapeRegex config.users.users.well.home;

      # Programs are matched by package name and binary, for any version: an exact
      # store path would be blocked after a bump, as would the old version still
      # running and the ones that project shells bring. `bin` is the real binary,
      # not the wrapper that starts it. Both are regular expressions.
      store = name: bin: "/nix/store/[0-9a-z]{32}-${name}-[0-9][^/]*/${bin}";

      # No bun, node, python, curl or shell: allowing one allows any script it runs.
      # Not in `deniedPrograms` either, as that would block them on localhost too.
      allowedPrograms = {
        # System
        networkmanager = store "networkmanager" "bin/NetworkManager";
        nix = store "nix" "bin/nix";
        nsncd = store "nsncd" "bin/nsncd"; # DNS lookups
        speech-dispatcher = store "speech-dispatcher" "(bin/speech-dispatcher|libexec/speech-dispatcher-modules/sd_festival)";
        systemd-timesyncd = store "systemd" "lib/systemd/systemd-timesyncd"; # clock
        tailscale = store "tailscale" "bin/[.]tailscaled-wrapped";
        noctalia = store "noctalia" "bin/[.]noctalia-wrapped";
        # Forwards the ports that containers publish on this machine.
        docker-proxy = store "moby" "libexec/docker/docker-proxy";

        # Agents
        antigravity-cli = store "antigravity-cli" "bin/[.]agy-wrapped";
        claude-code = store "claude-code" "bin/[.]claude-wrapped";
        grok-build = store "grok-build" "bin/grok";
        # Node that Grok downloads for itself, in a folder named after its hash.
        grok-runtime = "${home}/[.]grok/runtime/[0-9a-f]{64}/node/bin/node";
        herdr-app = store "herdr-app" "libexec/herdr-app";
        opencode = store "opencode" "bin/[.]opencode-wrapped";
        sbx = store "docker-sbx" "bin/[.]sbx-wrapped";

        # Development
        cargo = store "cargo" "bin/cargo";
        cargo-nextest = store "cargo-nextest" "bin/cargo-nextest";
        devenv = store "devenv" "bin/[.]devenv-wrapped";
        gh = store "gh" "bin/[.]gh-wrapped";
        gh-stack = "${home}/[.]local/share/gh/extensions/gh-stack/gh-stack";
        git = store "git" "libexec/git-core/git-remote-http";
        linear-cli = store "linear-cli" "bin/linear";
        playwright-chromium = "${home}/[.]cache/ms-playwright/chromium_headless_shell-[0-9]+/chrome-headless-shell-linux64/chrome-headless-shell";
        psql = store "postgresql" "bin/psql";
        sccache = store "sccache" "bin/sccache";
        turbo = "${home}/Projects/.+/node_modules/@turbo/linux-64/bin/turbo";
        uv = store "uv" "bin/uv";
        vscode = store "vscode" "lib/vscode/code";

        # Apps
        chromium = store "chromium-unwrapped" "libexec/chromium/chromium";
        firefox = store "firefox" "lib/firefox/firefox";
        libreoffice = store "libreoffice" "lib/libreoffice/program/soffice[.]bin";
        overcooked-2 = "${home}/[.]local/share/Steam/steamapps/common/Overcooked! 2/Overcooked2[.]x86_64";
        steam = "${home}/[.]local/share/Steam/steamrt64/(steam|steamwebhelper|gameoverlayui)";
      };

      # For every program.
      allowedDomains = {
        anthropic-api = "api.anthropic.com";
        firefox-portal-detection = "firefox-portal-detection.com";
        firefox-settings-attachments = "firefox-settings-attachments.cdn.mozilla.net";
        open-meteo = "api.open-meteo.com"; # Noctalia's weather
        steam-servers = "steamserver.net";
      };

      # Local servers. The daemon doesn't exempt loopback by itself.
      allowedNetworks = {
        localhost-ipv4 = "127.0.0.0/8";
        localhost-ipv6 = "::1/128";
      };

      # A deny wins over any allow, so these hold for allowed programs too.
      deniedPrograms = {
        gitlens-gk = "${home}/[.]config/(Code|Cursor)/User/globalStorage/eamodio[.]gitlens/gk";
        vscode-copilot = store "vscode" "lib/vscode/resources/app/node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/copilot-runtime";
      };
      deniedDomains = {
        datadog-logs = "logs.us5.datadoghq.com";
        gitkraken-telemetry = "otel.gitkraken.com";
        vercel-telemetry = "telemetry.vercel.com";
      };

      program = regex: {
        type = "regexp";
        operand = "process.path";
        sensitive = true;
        data = "^${regex}$";
      };
      # The domain and its subdomains.
      domain = name: {
        type = "regexp";
        operand = "dest.host";
        sensitive = false;
        data = "^(|.*[.])${lib.escapeRegex name}$";
      };
      network = cidr: {
        type = "network";
        operand = "dest.network";
        sensitive = false;
        data = cidr;
      };

      mkRules =
        action: mkOperator:
        lib.mapAttrs' (
          name: target:
          lib.nameValuePair "${action}-${name}" {
            name = "${action}-${name}";
            # Fixed: the daemon warns when it is missing.
            created = "2026-01-01T00:00:00Z";
            enabled = true;
            inherit action;
            duration = "always";
            operator = mkOperator target;
          }
        );
    in
    {
      services.opensnitch = {
        enable = true;
        settings = {
          # The UI asks about what has no rule. While it isn't running nothing can
          # ask, and the connection is dropped.
          DefaultAction = "deny";
          # Check connections whose process wasn't found against the rules (they
          # may be local). Otherwise they get the default action: dropped.
          InterceptUnknown = true;
        };
        rules = lib.mergeAttrsList [
          (mkRules "allow" program allowedPrograms)
          (mkRules "allow" domain allowedDomains)
          (mkRules "allow" network allowedNetworks)
          (mkRules "deny" program deniedPrograms)
          (mkRules "deny" domain deniedDomains)
        ];
      };

      # GUI (prompts + rules editor). Runs hidden from the start of the session, as
      # the prompts come from it.
      environment.systemPackages = [ pkgs.opensnitch-ui ];

      systemd.user.services.opensnitch-ui = {
        description = "OpenSnitch UI";
        wantedBy = [ "graphical-session.target" ];
        after = [ "graphical-session.target" ];
        partOf = [ "graphical-session.target" ];
        serviceConfig = {
          # Otherwise its window opens when the tray takes over 10s to appear.
          ExecStart = "${pkgs.opensnitch-ui}/bin/opensnitch-ui --background";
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
