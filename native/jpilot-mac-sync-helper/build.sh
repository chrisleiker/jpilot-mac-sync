#!/usr/bin/env bash
# Builds native/bin/jpilot-mac-sync-helper (macOS 14+, Xcode Command Line Tools).
# The Info.plist is embedded in the executable so macOS can show the privacy prompts' text,
# and the result is signed ad hoc with the hardened runtime and the two privacy entitlements.
# Ad hoc is enough: the privacy grant belongs to whatever starts jpilot-mac-sync (the login agent or
# Terminal), not to the helper, so rebuilding the helper does not lose it.
set -euo pipefail
cd "$(dirname "$0")"
OUT="../bin/jpilot-mac-sync-helper"
mkdir -p ../bin
[[ "$(uname)" == "Darwin" ]] || { echo "The helper is built on a Mac."; exit 1; }
command -v swiftc >/dev/null || { echo "swiftc not found. Install the Command Line Tools:  xcode-select --install"; exit 1; }
swiftc -O -swift-version 5 Sources/*.swift -o "$OUT" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$PWD/Info.plist"
codesign -s - -f -o runtime --entitlements "$PWD/entitlements.plist" --identifier local.jpilot-mac-sync.helper "$OUT"
echo "Built $(cd .. && pwd)/bin/jpilot-mac-sync-helper"
