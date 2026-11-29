#!/bin/zsh
# Installs whisper.cpp and the English base model for Tote's local speech to text.
# The model (~142 MB) goes in ~/.cache/tote-whisper. Set WHISPER_MODEL to use another one.
set -eu
command -v whisper-cli >/dev/null || brew install whisper-cpp
dir="$HOME/.cache/tote-whisper"
model="$dir/ggml-base.en.bin"
mkdir -p "$dir"
if [[ ! -s "$model" ]]; then
  curl -fL -o "$model.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin"
  mv "$model.part" "$model"
fi
# SHA-1 published in whisper.cpp's models/README.md for base.en
echo "137c40403d78fd54d454da0f9bd998f78703390c  $model" | shasum -a 1 -c -
say -o /tmp/tote-whisper-check.wav --data-format=LEI16@16000 "only two" 2>/dev/null && whisper-cli -m "$model" -f /tmp/tote-whisper-check.wav -nt -np
