{
  flake.modules.nixos.base =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      # Literal store path — package values get rewritten to /run/current-system/sw/bin/bash.
      storeBash = "${pkgs.bashInteractive}/bin/bash";
      normalUsers = lib.attrNames (lib.filterAttrs (_: u: u.isNormalUser) config.users.users);
    in
    {
      # Store-path shell so Cursor's agent sandbox can exec $SHELL. The sandbox
      # tmpfs-mounts over /run and hides /run/current-system/sw/bin.
      users.defaultUserShell = storeBash;
      environment.shells = [
        storeBash
        pkgs.bashInteractive
      ];
      environment.sessionVariables.SHELL = storeBash;

      # Match NixOS /bin/sh for tools that hardcode /bin/bash.
      systemd.tmpfiles.rules = [
        "L+ /bin/bash - - - - ${pkgs.bashInteractive}/bin/bash"
      ];

      # mutableUsers=true does not rewrite an existing account's shell on switch.
      # Limit to normal users so nixbld1..32 keep nologin and don't churn in initrd.
      system.activationScripts.storePathShell = lib.stringAfter [ "users" ] ''
        store_bash=${lib.escapeShellArg storeBash}
        for user in ${lib.escapeShellArgs normalUsers}; do
          current=$(${pkgs.getent}/bin/getent passwd "$user" | ${pkgs.coreutils}/bin/cut -d: -f7)
          if [ -n "$current" ] && [ "$current" != "$store_bash" ]; then
            echo "setting shell for $user -> $store_bash"
            ${pkgs.shadow}/bin/usermod -s "$store_bash" "$user" || true
          fi
        done
      '';

      programs.bash = {
        completion.enable = true;
        blesh.enable = true;

        interactiveShellInit = lib.mkAfter ''
          # Less noisy
          if [[ ''${BLE_VERSION-} ]]; then
            bleopt prompt_eol_mark=$'\e[90m⏎\e[m'
            bleopt exec_elapsed_mark=
            bleopt exec_errexit_mark=
          fi

          shopt -s histappend checkwinsize
          HISTCONTROL=ignoreboth
          HISTSIZE=32768
          HISTFILESIZE=32768

          n() {
            if [ "$#" -eq 0 ]; then
              command nvim .
            else
              command nvim "$@"
            fi
          }

          open() (
            xdg-open "$@" >/dev/null 2>&1 &
          )
        '';
      };
    };
}
