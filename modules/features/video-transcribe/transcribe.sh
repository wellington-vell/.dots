#!/usr/bin/env bash
# Transcribe a YouTube (or any yt-dlp supported) video to text.
# 1. Tries the YouTube captions API (fast, exact).
# 2. Falls back to downloading the audio and transcribing locally with whisper.cpp
#    (works when YouTube rate-limits caption requests with 429 / "IP blocked").
#
# Usage: transcribe.sh <url> <out_dir> [model]   (model: base.en default, small.en, medium.en, ...)
# Output: <out_dir>/transcript.txt (+ transcript.srt, info.txt)
set -euo pipefail

# The caller's libraries (Claude Code's wrapper and dev shells set this) can need another glibc
# than the nixpkgs programs run below, which then fail to start.
unset LD_LIBRARY_PATH

url="${1:?usage: transcribe.sh <url> <out_dir> [model]}"
out="${2:?usage: transcribe.sh <url> <out_dir> [model]}"
model="${3:-base.en}"
mkdir -p "$out"
cd "$out"

uvx yt-dlp --skip-download --print "%(title)s | %(channel)s | %(duration_string)s | %(id)s" "$url" > info.txt 2>/dev/null || true
id="$(awk -F' \\| ' '{print $4}' info.txt 2>/dev/null || true)"

# 1) Captions API
if [ -n "$id" ] && uvx --from youtube-transcript-api youtube_transcript_api "$id" --languages en pt --format text > captions.txt 2>/dev/null \
   && ! grep -q "Could not retrieve a transcript" captions.txt && [ -s captions.txt ]; then
  mv captions.txt transcript.txt
  echo "source=captions"; wc -w transcript.txt; exit 0
fi
rm -f captions.txt

# 2) Local whisper.cpp
uvx yt-dlp -q -f bestaudio -o "audio.%(ext)s" "$url"
audio="$(ls audio.* | grep -v '\.wav$' | head -1)"
nix shell nixpkgs#ffmpeg -c ffmpeg -loglevel error -y -i "$audio" -ar 16000 -ac 1 audio.wav

model_file="ggml-${model}.bin"
if [ ! -f "$model_file" ]; then
  cached="$(ls /tmp/claude-*/*/*/scratchpad/*/"$model_file" ~/.cache/whisper-cpp/"$model_file" 2>/dev/null | head -1 || true)"
  if [ -n "$cached" ]; then cp "$cached" .; else
    curl -fsSL -o "$model_file" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$model_file"
    mkdir -p ~/.cache/whisper-cpp && cp "$model_file" ~/.cache/whisper-cpp/
  fi
fi

nix shell nixpkgs#whisper-cpp -c whisper-cli -m "$model_file" -f audio.wav -otxt -osrt -of transcript > whisper.log 2>&1
echo "source=whisper:$model"; wc -w transcript.txt
