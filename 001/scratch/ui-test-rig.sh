#!/usr/bin/env bash
# Isolated Paseo for checking Streams UI without touching the real daemon or desktop window:
# a second daemon with its own home, plus the desktop app's web bundle served locally.
# Open http://localhost:8791/ -> Direct connection -> host localhost, port 6791 -> Allow plugin.
# The web bundle has no SPA fallback: after a page reload, go back to "/".
# Drive the test daemon with `paseo ... --home "$RIG/paseo-home"`.
set -euo pipefail

RIG=${RIG:-/tmp/streams-rig}
PLUGIN=${PLUGIN:-$HOME/code/streams}
COMPOSE_PROJECT=${COMPOSE_PROJECT:-}   # absolute project root to compose and enable Streams for, optional

mkdir -p "$RIG/paseo-home/plugin-settings/streams"
cat > "$RIG/paseo-home/config.json" <<EOF
{
  "version": 1,
  "daemon": {
    "listen": "127.0.0.1:6791",
    "cors": { "allowedOrigins": ["http://localhost:8791"] },
    "relay": { "enabled": false },
    "mcp": { "injectIntoAgents": false }
  },
  "plugins": { "streams": { "source": "directory", "path": "$PLUGIN", "enabled": true } },
  "pluginsEnabled": true
}
EOF
cat > "$RIG/paseo-home/plugin-settings/streams/streams.json" <<EOF
{"version":1,"values":{"storeRoot":"$RIG/store","scopeMode":"allowlist","allowedProjects":[${COMPOSE_PROJECT:+\"$COMPOSE_PROJECT\"}],"branchPrefix":"streams","autoSync":false,"maxSyncFileBytes":2097152,"composeProjects":[${COMPOSE_PROJECT:+\"$COMPOSE_PROJECT\"}],"workspaceRoot":"$RIG/ws"}}
EOF

(cd /Applications/Paseo.app/Contents/Resources/app-dist && python3 -m http.server 8791 --bind 127.0.0.1) &
trap 'kill %1 2>/dev/null' EXIT
PASEO_HOME="$RIG/paseo-home" paseo daemon run --home "$RIG/paseo-home"
