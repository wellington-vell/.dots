{
  inputs,
  ...
}:
{
  flake.modules.nixos.base =
    { pkgs, ... }:
    let
      identity = import "${inputs.secrets}/identity.nix";

      # `git clone-bare <url> [dir]`: create a bare hub at <dir>/.git with standard
      # origin/* tracking refs (unlike raw `git clone --bare`, which omits
      # remote.origin.fetch and copies every remote branch into refs/heads/*).
      gitCloneBare = pkgs.writeShellApplication {
        name = "git-clone-bare";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.git
        ];
        text = ''
          if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
            echo "usage: git clone-bare <url> [dir]" >&2
            exit 2
          fi

          url="$1"
          stripped="''${url%/}"
          stripped="''${stripped%.git}"
          stripped="''${stripped##*:}"
          dir="''${2:-$(basename "$stripped")}"

          if [ -e "$dir" ]; then
            echo "error: target '$dir' already exists" >&2
            exit 1
          fi

          mkdir -p "$dir"
          cleanup() {
            rm -rf -- "$dir"
          }
          trap cleanup ERR

          git -C "$dir" init --bare --quiet .git
          git -C "$dir" remote add origin "$url"
          git -C "$dir" config --local status.showUntrackedFiles no
          git -C "$dir" fetch origin
          git -C "$dir" remote set-head origin --auto >/dev/null 2>&1 || true

          default_ref="$(git -C "$dir" symbolic-ref --quiet refs/remotes/origin/HEAD || true)"
          default_branch="''${default_ref#refs/remotes/origin/}"
          if [ -n "$default_branch" ]; then
            git -C "$dir" symbolic-ref HEAD "refs/heads/$default_branch"
          fi

          trap - ERR

          echo "Bare hub ready in $dir"
          if [ -n "$default_branch" ]; then
            echo "Next: cd $dir && git worktree add $default_branch"
          fi
        '';
      };
    in
    {
      programs.git = {
        enable = true;
        config = {
          user.name = identity.gitUserName;
          user.email = identity.gitUserEmail;

          # Authenticate over HTTPS via GitHub CLI (run `gh auth login` once).
          "credential \"https://github.com\"" = {
            helper = "!${pkgs.gh}/bin/gh auth git-credential";
          };

          fetch.prune = true;
          push.autoSetupRemote = true;
          worktree.guessRemote = true;
        };
      };

      environment.systemPackages = [
        pkgs.gh
        gitCloneBare
      ];
    };
}
