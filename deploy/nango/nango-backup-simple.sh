#!/usr/bin/env bash
# Daily Nango backup on UpCloud: compose config, env, Postgres data directory, and containers.
set -euo pipefail
umask 077

BASE=/opt/emberstage-nango-clean
COMPOSE=(docker compose --project-name emberstage-nango --file "$BASE/docker-compose.yml")
CONFIG_DIR=/etc/emberstage-nango-backup
LOCK=/run/lock/emberstage-nango-backup.lock
BUCKET=emberstage-nango-backup-962379336291
PREFIX=nango/daily
AWS=(/usr/local/bin/aws --region us-east-1 --only-show-errors)

[[ "$(id -u)" -eq 0 ]]
[[ -d "$BASE/nango-data" && ! -L "$BASE/nango-data" ]]
[[ -f "$BASE/.env" && ! -L "$BASE/.env" && "$(stat -c '%a' "$BASE/.env")" == 600 ]]
[[ -f "$BASE/docker-compose.yml" && ! -L "$BASE/docker-compose.yml" ]]
[[ -d "$CONFIG_DIR" && ! -L "$CONFIG_DIR" && "$(stat -c '%a' "$CONFIG_DIR")" == 700 ]]
[[ -f "$CONFIG_DIR/aws-config" && ! -L "$CONFIG_DIR/aws-config" && "$(stat -c '%a' "$CONFIG_DIR/aws-config")" == 600 ]]
[[ -x /usr/local/bin/aws ]]

exec 9>"$LOCK"
flock -n 9

WORK=$(mktemp -d /run/emberstage-nango-backup-simple.XXXXXXXX)
STARTED=0
cleanup() {
  rm -rf -- "$WORK"
  if [[ "$STARTED" -eq 0 ]]; then
    "${COMPOSE[@]}" start >/dev/null || true
  fi
}
trap cleanup EXIT

"${COMPOSE[@]}" config >"$WORK/docker-compose.resolved.yml"
cp -- "$BASE/.env" "$WORK/nango.env"
chmod 0600 "$WORK/docker-compose.resolved.yml" "$WORK/nango.env"
"${COMPOSE[@]}" images >"$WORK/images.txt"
"${COMPOSE[@]}" ps -a >"$WORK/containers.txt"
"${COMPOSE[@]}" exec -T nango-db pg_isready -U nango -d nango >/dev/null 2>&1
"${COMPOSE[@]}" exec -T nango-db pg_dump --username=nango --dbname=nango \
  --format=custom --no-owner --no-acl >"$WORK/nango.dump" 2>/dev/null
[[ -s "$WORK/nango.dump" ]]
chmod 0600 "$WORK/nango.dump"

# Consistent filesystem copy: stop containers briefly, copy live data, start them again.
"${COMPOSE[@]}" stop >/dev/null
cp -a -- "$BASE/nango-data" "$WORK/nango-data"
"${COMPOSE[@]}" start >/dev/null
STARTED=1
"${COMPOSE[@]}" ps | grep -q nango-db

TAR_FILE="$WORK/backup.tar.gz"
tar -C "$WORK" -czf "$TAR_FILE" \
  docker-compose.resolved.yml nango.env images.txt containers.txt nango.dump nango-data
SHA=$(sha256sum "$TAR_FILE" | awk '{print $1}')
STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
URI="s3://$BUCKET/$PREFIX/$STAMP/backup.tar.gz"

export AWS_CONFIG_FILE="$CONFIG_DIR/aws-config"
export AWS_SHARED_CREDENTIALS_FILE=/dev/null
export AWS_PROFILE=default
export AWS_EC2_METADATA_DISABLED=true
"${AWS[@]}" s3 cp "$TAR_FILE" "$URI" --sse AES256 >/dev/null
REMOTE_SHA=$("${AWS[@]}" s3 cp "$URI" - | sha256sum | awk '{print $1}')
[[ "$REMOTE_SHA" == "$SHA" ]]

printf 'EMBERSTAGE_NANGO_BACKUP_UPLOADED key=%s/%s/backup.tar.gz sha256=%s\n' \
  "$PREFIX" "$STAMP" "$SHA"
