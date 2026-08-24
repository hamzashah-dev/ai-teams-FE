#!/bin/bash
# Launch the AI Employee frontend against the local cloud-computer dashboard.
set -e
cd "$(dirname "$0")"
PORT="${1:-5180}"
UPSTREAM="${2:-http://127.0.0.1:9119}"
# Strip surrounding quotes from the value. The previous form chained so many
# alternating '"' / "'" escapes that it left one unbalanced quote, so the script
# died with "unexpected EOF while looking for matching `)'" and never started.
# A single double-quoted set holding both characters says the same thing safely.
export COMPUTER_DASHBOARD_SESSION_TOKEN="$(grep -m1 '^COMPUTER_DASHBOARD_SESSION_TOKEN=' "$HOME/.computer/.env" | cut -d= -f2- | tr -d "\"'")"
exec python3 proxy_server.py --port "$PORT" --upstream "$UPSTREAM"
