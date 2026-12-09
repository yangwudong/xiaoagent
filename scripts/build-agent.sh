#!/usr/bin/env bash
# Cross-compiles packages/speaker-agent as a minimal static musl binary for LX06.
# Usage:
#   ./scripts/build-agent.sh [aarch64-unknown-linux-musl]
# LX06: always aarch64 (64-bit kernel). 32-bit builds spam the kernel log -> flash wear (ADR-005).
set -euo pipefail

TARGET="${1:-aarch64-unknown-linux-musl}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AGENT_DIR="$REPO_ROOT/packages/speaker-agent"
OUT_DIR="$REPO_ROOT/dist/agent"
mkdir -p "$OUT_DIR"

echo "==> Building xiaoagent-speaker for target: $TARGET"

if command -v cargo-zigbuild >/dev/null 2>&1; then
  rustup target add "$TARGET" >/dev/null 2>&1 || true
  cargo zigbuild --manifest-path "$AGENT_DIR/Cargo.toml" --release --target "$TARGET"
  BIN="$AGENT_DIR/target/$TARGET/release/xiaoagent-speaker"
else
  if ! command -v docker >/dev/null 2>&1; then
    echo "ERROR: neither cargo-zigbuild nor docker found. Install cargo-zigbuild or Docker." >&2
    exit 1
  fi

  case "$TARGET" in
    armv7-unknown-linux-musleabihf)
      CC_PKG="gcc-arm-linux-gnueabihf"
      LINKER="arm-linux-gnueabihf-gcc"
      LINKER_ENV="CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_LINKER"
      ;;
    aarch64-unknown-linux-musl)
      CC_PKG="gcc-aarch64-linux-gnu"
      LINKER="aarch64-linux-gnu-gcc"
      LINKER_ENV="CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER"
      ;;
    *)
      echo "Unsupported target: $TARGET" >&2
      exit 1
      ;;
  esac

  docker run --rm \
    -v "$AGENT_DIR:/work" \
    -w /work \
    rust:1-bookworm \
    bash -c "
      apt-get update -qq && apt-get install -y -qq --no-install-recommends python3-pip >/dev/null &&
      pip install --break-system-packages -q ziglang==0.15.2 &&
      cargo install --locked cargo-zigbuild@0.24.1 &&
      rustup target add $TARGET &&
      cargo zigbuild --release --target $TARGET
    "
  BIN="$AGENT_DIR/target/$TARGET/release/xiaoagent-speaker"
fi

OUT_BIN="$OUT_DIR/xiaoagent-speaker-$TARGET"
cp "$BIN" "$OUT_BIN"
chmod +x "$OUT_BIN"
ls -lh "$OUT_BIN"
echo "==> Done: $OUT_BIN"
