{
  flake.modules.nixos.umbriel =
    { lib, config, ... }:
    let
      monitors = config.host.monitors;

      # Parse host.monitors strings ("1920x0", "auto", "1") into Umbriel types.
      parsePosition = p: map lib.toInt (lib.splitString "x" p);
      parseScale = s: (builtins.fromJSON s) * 1.0;

      workspaceIds =
        m: lib.unique (lib.optional (m.defaultWorkspace != null) m.defaultWorkspace ++ m.workspaces);

      outputFor =
        m:
        lib.nameValuePair m.output (
          {
            position = parsePosition m.position;
          }
          // lib.optionalAttrs (m.mode != "preferred") { inherit (m) mode; }
          // lib.optionalAttrs (m.scale != "auto") { scale = parseScale m.scale; }
          // lib.optionalAttrs m.primary { focus_at_startup = true; }
          # Global named-workspace strip; individual [[workspace]] entries below
          # home each number to this monitor without keeping empty ones alive.
          // lib.optionalAttrs (workspaceIds m != [ ]) { workspaces = "global"; }
        );

      # Keep only each monitor's default workspace persistent so the monitor
      # always opens on it (instead of an unclaimed fallback number like 11);
      # all other bound workspaces are created on demand and pruned when empty.
      workspaceRules = lib.concatMap (
        m:
        let
          ids = workspaceIds m;
          defaultWs = if m.defaultWorkspace != null then m.defaultWorkspace else lib.head ids;
        in
        map (ws: {
          name = toString ws;
          home_output = m.output;
          persistent = ws == defaultWs;
          order = ws;
        }) ids
      ) monitors;

      primary = lib.findFirst (m: m.primary) null monitors;
    in
    {
      host.umbriel.settings = lib.mkIf (monitors != [ ]) (
        {
          output = lib.listToAttrs (map outputFor monitors);
        }
        // lib.optionalAttrs (workspaceRules != [ ]) {
          workspace = workspaceRules;
        }
        // lib.optionalAttrs (primary != null) {
          general.xwayland_primary_output = primary.output;
        }
      );
    };
}
