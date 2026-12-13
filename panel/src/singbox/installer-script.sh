#!/bin/sh
# totoro-panel sing-box installer — generated/managed by the panel, executed
# on a remote server over SSH. Idempotent: safe to run repeatedly.
# Usage: install-singbox.sh <version>
set -eu

VERSION="${1:-1.14.9}"
PREFIX=/usr/local/bin
CONF_DIR=/etc/sing-box
BIN="$PREFIX/sing-box"

log() { echo "[install] $*"; }

# 1. already installed at the requested version?
current=""
if [ -x "$BIN" ]; then
  current="$($BIN version 2>/dev/null | head -1 | awk '{print $NF}' 2>/dev/null || echo "")"
fi
if [ "$current" = "$VERSION" ]; then
  log "sing-box $VERSION already installed, skip download"
else
  log "installing sing-box $VERSION (current: ${current:-none})"
  ARCH=$(uname -m)
  case "$ARCH" in
    x86_64) SB_ARCH=amd64 ;;
    aarch64 | arm64) SB_ARCH=arm64 ;;
    *) echo "unsupported arch: $ARCH" >&2; exit 1 ;;
  esac
  # version without leading v for the release URL/filename
  V=$(echo "$VERSION" | sed 's/^v//')
  URL="https://github.com/SagerNet/sing-box/releases/download/v${V}/sing-box-${V}-linux-${SB_ARCH}.tar.gz"
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  log "downloading $URL"
  if command -v curl >/dev/null 2>&1; then
    curl -fSL --retry 3 -o "$TMP/sb.tar.gz" "$URL"
  else
    wget -qO "$TMP/sb.tar.gz" "$URL"
  fi
  tar -xzf "$TMP/sb.tar.gz" -C "$TMP"
  install -m 755 "$TMP/sing-box-${V}-linux-${SB_ARCH}/sing-box" "$BIN"
  log "installed $("$BIN" version | head -1)"
fi

# 2. config dir + env file
mkdir -p "$CONF_DIR"
touch "$CONF_DIR/env"

# 3. systemd unit (idempotent: rewrite only when content changed)
UNIT=/etc/systemd/system/sing-box.service
UNIT_TMP=$CONF_DIR/.unit.tmp
cat > "$UNIT_TMP" <<EOF
# Managed by totoro-panel. Do not edit manually.
[Unit]
Description=sing-box service (managed by totoro-panel)
Documentation=https://sing-box.sagernet.org
After=network.target nss-lookup.target network-online.target

[Service]
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE CAP_SYS_PTRACE CAP_DAC_READ_SEARCH
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE CAP_SYS_PTRACE CAP_DAC_READ_SEARCH
ExecStart=$BIN run -c $CONF_DIR/config.json
ExecReload=/bin/kill -HUP \$MAINPID
Restart=on-failure
RestartSec=10s
LimitNOFILE=infinity

[Install]
WantedBy=multi-user.target
EOF
if [ ! -f "$UNIT" ] || ! cmp -s "$UNIT_TMP" "$UNIT"; then
  cat "$UNIT_TMP" > "$UNIT"
  log "wrote $UNIT"
else
  log "unit unchanged"
fi
rm -f "$UNIT_TMP"

systemctl daemon-reload
systemctl enable sing-box >/dev/null 2>&1 || true

# 4. summary
log "done: $($BIN version | head -1), unit=$UNIT, conf=$CONF_DIR"
