#!/usr/bin/env bash
# Build (if needed) and serve the AICDB Analog IP Hub locally with automatic live updates.
#
# Usage:
#   ./serve.sh                  # Serves at http://127.0.0.1:8000/ with background auto-updates
#   ./serve.sh --port 8080      # Custom port
#   ./serve.sh --host 0.0.0.0   # Bind to all interfaces (LAN/SSH tunnel)
#   ./serve.sh --rebuild        # Force synchronous rebuild of _site before starting server
#   ./serve.sh --no-watch       # Disable automatic background watching
set -euo pipefail

HUB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec python3 "${HUB_DIR}/tools/hubkit.py" serve --root "${HUB_DIR}/.." --out "${HUB_DIR}/_site" "$@"
