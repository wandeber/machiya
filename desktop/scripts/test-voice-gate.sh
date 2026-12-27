#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
output=$(mktemp "${TMPDIR:-/tmp}/machiya-voice-gate-test.XXXXXX")
trap 'rm -f "$output"' EXIT
clang -std=c11 -Wall -Wextra -Werror \
  "$root/src-tauri/src/voice_gate.c" \
  "$root/tests/voice_gate_test.c" \
  -o "$output"
"$output"

if [ "$(uname -s)" = Darwin ]; then
  xcrun clang -fobjc-arc -fblocks -mmacosx-version-min=14.0 -Wall -Wextra -Werror \
    "$root/tests/voice-input-test.m" "$root/src-tauri/src/voice_gate.c" \
    -framework AppKit -framework AudioToolbox -framework AVFoundation \
    -framework AVFAudio -framework CoreAudio -framework Foundation \
    -o "$output"
  "$output"
fi
