#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ "$(id -u)" -eq 0 ]]
WORK=$(mktemp -d /run/emberstage-nango-restore-check.XXXXXXXX)
CONTAINER="emberstage-nango-restore-$(basename "$WORK" | tr -cd '[:alnum:]')"
STAGE=archive_read
cleanup() {
  result=$?
  if [[ "$result" -ne 0 ]]; then
    printf 'EMBERSTAGE_NANGO_RESTORE_FAILED stage=%s\n' "$STAGE" >&2
  fi
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf -- "$WORK"
  exit "$result"
}
trap cleanup EXIT

ARCHIVE="$WORK/backup.tar.gz"
cat >"$ARCHIVE"
[[ -s "$ARCHIVE" ]]
[[ "$(stat -c '%s' "$ARCHIVE")" -le 1073741824 ]]

python3 - "$ARCHIVE" "$WORK" <<'PY'
import hashlib
from pathlib import Path
import sys
import tarfile

archive, destination = Path(sys.argv[1]), Path(sys.argv[2])
expected = {'nango.dump', 'nango.env', 'docker-compose.yml', 'counts.tsv', 'manifest.txt', 'SHA256SUMS'}
limits = {
    'nango.dump': 900 * 1024 * 1024,
    'nango.env': 128 * 1024,
    'docker-compose.yml': 128 * 1024,
    'counts.tsv': 128 * 1024,
    'manifest.txt': 128 * 1024,
    'SHA256SUMS': 128 * 1024,
}

with tarfile.open(archive, 'r:gz') as bundle:
    members = bundle.getmembers()
    if {item.name for item in members} != expected or len(members) != len(expected):
        raise SystemExit(1)
    for item in members:
        if not item.isfile() or item.size > limits[item.name]:
            raise SystemExit(1)
        source = bundle.extractfile(item)
        if source is None:
            raise SystemExit(1)
        target = destination / item.name
        with target.open('xb') as output:
            output.write(source.read())
        target.chmod(0o600)

checksums = {}
for line in (destination / 'SHA256SUMS').read_text().splitlines():
    digest, name = line.split(None, 1)
    checksums[name.strip()] = digest
if set(checksums) != expected - {'SHA256SUMS'}:
    raise SystemExit(1)
for name, digest in checksums.items():
    calculated = hashlib.sha256()
    with (destination / name).open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            calculated.update(block)
    if calculated.hexdigest() != digest:
        raise SystemExit(1)

env = {}
for line in (destination / 'nango.env').read_text().splitlines():
    if not line or line.lstrip().startswith('#') or '=' not in line:
        continue
    key, value = line.split('=', 1)
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    env[key.strip()] = value
if not all(env.get(key) for key in (
    'NANGO_ENCRYPTION_KEY', 'NANGO_DB_PASSWORD',
    'NANGO_DASHBOARD_USERNAME', 'NANGO_DASHBOARD_PASSWORD',
    'NANGO_SERVER_URL', 'NANGO_PUBLIC_SERVER_URL', 'NANGO_PUBLIC_CONNECT_URL',
)):
    raise SystemExit(1)
PY

STAGE=archive_list
docker run --rm --network none \
  --volume "$WORK/nango.dump:/nango.dump:ro" \
  --entrypoint pg_restore postgres:16.0-alpine \
  --list /nango.dump >/dev/null 2>&1
STAGE=temporary_postgres
docker run --detach --rm --name "$CONTAINER" --network none \
  --memory=1g --cpus=1 --tmpfs /var/lib/postgresql/data:rw,size=1g \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16.0-alpine >/dev/null 2>&1

ready=false
for _ in $(seq 1 60); do
  if docker exec "$CONTAINER" pg_isready -U postgres -d postgres >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]]
docker exec "$CONTAINER" createdb -U postgres nango_restore_verify >/dev/null 2>&1
docker cp "$WORK/nango.dump" "$CONTAINER:/tmp/nango.dump" >/dev/null 2>&1
STAGE=postgres_restore
docker exec "$CONTAINER" pg_restore --exit-on-error --no-owner --no-acl \
  -U postgres -d nango_restore_verify /tmp/nango.dump >/dev/null 2>&1

STAGE=counts_compare
RESTORED_COUNTS=$(docker exec "$CONTAINER" psql -U postgres -d nango_restore_verify -Atqc "$(cat <<'SQL'
WITH counts AS (
  SELECT 'accounts' AS metric, count(*)::text AS value FROM nango._nango_accounts
  UNION ALL SELECT 'api_keys', count(*)::text FROM nango.api_secrets
  UNION ALL SELECT 'configs', count(*)::text FROM nango._nango_configs
  UNION ALL SELECT 'connections', count(*)::text FROM nango._nango_connections
  UNION ALL SELECT 'environments', count(*)::text FROM nango._nango_environments
  UNION ALL
    SELECT 'configs.' || e.name, count(c.id)::text
    FROM nango._nango_environments e
    LEFT JOIN nango._nango_configs c ON c.environment_id = e.id
    GROUP BY e.name
  UNION ALL
    SELECT 'api_keys.' || e.name, count(c.id)::text
    FROM nango._nango_environments e
    LEFT JOIN nango.api_secrets c ON c.environment_id = e.id
    GROUP BY e.name
  UNION ALL
    SELECT 'connections.' || e.name, count(c.id)::text
    FROM nango._nango_environments e
    LEFT JOIN nango._nango_connections c ON c.environment_id = e.id
    GROUP BY e.name
)
SELECT metric || E'\t' || value FROM counts ORDER BY metric;
SQL
)" 2>/dev/null)
diff -u "$WORK/counts.tsv" <(printf '%s\n' "$RESTORED_COUNTS") >/dev/null
STAGE=done
printf 'EMBERSTAGE_NANGO_RESTORE_VERIFIED\n'
