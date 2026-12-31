#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
STATE_DIR=${CLOWDER_PLUGIN_STATE_DIR:-$(dirname "$PLUGIN_DIR")/.state/$(basename "$PLUGIN_DIR")}
[ -x "$PLUGIN_DIR/voice-daemon" ] && { printf '%s\n' '{"ok":true}'; exit 0; }
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PLUGIN_DIR/clowder-plugin.json" | head -n 1)
case "$(uname -s)" in Darwin) OS_NAME=darwin ;; Linux) OS_NAME=linux ;; *) echo "unsupported OS" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; arm64|aarch64) ARCH=arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
ASSET="voice-daemon-$OS_NAME-$ARCH"
TARGET="$STATE_DIR/bin/voice-daemon-v$VERSION-$OS_NAME-$ARCH"
[ -x "$TARGET" ] && { printf '%s\n' '{"ok":true}'; exit 0; }
BASE=${CLOWDER_VOICE_RELEASE_BASE_URL:-"https://github.com/zts212653/clowder-ai-plugins/releases/download/voice-input-v$VERSION"}
mkdir -p "$STATE_DIR/bin"
PART="$TARGET.part"
trap 'rm -f "$PART" "$PART.sums"' EXIT
fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"; else wget -qO "$2" "$1"; fi; }
fetch "$BASE/SHA256SUMS.txt" "$PART.sums"
EXPECTED=$(awk -v a="$ASSET" '{n=$2; sub(/^\*/,"",n); if (n==a) {print tolower($1); exit}}' "$PART.sums")
[ -n "$EXPECTED" ] || { echo "SHA256SUMS missing $ASSET" >&2; exit 1; }
fetch "$BASE/$ASSET" "$PART"
if command -v sha256sum >/dev/null 2>&1; then ACTUAL=$(sha256sum "$PART" | awk '{print tolower($1)}'); else ACTUAL=$(shasum -a 256 "$PART" | awk '{print tolower($1)}'); fi
if [ "$ACTUAL" != "$EXPECTED" ]; then echo "voice-daemon SHA256 mismatch" >&2; exit 1; fi
chmod 755 "$PART"
mv -f "$PART" "$TARGET"
printf '%s\n' '{"ok":true}'
