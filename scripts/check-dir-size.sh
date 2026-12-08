#!/usr/bin/env bash
# check-dir-size.sh -- ADR-010 directory size baseline ratchet shim
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${SCRIPT_DIR}/check-dir-size.mjs" "$@"
