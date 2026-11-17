#!/usr/bin/env bash
# Build (if needed) and serve the AICDB Analog IP Hub locally.
#
# Usage:
#   ./serve.sh                  # Serves at http://127.0.0.1:8000/
#   ./serve.sh --port 8080      # Custom port
#   ./serve.sh --host 0.0.0.0   # Bind to all interfaces (LAN/SSH tunnel)
#   ./serve.sh --rebuild        # Pull latest assets-1 shard cache and force rebuild of _site
set -euo pipefail

HUB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git -C "${HUB_DIR}/assets-1" pull --ff-only origin main 2>/dev/null || true
exec python3 "${HUB_DIR}/tools/hubkit.py" serve --root "${HUB_DIR}/.." --out "${HUB_DIR}/_site" "$@"
