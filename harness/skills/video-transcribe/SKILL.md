---
name: video-transcribe
description: Download the transcript of a YouTube (or any yt-dlp supported) video - first through the captions API, and when YouTube blocks it (HTTP 429, "YouTube is blocking requests from your IP") by downloading the audio and transcribing it locally with whisper.cpp on this machine. Use whenever the user shares a video link and asks for its transcript, a summary, notes, or to "create a skill / doc / checklist from this video", even when they don't say "transcript".
---

# Video transcribe

Get the spoken text of a video into a file you can read, then work from that file.

## Run it

```bash
~/.claude/skills/video-transcribe/scripts/transcribe.sh "<url>" "<scratchpad>/video" [model]
```

- `<scratchpad>/video` should be in the session scratchpad. Never put it in a repo.
- `model` defaults to `base.en`, which is fast and good enough for English talks. Use `small.en` or `medium.en` when names or jargon come out wrong. For non-English audio use `base`/`small` without `.en`.
- The script prints `source=captions` or `source=whisper:<model>` and the word count. Results:
  - `transcript.txt`: the text.
  - `transcript.srt`: timestamps, whisper path only.
  - `info.txt`: title, channel, duration and id.
- It takes a minute or two for a 10-minute video on the whisper path. Give the Bash call a timeout of 600000 ms.

## How it works

1. **Captions first.** `uvx --from youtube-transcript-api youtube_transcript_api <id> --languages en pt --format text`.
   - On a block this command still **exits 0** and writes the error text ("Could not retrieve a transcript…") to stdout. So the script checks the content, not the exit code.
   - Always check the word count. A 6-minute talk is about 1,000 words. About 150 words means you got the error message, not the transcript.
2. **Fallback to local transcription.** YouTube rate-limits caption endpoints much sooner than media downloads, so the audio download usually still works.
   - `uvx yt-dlp -f bestaudio` downloads the audio.
   - `ffmpeg` converts it to 16 kHz mono WAV, through `nix shell nixpkgs#ffmpeg`.
   - `whisper-cli` from `nix shell nixpkgs#whisper-cpp` does the transcription. It uses the GTX 1660 when the build has GPU support and the CPU otherwise.
   - The ggml model is cached in `~/.cache/whisper-cpp/`. A missing model is downloaded from `huggingface.co/ggerganov/whisper.cpp`.
3. Calling `yt-dlp --write-auto-subs` again won't help; it returns 429 from the same IP. Don't loop on retries. Go to step 2.

## After transcribing

- Read `transcript.txt` and note the title and channel from `info.txt` for attribution.
- The transcript is the author's content. When turning it into a skill, doc or notes, **rewrite the ideas in your own words and adapt them to the target project**. Credit the video with "Inspired by "<title>" (<channel>)". Don't paste long verbatim passages. Skip sponsor segments.
- Whisper output has no speaker labels and may mishear brand names ("Lending pages" means "Landing pages"). Fix those obvious errors when you use the text; don't assume the speaker said them.
