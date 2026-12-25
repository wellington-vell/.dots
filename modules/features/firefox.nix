{
  flake.modules.nixos.firefox =
    { pkgs, ... }:
    {
      programs.firefox = {
        enable = true;
        # NVIDIA + Wayland: Firefox defaults are conservative here and can
        # fall back to software compositing / CPU video decode, which is
        # the usual cause of random stutter. Force the GPU paths on.
        preferences = {
          "gfx.webrender.all" = true;
          "media.ffmpeg.vaapi.enabled" = true;
          "media.hardware-video-decoding.force-enabled" = true;
          "media.rdd-ffmpeg.enabled" = true;
          # Session state is serialized on the main thread; the default 15s
          # interval shows up as periodic hitches.
          "browser.sessionstore.interval" = 60000;
          # Unload background tabs when the system runs low on memory
          # instead of letting long-lived tabs push everything into swap.
          "browser.tabs.unloadOnLowMemory" = true;
        };
        policies.ExtensionSettings = {
          "uBlock0@raymondhill.net" = {
            install_url = "https://addons.mozilla.org/firefox/downloads/latest/ublock-origin/latest.xpi";
            installation_mode = "force_installed";
          };
          "sponsorBlocker@ajay.app" = {
            install_url = "https://addons.mozilla.org/firefox/downloads/latest/sponsorblock/latest.xpi";
            installation_mode = "force_installed";
          };
          "control-panel-for-youtube@jbscript.dev" = {
            install_url = "https://addons.mozilla.org/firefox/downloads/latest/control-panel-for-youtube/latest.xpi";
            installation_mode = "force_installed";
          };
          "{446900e4-71c2-419f-a6a7-df9c091e268b}" = {
            install_url = "https://addons.mozilla.org/firefox/downloads/latest/bitwarden-password-manager/latest.xpi";
            installation_mode = "blocked";
          };
          "Newtube@AzPepoze" = {
            install_url = "https://addons.mozilla.org/firefox/downloads/latest/newtube-youtubestylecustomizer/latest.xpi";
            installation_mode = "blocked";
          };
        };
        # Lets autoConfig below use Firefox's internals, not only set preferences.
        package = pkgs.firefox.override {
          extraAutoConfig = ''pref("general.config.sandbox_enabled", false);'';
        };
        # YouTube puts the queue above the list of videos and pushes the list down
        # with every add. Pin it to the bottom of the sidebar, over the list. The
        # queue is type TLPQ, or has no type yet while it opens; other playlists
        # stay on top.
        autoConfig = ''
          const sheets = Cc["@mozilla.org/content/style-sheet-service;1"].getService(Ci.nsIStyleSheetService);
          sheets.loadAndRegisterSheet(
            Services.io.newURI("data:text/css," + encodeURIComponent(`
              @-moz-document domain("youtube.com") {
                ytd-watch-flexy #secondary-inner {
                  display: flex !important;
                  flex-direction: column !important;
                }
                ytd-watch-flexy #secondary-inner > ytd-playlist-panel-renderer:is([playlist-type="TLPQ"], :not([playlist-type])) {
                  order: 1 !important;
                  position: sticky !important;
                  bottom: 0 !important;
                  z-index: 10 !important;
                  max-height: 392px !important;
                  margin-bottom: 0 !important;
                  border-radius: 12px !important;
                  background: var(--yt-sys-color-baseline--base-background) !important;
                }
              }
            `)),
            sheets.USER_SHEET
          );
        '';
      };
    };
}
