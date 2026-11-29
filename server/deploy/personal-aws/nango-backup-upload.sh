#!/usr/bin/env bash
set -euo pipefail
umask 077

VERIFY_RESTORE=false
case "${1:-}" in
  '') ;;
  --verify-restore) VERIFY_RESTORE=true ;;
  *) exit 2 ;;
esac
[[ "$#" -le 1 ]]
if [[ "${EUID:-$(id -u)}" -eq 0 && "$VERIFY_RESTORE" != true ]]; then
  exit 2
fi

export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=us-east-1
export AWS_CONFIG_FILE=/dev/null
export AWS_SHARED_CREDENTIALS_FILE=/dev/null

: "${NANGO_BACKUP_BUCKET:?}"
: "${NANGO_BACKUP_HOST:?}"
[[ "$NANGO_BACKUP_BUCKET" == 'emberstage-nango-backup-962379336291' ]]
[[ "$NANGO_BACKUP_HOST" == '209.50.55.42' ]]

WORK_ROOT="${RUNTIME_DIRECTORY:-/run}"
WORK=$(mktemp -d "$WORK_ROOT/nango-backup.XXXXXXXX")
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT
exec 9>"$WORK_ROOT/backup.lock"
flock -n 9

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OBJECT_KEY="daily/$(date -u +%Y/%m/%d)/nango-${STAMP}.tar.gz"
ARCHIVE="$WORK/nango-${STAMP}.tar.gz"
SSH_KEY=/etc/emberstage-nango-backup/backup-key
KNOWN_HOSTS=/etc/emberstage-nango-backup/known_hosts
AWS_CLI=/usr/local/bin/aws
[[ -x "$AWS_CLI" ]]

ssh -T -i "$SSH_KEY" \
  -o IdentitiesOnly=yes \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout=15 \
  "root@$NANGO_BACKUP_HOST" backup >"$ARCHIVE" 2>/dev/null
[[ -s "$ARCHIVE" ]]
[[ "$(stat -c '%s' "$ARCHIVE")" -le 5000000000 ]]

python3 - "$ARCHIVE" <<'PY'
from pathlib import Path
import sys
import tarfile

expected = {'nango.dump', 'nango.env', 'docker-compose.yml', 'counts.tsv', 'manifest.txt', 'SHA256SUMS'}
limits = {
    'nango.dump': 4 * 1024**3,
    'nango.env': 128 * 1024,
    'docker-compose.yml': 128 * 1024,
    'counts.tsv': 128 * 1024,
    'manifest.txt': 128 * 1024,
    'SHA256SUMS': 128 * 1024,
}
with tarfile.open(Path(sys.argv[1]), 'r:gz') as archive:
    members = archive.getmembers()
    if {item.name for item in members} != expected or len(members) != len(expected):
        raise SystemExit(1)
    if any(not item.isfile() or item.size > limits[item.name] for item in members):
        raise SystemExit(1)
PY

RESPONSE="$WORK/put-object.json"
"$AWS_CLI" --region us-east-1 s3api put-object \
  --bucket "$NANGO_BACKUP_BUCKET" \
  --key "$OBJECT_KEY" \
  --body "$ARCHIVE" \
  --server-side-encryption AES256 \
  --output json >"$RESPONSE" 2>/dev/null

python3 - "$RESPONSE" "$ARCHIVE" <<'PY'
import hashlib
import json
from pathlib import Path
import sys

response = json.loads(Path(sys.argv[1]).read_text())
archive = Path(sys.argv[2])
md5 = hashlib.md5()
with archive.open('rb') as source:
    for block in iter(lambda: source.read(1024 * 1024), b''):
        md5.update(block)
if response.get('ServerSideEncryption') != 'AES256':
    raise SystemExit(1)
if response.get('ETag', '').strip('"') != md5.hexdigest():
    raise SystemExit(1)
PY

if [[ "$VERIFY_RESTORE" == true ]]; then
  if ! RESULT=$(ssh -T -i "$SSH_KEY" \
      -o IdentitiesOnly=yes \
      -o BatchMode=yes \
      -o StrictHostKeyChecking=yes \
      -o UserKnownHostsFile="$KNOWN_HOSTS" \
      -o ConnectTimeout=15 \
      "root@$NANGO_BACKUP_HOST" restore-check <"$ARCHIVE" 2>"$WORK/restore.err"); then
    STAGE=$(sed -n 's/^EMBERSTAGE_NANGO_RESTORE_FAILED stage=\([a-z_]*\)$/\1/p' "$WORK/restore.err" | tail -n 1)
    printf 'EMBERSTAGE_NANGO_RESTORE_FAILED stage=%s\n' "${STAGE:-unknown}" >&2
    exit 1
  fi
  [[ "$RESULT" == 'EMBERSTAGE_NANGO_RESTORE_VERIFIED' ]]
fi

if [[ "$VERIFY_RESTORE" == true ]]; then
  printf 'EMBERSTAGE_NANGO_BACKUP_AND_RESTORE_VERIFIED\n'
else
  printf 'EMBERSTAGE_NANGO_BACKUP_VERIFIED\n'
fi
