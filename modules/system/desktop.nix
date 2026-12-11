{
  config,
  ...
}:
{
  flake.modules.nixos.desktop = {
    imports = with config.flake.modules.nixos; [
      # Desktop / CLI stack (modules/system/)
      hyprland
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
      obsidian
      gaming
      syncplay
      qbittorrent
      neovim
      vscode
      cursor
      lazydocker
      sbx
      vlc
      libreoffice
      toolchains
      agents
      playwright
      phonebridge
      android
    ];
  };
}
