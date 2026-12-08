#!/usr/bin/env bash
# Safe, idempotent deployment & optional SSH hardening script for flashed LX06 speakers (ADR-002 §1.2).
#
# Usage:
#   ./scripts/deploy-agent.sh \
#     --host 192.168.1.50 \
#     --bin dist/agent/xiaomusic-speaker-agent-armv7-unknown-linux-musleabihf \
#     --server-url ws://192.168.1.100:3000/agent/ws \
#     --public-base-url http://192.168.1.100:3000 \
#     --token <device-token> \
#     [--allow-restart-aivs] \
#     [--ssh-pubkey ~/.ssh/id_ed25519.pub] \
#     [--disable-password-auth]
set -euo pipefail

HOST=""
BIN=""
SERVER_URL=""
PUBLIC_BASE_URL=""
TOKEN=""
ALLOW_RESTART="false"
SSH_PUBKEY=""
DISABLE_PW="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --bin) BIN="$2"; shift 2 ;;
    --server-url) SERVER_URL="$2"; shift 2 ;;
    --public-base-url) PUBLIC_BASE_URL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --allow-restart-aivs) ALLOW_RESTART="true"; shift ;;
    --ssh-pubkey) SSH_PUBKEY="$2"; shift 2 ;;
    --disable-password-auth) DISABLE_PW="true"; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$HOST" || -z "$BIN" || -z "$SERVER_URL" || -z "$PUBLIC_BASE_URL" || -z "$TOKEN" ]]; then
  echo "Required: --host, --bin, --server-url, --public-base-url, --token" >&2
  exit 1
fi
if [[ ! -f "$BIN" ]]; then
  echo "Agent binary not found: $BIN" >&2
  exit 1
fi

SSH_OPTS="-o HostKeyAlgorithms=+ssh-rsa -o StrictHostKeyChecking=accept-new"
run_ssh() { ssh $SSH_OPTS "root@$HOST" "$@"; }

echo "==> 1. Inspecting target LX06 userland architecture & disk space..."
REMOTE_INFO=$(run_ssh '
  echo "MODEL=$(micocfg_model 2>/dev/null || echo unknown)"
  echo "SN=$(micocfg_sn 2>/dev/null || echo unknown)"
  echo "UNAME=$(uname -m)"
  # Read ELF e_ident[4] (1=32-bit, 2=64-bit) of /bin/busybox
  ELF_CLASS=$(dd if=/bin/busybox bs=1 skip=4 count=1 2>/dev/null | od -An -tu1 2>/dev/null || hexdump -s 4 -n 1 -e "1/1 \"%d\"" /bin/busybox 2>/dev/null || echo 0)
  echo "ELF_CLASS=$ELF_CLASS"
  df -h /data | tail -1
')
echo "$REMOTE_INFO"

echo "==> 2. Stopping legacy open-xiaoai/client (if running) and old agent..."
run_ssh '
  kill $(ps | grep "open-xiaoai/client" | grep -v grep | awk "{print \$1}") 2>/dev/null || true
  kill $(ps | grep "xiaomusic-listen/agent" | grep -v grep | awk "{print \$1}") 2>/dev/null || true
  kill $(ps | grep "xiaomusic-supervise" | grep -v grep | awk "{print \$1}") 2>/dev/null || true
  mkdir -p /data/xiaomusic-listen
'

echo "==> 3. Uploading static agent binary & config.json (chmod 0600)..."
scp $SSH_OPTS "$BIN" "root@$HOST:/data/xiaomusic-listen/agent.new"

TMP_CFG=$(mktemp)
trap 'rm -f "$TMP_CFG"' EXIT
cat > "$TMP_CFG" <<EOF
{
  "server_url": "$SERVER_URL",
  "token": "$TOKEN",
  "public_base_url": "$PUBLIC_BASE_URL",
  "allow_restart_aivs": $ALLOW_RESTART,
  "instruction_log_path": "/tmp/mico_aivs_lab/instruction.log",
  "log_file": "/tmp/xiaomusic-listen.log"
}
EOF
scp $SSH_OPTS "$TMP_CFG" "root@$HOST:/data/xiaomusic-listen/config.json"

echo "==> 4. Installing supervise /data/init.sh (waits on wlan0 IPv4, logs to /tmp, cleans open-xiaoai)..."
run_ssh '
  mv /data/xiaomusic-listen/agent.new /data/xiaomusic-listen/agent
  chmod 755 /data/xiaomusic-listen/agent
  chmod 600 /data/xiaomusic-listen/config.json

  # Backup old /data/init.sh once if not already ours
  if [ -f /data/init.sh ] && ! grep -q "xiaomusic-listen" /data/init.sh; then
    cp /data/init.sh /data/init.sh.bak.open-xiaoai
  fi

  cat > /data/xiaomusic-listen/supervise.sh << "SUPER"
#!/bin/sh
# xiaomusic-supervise
LOG="/tmp/xiaomusic-listen.log"

# Wait up to 60s for wlan0 IPv4 (no external baidu.com ping!)
i=0
while [ $i -lt 60 ]; do
  if ip addr show wlan0 2>/dev/null | grep -q "inet "; then
    break
  fi
  sleep 1
  i=$((i + 1))
done

while true; do
  /data/xiaomusic-listen/agent /data/xiaomusic-listen/config.json >> "$LOG" 2>&1
  sleep 3
done
SUPER
  chmod 755 /data/xiaomusic-listen/supervise.sh

  cat > /data/init.sh << "INIT"
#!/bin/sh
# Managed by xiaomusic-listen (legacy open-xiaoai/client disabled)
/data/xiaomusic-listen/supervise.sh >/dev/null 2>&1 &
INIT
  chmod 755 /data/init.sh

  # Start supervise daemon in background
  nohup /data/xiaomusic-listen/supervise.sh >/dev/null 2>&1 &
  sleep 2
  ps | grep xiaomusic-listen | grep -v grep
  tail -n 10 /tmp/xiaomusic-listen.log 2>/dev/null || true
'

# Optional SSH hardening: ALWAYS verify key login works BEFORE disabling password auth (ADR-002 §1.2)
if [[ -n "$SSH_PUBKEY" ]]; then
  if [[ ! -f "$SSH_PUBKEY" ]]; then
    echo "SSH pubkey file not found: $SSH_PUBKEY" >&2
    exit 1
  fi
  echo "==> 5. Installing SSH public key for dropbear..."
  PUB_CONTENT=$(cat "$SSH_PUBKEY")
  run_ssh "
    mkdir -p /data/etc/dropbear /root/.ssh
    chmod 700 /data/etc/dropbear /root/.ssh
    grep -Fq \"$PUB_CONTENT\" /data/etc/dropbear/authorized_keys 2>/dev/null || echo \"$PUB_CONTENT\" >> /data/etc/dropbear/authorized_keys
    grep -Fq \"$PUB_CONTENT\" /root/.ssh/authorized_keys 2>/dev/null || echo \"$PUB_CONTENT\" >> /root/.ssh/authorized_keys
    chmod 600 /data/etc/dropbear/authorized_keys /root/.ssh/authorized_keys
  "

  echo "==> Verifying passwordless public-key SSH login..."
  if ssh $SSH_OPTS -o BatchMode=yes -o PubkeyAuthentication=yes -o PasswordAuthentication=no "root@$HOST" "echo KEY_AUTH_OK" | grep -q "KEY_AUTH_OK"; then
    echo "    Public-key auth verified!"
    if [[ "$DISABLE_PW" == "true" ]]; then
      echo "==> Disabling dropbear password auth (ONLY after key auth verified)..."
      run_ssh '
        if [ -f /etc/config/dropbear ]; then
          sed -i "s/option PasswordAuth.*1/option PasswordAuth \x27off\x27/g" /etc/config/dropbear 2>/dev/null || true
          echo "Updated /etc/config/dropbear (if writable). Restarting dropbear..."
          /etc/init.d/dropbear restart 2>/dev/null || true
        else
          echo "Note: /etc/config/dropbear not found or read-only squashfs; consider changing root password via passwd."
        fi
      '
    fi
  else
    echo "WARNING: Public-key login check failed! Refusing to disable password auth to avoid lockout." >&2
  fi
fi

echo "==> Deployment complete! Verify device online status in Web UI or $PUBLIC_BASE_URL/healthz"
