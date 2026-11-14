#!/usr/bin/env bash
# Render each mod's icon, scripts/icons/<mod>.svg, to claude-code/<mod>/assets/icon.png:
# a 1024 px square PNG with transparent corners, as the plugin directory takes
# (512 to 2048 px a side, PNG or JPEG, no SVG). Needs Google Chrome.
# Usage: scripts/icons.sh [mod ...]
set -euo pipefail
cd "$(dirname "$0")/.."

chrome=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mods=("$@")
if [ ${#mods[@]} -eq 0 ]; then
  for svg in scripts/icons/*.svg; do mods+=("$(basename "$svg" .svg)"); done
fi

for mod in "${mods[@]}"; do
  svg="scripts/icons/$mod.svg"
  out="claude-code/$mod/assets/icon.png"
  printf '<style>html,body{margin:0;background:transparent}</style>%s' "$(cat "$svg")" > "$work/$mod.html"
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --default-background-color=00000000 --window-size=1024,1024 \
    --user-data-dir="$work/profile" --screenshot="$work/$mod.png" "file://$work/$mod.html" > /dev/null 2>&1
  mkdir -p "$(dirname "$out")"
  mv "$work/$mod.png" "$out"
  echo "$out"
done
