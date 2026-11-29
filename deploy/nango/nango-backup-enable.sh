#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$(id -u)" -ne 0 || "$#" -ne 2 || "$1" != '--execute' ]]; then
  printf 'Usage: sudo bash nango-backup-enable.sh --execute <ssh-ed25519-public-key>\n' >&2
  exit 2
fi

PUBLIC_KEY=$2
AWS_EIP=54.166.237.147
BASE=/opt/emberstage-nango-clean
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
AUTH_DIR=/root/.ssh
AUTH_KEYS=$AUTH_DIR/authorized_keys

read -r KEY_TYPE KEY_BLOB KEY_COMMENT <<<"$PUBLIC_KEY"
[[ "$KEY_TYPE" == 'ssh-ed25519' ]]
[[ "$KEY_BLOB" =~ ^[A-Za-z0-9+/]+={0,2}$ ]]
[[ "$KEY_COMMENT" == 'emberstage-nango-backup' ]]
[[ -d "$BASE/nango-data" && ! -L "$BASE/nango-data" ]]
[[ -f "$BASE/.env" && ! -L "$BASE/.env" ]]
[[ "$(stat -c '%a' "$BASE/.env")" == 600 ]]

docker compose --project-name emberstage-nango --file "$BASE/docker-compose.yml" \
  exec -T nango-db pg_isready -U nango -d nango >/dev/null 2>&1
command -v ufw >/dev/null
ufw status | grep -q '^Status: active$'
ufw status verbose | grep -q '^Default: deny (incoming)'

install -o root -g root -m 0755 -d /usr/local/sbin
[[ ! -L "$AUTH_DIR" ]]
install -o root -g root -m 0700 -d "$AUTH_DIR"
for file in nango-backup-stream.sh nango-backup-dispatch.sh nango-backup-restore-check.sh; do
  install -o root -g root -m 0700 "$SCRIPT_DIR/$file" "/usr/local/sbin/emberstage-${file%.sh}"
done
[[ ! -L "$AUTH_KEYS" ]]
if [[ ! -e "$AUTH_KEYS" ]]; then
  install -o root -g root -m 0600 /dev/null "$AUTH_KEYS"
fi
chown root:root "$AUTH_KEYS"
chmod 0600 "$AUTH_KEYS"

AUTHORIZED_LINE="command=\"/usr/local/sbin/emberstage-nango-backup-dispatch\",restrict,from=\"$AWS_EIP\" $PUBLIC_KEY"
if grep -Fq "$KEY_BLOB" "$AUTH_KEYS"; then
  grep -Fq "$AUTHORIZED_LINE" "$AUTH_KEYS" || exit 1
else
  printf '%s\n' "$AUTHORIZED_LINE" >>"$AUTH_KEYS"
fi

if ! ufw status | awk -v ip="$AWS_EIP" '$1 == "22/tcp" && $2 == "ALLOW" && $3 == "IN" && $4 == ip {found=1} END {exit !found}'; then
  ufw allow from "$AWS_EIP/32" to any port 22 proto tcp >/dev/null
fi

printf 'EMBERSTAGE_NANGO_BACKUP_STREAM_INSTALLED\n'
