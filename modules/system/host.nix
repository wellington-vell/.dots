{
  flake.modules.nixos.base =
    { lib, config, ... }:
    let
      monitorType = lib.types.submodule {
        options = {
          output = lib.mkOption {
            type = lib.types.str;
            description = "DRM connector name (e.g. HDMI-A-2).";
          };
          mode = lib.mkOption {
            type = lib.types.str;
            default = "preferred";
            description = ''
              Resolution for Umbriel. "preferred" lets Umbriel pick the preferred mode.
            '';
          };
          position = lib.mkOption {
            type = lib.types.str;
            default = "0x0";
            description = "Monitor position (e.g. 1920x0).";
          };
          scale = lib.mkOption {
            type = lib.types.str;
            default = "auto";
            description = "Output scale factor (e.g. auto, 1).";
          };
          primary = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Mark as primary (Umbriel / greeter layout).";
          };
          defaultWorkspace = lib.mkOption {
            type = lib.types.nullOr lib.types.ints.positive;
            default = null;
            description = "Default workspace number for this monitor, if any.";
          };
          workspaces = lib.mkOption {
            type = lib.types.listOf lib.types.ints.positive;
            default = [ ];
            description = "Workspace numbers bound to this monitor.";
          };
        };
      };
    in
    {
      options.host = {
        monitors = lib.mkOption {
          type = lib.types.listOf monitorType;
          default = [ ];
          description = "Per-host monitor layout for Umbriel and the greeter. Empty = auto.";
        };

        dotsPath = lib.mkOption {
          type = lib.types.str;
          description = "Absolute path to this flake checkout (mutable config symlinks).";
        };

        locale = lib.mkOption {
          type = lib.types.str;
          default = "en_US.UTF-8";
          description = "System default locale (i18n.defaultLocale).";
        };

        timeZone = lib.mkOption {
          type = lib.types.str;
          default = "America/Sao_Paulo";
          description = "System time zone (time.timeZone).";
        };

        apps = {
          terminal = lib.mkOption {
            type = lib.types.str;
            default = "ghostty";
            description = "Default terminal command for compositor binds.";
          };
          fileManager = lib.mkOption {
            type = lib.types.str;
            default = "luciole";
            description = "Default file manager for compositor binds.";
          };
          browser = lib.mkOption {
            type = lib.types.str;
            default = "firefox";
            description = "Default browser for compositor binds.";
          };
          menu = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Optional app launcher command for compositor binds.";
          };
        };
      };

      config = {
        i18n.defaultLocale = config.host.locale;
        time.timeZone = config.host.timeZone;
      };
    };
}
