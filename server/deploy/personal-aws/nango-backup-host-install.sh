#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  printf 'Usage: sudo bash nango-backup-host-install.sh --execute --prepare-key\n' >&2
  printf '   or: sudo bash nango-backup-host-install.sh --execute --install --host-fingerprint SHA256:...\n' >&2
}

EXECUTE=false
MODE=''
EXPECTED_FINGERPRINT=''
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --execute) EXECUTE=true; shift ;;
    --prepare-key) MODE=prepare; shift ;;
    --install) MODE=install; shift ;;
    --host-fingerprint)
      [[ "$#" -ge 2 ]] || { usage; exit 2; }
      EXPECTED_FINGERPRINT=$2; shift 2 ;;
    *) usage; exit 2 ;;
  esac
done
[[ "$EXECUTE" == true && "$(id -u)" -eq 0 && -n "$MODE" ]] || { usage; exit 2; }
[[ "$MODE" == prepare || "$MODE" == install ]] || { usage; exit 2; }

AWS_ACCOUNT=962379336291
AWS_INSTANCE=i-0c84a5d8668e47d8b
AWS_PUBLIC_IP=54.166.237.147
NANGO_HOST=209.50.55.42
BUCKET=emberstage-nango-backup-962379336291
ROLE=emberstage-account-ses
BACKUP_USER=emberstage-nango-backup
CONFIG_DIR=/etc/emberstage-nango-backup
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

TOKEN=$(curl --fail --silent --show-error --max-time 5 -X PUT \
  -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  http://169.254.169.254/latest/api/token)
IDENTITY=$(curl --fail --silent --show-error --max-time 5 \
  -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/dynamic/instance-identity/document)
ROLE_NAME=$(curl --fail --silent --show-error --max-time 5 \
  -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/iam/security-credentials/)
PUBLIC_IP=$(curl --fail --silent --show-error --max-time 5 \
  -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/public-ipv4)
python3 - "$IDENTITY" "$AWS_ACCOUNT" "$AWS_INSTANCE" <<'PY'
import json
import sys
identity = json.loads(sys.argv[1])
if identity.get('accountId') != sys.argv[2] or identity.get('instanceId') != sys.argv[3]:
    raise SystemExit(1)
PY
[[ "$ROLE_NAME" == "$ROLE" && "$PUBLIC_IP" == "$AWS_PUBLIC_IP" ]]
unset TOKEN IDENTITY ROLE_NAME PUBLIC_IP

if ! id "$BACKUP_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$BACKUP_USER"
fi
BACKUP_GROUP=$(id -gn "$BACKUP_USER")
install -d -o root -g "$BACKUP_GROUP" -m 0750 "$CONFIG_DIR"

KEY="$CONFIG_DIR/backup-key"
if [[ "$MODE" == prepare && ! -e "$KEY" && ! -L "$KEY" ]]; then
  ssh-keygen -q -t ed25519 -N '' -C 'emberstage-nango-backup' -f "$KEY"
fi
[[ -f "$KEY" && ! -L "$KEY" && -f "$KEY.pub" && ! -L "$KEY.pub" ]]
chown "$BACKUP_USER:$BACKUP_GROUP" "$KEY" "$KEY.pub"
chmod 0600 "$KEY"
chmod 0640 "$KEY.pub"

if [[ "$MODE" == prepare ]]; then
  printf 'EMBERSTAGE_NANGO_BACKUP_KEY_READY\n'
  printf 'PUBLIC_KEY='; cat "$KEY.pub"
  exit 0
fi

[[ "$EXPECTED_FINGERPRINT" =~ ^SHA256:[A-Za-z0-9+/=]+$ ]] || { usage; exit 2; }

if ! command -v aws >/dev/null 2>&1 || ! aws --version 2>&1 | grep -q '^aws-cli/2\.'; then
  command -v curl >/dev/null
  command -v gpg >/dev/null
  command -v unzip >/dev/null
  AWS_INSTALLER=$(mktemp /run/emberstage-aws-cli-install.XXXXXXXX)
  trap 'rm -f -- "$AWS_INSTALLER"' EXIT
  curl --fail --silent --show-error --location --connect-timeout 10 --max-time 120 \
    https://awscli.amazonaws.com/v2/install.sh -o "$AWS_INSTALLER"
  chmod 0700 "$AWS_INSTALLER"
  (umask 022; bash "$AWS_INSTALLER" --system --quiet)
  chmod -R a+rX /usr/local/aws-cli
  chmod 0755 /usr/local/aws-cli
  rm -f -- "$AWS_INSTALLER"
  trap - EXIT
fi
aws --version 2>&1 | grep -q '^aws-cli/2\.'
command -v ssh-keygen >/dev/null
command -v ssh-keyscan >/dev/null
command -v flock >/dev/null
command -v runuser >/dev/null
runuser -u "$BACKUP_USER" -- env AWS_CONFIG_FILE=/dev/null \
  AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_REGION=us-east-1 \
  AWS_DEFAULT_REGION=us-east-1 /usr/local/bin/aws sts get-caller-identity \
  --query Account --output text | grep -qx "$AWS_ACCOUNT"

APP_ENV_HASH=$(sha256sum /etc/emberstage/runtime.env | awk '{print $1}')
APP_UNIT_HASH=$(sha256sum /etc/systemd/system/emberstage.service | awk '{print $1}')
APP_IMDS_DROPIN_HASH=$(sha256sum /etc/systemd/system/emberstage.service.d/ses.conf | awk '{print $1}')

SCAN=$(mktemp)
trap 'rm -f -- "$SCAN"' EXIT
ssh-keyscan -T 5 -t ed25519 "$NANGO_HOST" 2>/dev/null >"$SCAN"
[[ -s "$SCAN" ]]
ACTUAL_FINGERPRINT=$(ssh-keygen -lf "$SCAN" -E sha256 | awk 'NR == 1 {print $2}')
[[ "$ACTUAL_FINGERPRINT" == "$EXPECTED_FINGERPRINT" ]]
install -o root -g "$BACKUP_GROUP" -m 0640 "$SCAN" "$CONFIG_DIR/known_hosts"

printf 'NANGO_BACKUP_BUCKET=%s\nNANGO_BACKUP_HOST=%s\n' "$BUCKET" "$NANGO_HOST" \
  >"$CONFIG_DIR/config.env"
chown root:"$BACKUP_GROUP" "$CONFIG_DIR/config.env"
chmod 0640 "$CONFIG_DIR/config.env"

install -o root -g root -m 0755 "$SCRIPT_DIR/nango-backup-upload.sh" \
  /usr/local/sbin/emberstage-nango-backup
install -o root -g root -m 0644 "$SCRIPT_DIR/nango-backup.service" \
  /etc/systemd/system/emberstage-nango-backup.service
install -o root -g root -m 0644 "$SCRIPT_DIR/nango-backup.timer" \
  /etc/systemd/system/emberstage-nango-backup.timer
systemctl daemon-reload

[[ "$(sha256sum /etc/emberstage/runtime.env | awk '{print $1}')" == "$APP_ENV_HASH" ]]
[[ "$(sha256sum /etc/systemd/system/emberstage.service | awk '{print $1}')" == "$APP_UNIT_HASH" ]]
[[ "$(sha256sum /etc/systemd/system/emberstage.service.d/ses.conf | awk '{print $1}')" == "$APP_IMDS_DROPIN_HASH" ]]

printf 'EMBERSTAGE_NANGO_BACKUP_HOST_READY\n'
