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
