{
  # Agent skill: the transcript of an online video, from its captions or from
  # local whisper.cpp. SKILL.md calls the script by its ~/.claude path, so
  # agents that read ~/.agents use the same copy.
  flake.modules.nixos.video-transcribe = {
    hjem.extraModules = [
      {
        files = {
          ".agents/skills/video-transcribe/SKILL.md" = {
            source = ./SKILL.md;
            type = "copy";
          };
          ".claude/skills/video-transcribe/SKILL.md" = {
            source = ./SKILL.md;
            type = "copy";
          };
          ".claude/skills/video-transcribe/scripts/transcribe.sh" = {
            source = ./transcribe.sh;
            type = "copy";
            permissions = "755";
          };
        };
      }
    ];
  };
}
