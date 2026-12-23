{
  config,
  ...
}:
{
  flake.modules.nixos.desktop = {
    imports = with config.flake.modules.nixos; [
      # Desktop / CLI stack (modules/system/)
      umbriel
      greeter
      portal
      keyring
      fonts
      pointer
      filemanager
      opensnitch
      terminal
      tmux
      # Apps / tools (modules/features/)
      chromium
      firefox
      gaming
      syncplay
      qbittorrent
      neovim
      vscode
      herdr
      lazydocker
      sbx
      vlc
      youtube-music
      blender
      libreoffice
      toolchains
      agents
      playwright
      android
    ];
  };
}
