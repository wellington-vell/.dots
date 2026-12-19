{
  inputs,
  ...
}:
{
  flake.modules.nixos.umbriel =
    {
      pkgs,
      lib,
      config,
      ...
    }:
    let
      toml = pkgs.formats.toml { };
    in
    {
      imports = [ inputs.umbriel.nixosModules.default ];

      options.host.umbriel.settings = lib.mkOption {
        type = toml.type;
        default = { };
        description = ''
          Umbriel config.toml as an attrset, merged across modules (binds, look,
          monitors, shell injections). Written to ~/.config/umbriel/config.toml
          via Umbriel's hjem module. Rule lists ([[window_rule]], …) concatenate,
          and later entries override earlier ones.
        '';
      };

      config = {
        # Installs Umbriel + xdg-desktop-portal-umbriel and registers the
        # "Umbriel" wayland session (start-umbriel -> umbriel.service, which
        # binds graphical-session.target itself; no extra session target needed).
        programs.umbriel.enable = true;

        hjem.extraModules = [
          inputs.umbriel.hjemModules.default
          {
            programs.umbriel = {
              enable = true;
              inherit (config.host.umbriel) settings;
            };
          }
        ];

        environment.systemPackages = [
          pkgs.hyprpicker
          pkgs.wl-clipboard
          pkgs.wtype
          pkgs.jq
        ];
      };
    };
}
