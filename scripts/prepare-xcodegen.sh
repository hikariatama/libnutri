#!/bin/sh
# Pin both the generator and its setting presets before running any downloaded code.
set -eu
directory=$1
mkdir -p "$directory"
curl --fail --silent --show-error --location --proto '=https' \
    https://github.com/yonaskolb/XcodeGen/releases/download/2.46.0/xcodegen.zip \
    --output "$directory/xcodegen.zip"
# SHA-256 from the upstream 2.46.0 release asset, verified against the downloaded archive.
printf '%s  %s\n' \
    4d9e34b62172d645eed6457cac13fc222569974098ef4ee9c3368bedf0196806 \
    "$directory/xcodegen.zip" | shasum --algorithm 256 --check -
unzip -q -o "$directory/xcodegen.zip" -d "$directory"
"$directory/xcodegen/bin/xcodegen" --version
