#!/usr/bin/env bash
# Builds XiaoAgent.app (ADR-012). Ad-hoc signed ONLY — never a company / Developer ID certificate.
#   scripts/build-mac-app.sh            → packages/mac-app/build/XiaoAgent.app (+ XiaoAgent.zip)
#   scripts/build-mac-app.sh --install  → also replaces /Applications/XiaoAgent.app and launches it
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT/packages/mac-app"
OUT="$APP_DIR/build"
APP="$OUT/XiaoAgent.app"
SIGN_IDENTITY="-"   # ad-hoc. Do not change: this machine also holds company certificates.

cd "$APP_DIR"
echo "==> swift build (release, $(uname -m))"
swift build -c release
BIN="$(swift build -c release --show-bin-path)/XiaoAgentMac"

echo "==> assembling $APP"
mkdir -p "$OUT"
rm -rf "$OUT/XiaoAgent.app" "$OUT/AppIcon.iconset" "$OUT/XiaoAgent.zip"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/XiaoAgentMac"
VERSION="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo dev)"
sed "s|<key>CFBundleVersion</key><string>1</string>|<key>CFBundleVersion</key><string>${VERSION}</string>|" Resources/Info.plist > "$APP/Contents/Info.plist"

echo "==> icon"
swift scripts/make-icon.swift "$OUT/AppIcon.iconset" >/dev/null
iconutil -c icns "$OUT/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$OUT/AppIcon.iconset"

echo "==> ad-hoc codesign"
[ "$SIGN_IDENTITY" = "-" ] || { echo "refusing: only ad-hoc signing is allowed" >&2; exit 1; }
codesign --force --deep --sign "$SIGN_IDENTITY" --timestamp=none "$APP"
codesign --verify --strict "$APP"
codesign -dv "$APP" 2>&1 | grep -E "^Signature=|^TeamIdentifier=" || true

(cd "$OUT" && ditto -c -k --keepParent XiaoAgent.app XiaoAgent.zip)
echo "==> built $APP"

if [ "${1:-}" = "--install" ]; then
  pkill -x XiaoAgentMac 2>/dev/null && sleep 1 || true
  # ditto merges into an existing bundle; replace it via a fresh copy next to it, then swap
  ditto "$APP" "/Applications/XiaoAgent.app.new"
  if [ -d /Applications/XiaoAgent.app ]; then mv /Applications/XiaoAgent.app "/Applications/.XiaoAgent.app.old.$$"; fi
  mv "/Applications/XiaoAgent.app.new" /Applications/XiaoAgent.app
  echo "==> installed /Applications/XiaoAgent.app (previous copy, if any: /Applications/.XiaoAgent.app.old.$$ — move to Trash)"
  open /Applications/XiaoAgent.app
fi
