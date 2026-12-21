#!/usr/bin/env bash
set -euo pipefail

# MixCode installer - build the workspace, compile a standalone binary, install as `mpi`.
# Usage: ./install.sh [--name <name>] [--prefix ~/.local]
#
# Layout: the compiled binary reads its runtime files (themes, assets, export templates,
# docs, wasm, native prebuilds) from its own directory, so the binary lives in
# <prefix>/lib/<name>/ and <prefix>/bin/<name> is a wrapper that execs it.

INSTALL_NAME="${INSTALL_NAME:-mpi}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# --- Helpers ---

info()  { printf '\033[1;34m[info]\033[0m %s\n' "$*"; }
warn()  { printf '\033[1;33m[warn]\033[0m %s\n' "$*" >&2; }
error() { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

command_exists() { command -v "$1" >/dev/null 2>&1; }

# --- Parse args ---

PREFIX="${INSTALL_PREFIX:-$HOME/.local}"

while [ $# -gt 0 ]; do
  case "$1" in
    --name)
      [ $# -lt 2 ] && error "--name requires an argument"
      INSTALL_NAME="$2"; shift 2 ;;
    --name=*) INSTALL_NAME="${1#--name=}"; shift ;;
    --prefix)
      [ $# -lt 2 ] && error "--prefix requires an argument"
      PREFIX="$2"; shift 2 ;;
    --prefix=*) PREFIX="${1#--prefix=}"
      [ -z "$PREFIX" ] && error "--prefix must not be empty"
      shift ;;
    -h|--help)
      cat <<EOF
Usage: install.sh [OPTIONS]

Options:
  --name <name>     Install as <name> in bin/ and lib/ (default: $INSTALL_NAME)
  --prefix <path>   Install wrapper to <path>/bin/<name>, runtime files to
                    <path>/lib/<name> (default: ~/.local)
  -h, --help        Show this help

Environment variables:
  INSTALL_NAME            Same as --name
  INSTALL_PREFIX          Same as --prefix
  SKIP_MODEL_HYDRATE=1
                          Keep the model catalog already under
                          packages/ai/src/providers/data/ instead of refreshing it
                          from the upstream catalogs. Use for offline builds.

Requires bun (installed automatically if missing) and network access for the
first build. Builds all workspace packages, then compiles one standalone binary.
EOF
      exit 0
      ;;
    *) error "Unknown option: $1" ;;
  esac
done

case "$INSTALL_NAME" in
  ''|.|..|*[!A-Za-z0-9._-]*) error "--name must be a simple filename" ;;
esac

# Strip trailing slashes for consistent PATH matching
PREFIX="${PREFIX%/}"
[ -n "$PREFIX" ] || error "--prefix must not be empty"
[ "$PREFIX" != "/" ] || error "--prefix must not be /"

# The wrapper below bakes this path in, so it must be absolute: resolve a
# relative prefix against the caller's cwd (before any cd) and expand a
# leading tilde that the --prefix= form leaves literal.
case "$PREFIX" in
  "~") PREFIX="$HOME" ;;
  "~"/*) PREFIX="$HOME/${PREFIX#"~/"}" ;;
  /*) ;;
  *) PREFIX="$(pwd)/$PREFIX" ;;
esac

BIN_DIR="$PREFIX/bin"
LIB_DIR="$PREFIX/lib/$INSTALL_NAME"

# --- Preflight ---

info "Checking prerequisites..."

# Prepend bun's default install dir so an existing bun is found even when the
# shell profile has not added it to PATH.
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"

if ! command_exists bun; then
  info "bun not found. Installing bun..."
  if command_exists curl; then
    curl -fsSL https://bun.sh/install | bash || error "Failed to install bun"
  elif command_exists wget; then
    wget -qO- https://bun.sh/install | bash || error "Failed to install bun"
  else
    error "Neither curl nor wget found. Please install curl or wget, or install bun manually: https://bun.sh"
  fi

  if ! command_exists bun; then
    error "bun was installed but is not found in PATH ($BUN_INSTALL/bin)"
  fi
fi

info "bun $(bun --version)"

# --- Platform ---

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS/$ARCH" in
  Darwin/arm64)  PLATFORM="darwin-arm64" ;;
  Darwin/x86_64) PLATFORM="darwin-x64" ;;
  Linux/x86_64)  PLATFORM="linux-x64" ;;
  Linux/aarch64) PLATFORM="linux-arm64" ;;
  *) error "Unsupported platform: $OS $ARCH (supported: macOS/Linux on arm64 or x64)" ;;
esac

# Baseline x64 targets run on CPUs without AVX2.
BUN_TARGET="bun-$PLATFORM"
case "$PLATFORM" in
  *-x64) BUN_TARGET="$BUN_TARGET-baseline" ;;
esac

# --- Install deps ---

cd "$REPO_DIR"

info "Installing dependencies..."
# Match run.sh and package-lock.json hoisting (npm owns the lockfiles; bun ignores package-lock.json).
npm install --ignore-scripts --no-audit --no-fund || error "npm install failed"

# --- Build ---

info "Building packages..."
# The generated catalog under packages/ai/src/providers/data/ is gitignored, so an
# upstream sync does not carry it forward and it can describe an older generator than
# the one baking it into this build. check:model-data only validates the data's
# structure, so content drift - a model entry missing a field the generator now always
# writes - passes it. Refresh from the upstream catalogs on every build instead.
if [ "${SKIP_MODEL_HYDRATE:-0}" = "1" ]; then
  bun run check:model-data >/dev/null 2>&1 || error "Model data is missing or structurally stale; rerun without SKIP_MODEL_HYDRATE=1"
else
  info "Refreshing model data from upstream catalogs..."
  bun run hydrate:model-data || error "Failed to hydrate model data"
fi
bun run build:offline || error "Package build failed"

# --- Compile ---

BUILD_TMPDIR=$(mktemp -d)
trap 'rm -rf "${BUILD_TMPDIR:-}" "${STAGE_DIR:-}"' EXIT

info "Compiling standalone binary..."
# Mirrors scripts/build-binaries.sh: embed workers explicitly, disable cwd
# bunfig/.env autoload (#7684, #10473), and enable package.json autoload so
# extension dependencies resolve via main/exports (#12012).
# Precompile ESM bytecode (--format=esm keeps import.meta valid) for faster
# startup, and strip the embedded Bun CLI when --trim is supported.
COMPILE_FLAGS=(
  --compile
  --bytecode
  --format=esm
  --no-compile-autoload-bunfig
  --no-compile-autoload-dotenv
  --compile-autoload-package-json
  --target="$BUN_TARGET"
)
if bun build --help 2>&1 | grep -q -- '--trim'; then
  COMPILE_FLAGS+=(--trim)
fi
cd "$REPO_DIR/packages/coding-agent"
bun build "${COMPILE_FLAGS[@]}" \
  ./dist/bun/cli.js ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts \
  --outfile "$BUILD_TMPDIR/$INSTALL_NAME" || error "Compilation failed"

if [ ! -f "$BUILD_TMPDIR/$INSTALL_NAME" ]; then
  error "Compilation failed"
fi

# --- Install ---

info "Installing to $BIN_DIR/$INSTALL_NAME (runtime files in $LIB_DIR)..."

# Assemble the runtime tree in a sibling directory and rename it into place instead of
# writing into LIB_DIR directly. The installed binary is usually still running while it is
# being replaced, and deleting a file a process holds open is what filesystems refuse:
# the unlink either fails outright or leaves the file undeletable until that process exits.
# Renaming a directory inside its parent always succeeds, so the swap never depends on
# deleting the live tree, and the displaced tree is removed best-effort.
STAGE_DIR="$LIB_DIR.new.$$"
OLD_DIR=""
# A displaced tree an earlier run could not delete because it was still in use.
rm -rf "$LIB_DIR".old.* 2>/dev/null || true
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR" "$BIN_DIR"

# The compiled binary resolves runtime files relative to itself, so it lives in
# LIB_DIR and the bin entry is a wrapper that execs it.
mv -f "$BUILD_TMPDIR/$INSTALL_NAME" "$STAGE_DIR/$INSTALL_NAME" 2>/dev/null \
  || cp "$BUILD_TMPDIR/$INSTALL_NAME" "$STAGE_DIR/$INSTALL_NAME"
chmod +x "$STAGE_DIR/$INSTALL_NAME"

# Runtime files read from the binary's directory (set mirrors scripts/build-binaries.sh).
cp package.json README.md CHANGELOG.md "$STAGE_DIR/"
cp "$REPO_DIR/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" "$STAGE_DIR/"
mkdir -p "$STAGE_DIR/theme" "$STAGE_DIR/assets"
cp dist/modes/interactive/theme/*.json "$STAGE_DIR/theme/"
cp dist/modes/interactive/assets/* "$STAGE_DIR/assets/"
cp -R dist/core/export-html "$STAGE_DIR/export-html"
cp -R docs "$STAGE_DIR/docs"
cp -R examples "$STAGE_DIR/examples"

# Native pi-tui platform helper for this machine's architecture.
NATIVE_OS="${PLATFORM%%-*}"
NATIVE_PREBUILDS="native/$NATIVE_OS/prebuilds"
mkdir -p "$STAGE_DIR/$NATIVE_PREBUILDS"
cp -R "$REPO_DIR/packages/tui/$NATIVE_PREBUILDS/$PLATFORM" "$STAGE_DIR/$NATIVE_PREBUILDS/"

if [ -d "$LIB_DIR" ]; then
  OLD_DIR="$LIB_DIR.old.$$"
  rm -rf "$OLD_DIR"
  mv "$LIB_DIR" "$OLD_DIR"
fi
mv "$STAGE_DIR" "$LIB_DIR"
if [ -n "$OLD_DIR" ]; then
  rm -rf "$OLD_DIR" 2>/dev/null \
    || warn "Left the previous install at $OLD_DIR; it is still in use and can be removed once that $INSTALL_NAME exits."
fi

# Bin wrapper: exec the real binary so process.execPath points next to its runtime files.
WRAPPER="$BIN_DIR/$INSTALL_NAME"
{
  printf '#!/bin/sh\n'
  printf 'exec "%s/%s" "$@"\n' "$LIB_DIR" "$INSTALL_NAME"
} > "$WRAPPER"
chmod +x "$WRAPPER"

# --- PATH check ---

if ! echo "$PATH" | tr ':' '\n' | grep -qxF "$BIN_DIR"; then
  warn "$BIN_DIR is not in your PATH."
  echo ""
  echo "  Add to your shell profile:"
  echo ""
  echo "    export PATH=\"$BIN_DIR:\$PATH\""
  echo ""
fi

# --- Done ---

info "Done! $BIN_DIR/$INSTALL_NAME (runtime files in $LIB_DIR)"
