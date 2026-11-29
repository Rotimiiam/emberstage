#!/usr/bin/env bash
set -euo pipefail

case "${SSH_ORIGINAL_COMMAND:-}" in
  backup)
    exec /usr/local/sbin/emberstage-nango-backup-stream
    ;;
  restore-check)
    exec /usr/local/sbin/emberstage-nango-backup-restore-check
    ;;
  *)
    exit 126
    ;;
esac
