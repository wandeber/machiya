#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
output=$(mktemp "${TMPDIR:-/tmp}/machiya-telegram-keychain-test.XXXXXX")
trap 'rm -f "$output"' EXIT
xcrun clang -fobjc-arc -fblocks -mmacosx-version-min=14.0 -Wall -Wextra -Werror \
  "$root/tests/telegram-keychain-test.m" \
  -framework Foundation -framework LocalAuthentication -framework Security \
  -o "$output"
"$output"
