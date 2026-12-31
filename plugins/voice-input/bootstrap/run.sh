#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
STATE_DIR=${CLOWDER_PLUGIN_STATE_DIR:-$(dirname "$PLUGIN_DIR")/.state/$(basename "$PLUGIN_DIR")}
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PLUGIN_DIR/clowder-plugin.json" | head -n 1)
case "$(uname -s)" in Darwin) OS_NAME=darwin ;; Linux) OS_NAME=linux ;; *) echo "unsupported OS" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64|amd64) ARCH=amd64 ;; arm64|aarch64) ARCH=arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
BIN="$PLUGIN_DIR/voice-daemon"
[ -x "$BIN" ] || BIN="$STATE_DIR/bin/voice-daemon-v$VERSION-$OS_NAME-$ARCH"
if [ ! -x "$BIN" ]; then sh "$SCRIPT_DIR/install.sh" >/dev/null; fi
[ -x "$BIN" ] || { echo "voice-daemon not installed" >&2; exit 1; }
exec "$BIN"
