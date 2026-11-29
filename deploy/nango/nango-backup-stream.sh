#!/usr/bin/env bash
set -euo pipefail
umask 077

BASE=/opt/emberstage-nango-clean
COMPOSE=(docker compose --project-name emberstage-nango --file "$BASE/docker-compose.yml")
LOCK=/run/lock/emberstage-nango-backup.lock

[[ "$(id -u)" -eq 0 ]]
[[ -d "$BASE/nango-data" && ! -L "$BASE/nango-data" ]]
[[ -f "$BASE/.env" && ! -L "$BASE/.env" ]]
[[ -f "$BASE/docker-compose.yml" && ! -L "$BASE/docker-compose.yml" ]]
[[ "$(stat -c '%a' "$BASE/.env")" == 600 ]]

exec 9>"$LOCK"
flock -n 9
"${COMPOSE[@]}" exec -T nango-db pg_isready -U nango -d nango >/dev/null 2>&1

WORK=$(mktemp -d /run/emberstage-nango-backup.XXXXXXXX)
trap 'rm -rf -- "$WORK"' EXIT

python3 - "$BASE/.env" "$WORK/env-state.txt" <<'PY'
import os
from pathlib import Path
import sys

source, status = map(Path, sys.argv[1:])
values = {}
for line in source.read_text().splitlines():
    if not line or line.lstrip().startswith('#') or '=' not in line:
        continue
    key, value = line.split('=', 1)
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    values[key.strip()] = value

required = (
    'NANGO_ENCRYPTION_KEY', 'NANGO_DB_PASSWORD',
    'NANGO_DASHBOARD_USERNAME', 'NANGO_DASHBOARD_PASSWORD',
    'NANGO_SERVER_URL', 'NANGO_PUBLIC_SERVER_URL', 'NANGO_PUBLIC_CONNECT_URL',
)
if any(not values.get(key) for key in required):
    raise SystemExit(1)
if os.stat(source).st_mode & 0o077:
    raise SystemExit(1)
status.write_text(
    'nango_encryption_key_present=true\n'
    f"nango_secret_key_dev_present={'true' if values.get('NANGO_SECRET_KEY_DEV') else 'false'}\n"
    f"nango_secret_key_prod_present={'true' if values.get('NANGO_SECRET_KEY_PROD') else 'false'}\n"
)
status.chmod(0o600)
PY

"${COMPOSE[@]}" exec -T nango-db pg_dump \
  --username=nango --dbname=nango --format=custom --no-owner --no-acl \
  >"$WORK/nango.dump" 2>/dev/null
[[ -s "$WORK/nango.dump" ]]
docker run --rm --network none \
  --volume "$WORK/nango.dump:/nango.dump:ro" \
  --entrypoint pg_restore postgres:16.0-alpine \
  --list /nango.dump >/dev/null 2>&1

COUNT_SQL=$(cat <<'SQL'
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
)
"${COMPOSE[@]}" exec -T nango-db psql -U nango -d nango -Atqc "$COUNT_SQL" \
  >"$WORK/counts.tsv" 2>/dev/null
[[ -s "$WORK/counts.tsv" ]]

cp -- "$BASE/.env" "$WORK/nango.env"
cp -- "$BASE/docker-compose.yml" "$WORK/docker-compose.yml"
cp -- "$WORK/env-state.txt" "$WORK/manifest.txt"
{
  printf 'created_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'postgres_version=%s\n' "$("${COMPOSE[@]}" exec -T nango-db psql -U nango -d nango -Atqc 'SHOW server_version' 2>/dev/null)"
  printf 'nango_image=nangohq/nango-server@sha256:2a640c6a0e9990aed33ef0a897511464c1f92b8f6171af8dda7eb94710804d89\n'
} >>"$WORK/manifest.txt"
cat "$WORK/counts.tsv" >>"$WORK/manifest.txt"
chmod 0600 "$WORK/nango.dump" "$WORK/nango.env" "$WORK/counts.tsv" "$WORK/manifest.txt"
(
  cd "$WORK"
  sha256sum nango.dump nango.env docker-compose.yml counts.tsv manifest.txt > SHA256SUMS
  chmod 0600 SHA256SUMS
  tar -czf - nango.dump nango.env docker-compose.yml counts.tsv manifest.txt SHA256SUMS
)
