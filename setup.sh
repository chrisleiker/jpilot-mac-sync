#!/usr/bin/env bash
# One-time setup for jpilot-mac-sync. Safe to re-run.
#   ./setup.sh                  dependencies, the Mac helper, a config, the command and the plugin
#   ./setup.sh --install-agent  also run "jpilot-mac-sync watch" automatically at login
#
# The J-Pilot plugin is built when JPILOT_SRC points at a configured J-Pilot source tree:
#   JPILOT_SRC=~/src/jpilot ./setup.sh --install-agent
set -euo pipefail
cd "$(dirname "$0")"
HERE="$PWD"
APP_DIR="$HOME/Library/Application Support/jpilot-mac-sync"

say() { printf '\n==> %s\n' "$*"; }

[[ "$(uname)" == "Darwin" ]] || { echo "This is meant for macOS."; exit 1; }
(( $(sw_vers -productVersion | cut -d. -f1) >= 14 )) || { echo "macOS 14 or later is required."; exit 1; }
command -v node >/dev/null || { echo "Node.js 22 or later is required: brew install node"; exit 1; }
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
(( NODE_MAJOR >= 22 )) || { echo "Node.js 22 or later is required (found $(node -v))."; exit 1; }
xcode-select -p >/dev/null 2>&1 || { echo "The Xcode Command Line Tools are required: xcode-select --install"; exit 1; }

say "Installing dependencies"
npm install --no-audit --no-fund

say "Building the Mac helper (reads and writes Calendar, Reminders and Contacts through Apple's frameworks)"
native/jpilot-mac-sync-helper/build.sh

say "Config"
mkdir -p "$APP_DIR"
if [[ -f "$APP_DIR/config.json" ]]; then
  echo "Keeping the existing $APP_DIR/config.json"
else
  cp config.example.json "$APP_DIR/config.json"
  echo "Wrote $APP_DIR/config.json. Choose your calendars, contacts and lists on the settings page: jpilot-mac-sync ui"
fi

say "Command"
chmod +x src/cli.js
for BIN in /opt/homebrew/bin /usr/local/bin; do
  if [[ -w "$BIN" ]]; then ln -sf "$HERE/src/cli.js" "$BIN/jpilot-mac-sync"; echo "Linked $BIN/jpilot-mac-sync"; break; fi
done

if [[ "${1:-}" == "--install-agent" ]]; then
  say "Installing login agent (runs 'jpilot-mac-sync watch' in the background)"
  PLIST="$HOME/Library/LaunchAgents/local.jpilot-mac-sync.plist"
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  /usr/bin/sed -e "s|__NODE__|$(command -v node)|" -e "s|__CLI__|$HERE/src/cli.js|" -e "s|__HOME__|$HOME|g" \
    launchd/local.jpilot-mac-sync.plist > "$PLIST"
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "Agent running. Log: ~/Library/Logs/jpilot-mac-sync.log"
fi

say "J-Pilot plugin"
if [[ -z "${JPILOT_SRC:-}" ]]; then
  echo "Skipped: set JPILOT_SRC to a configured J-Pilot source tree to build it (see jpilot-plugin/README.md)."
elif make -C jpilot-plugin install; then
  echo "Installed. Restart J-Pilot, then use Plugins > Mac Sync."
else
  echo "The plugin didn't build; see the messages above and jpilot-plugin/README.md."
fi

say "Done. Next: jpilot-mac-sync permissions, then jpilot-mac-sync ui"
