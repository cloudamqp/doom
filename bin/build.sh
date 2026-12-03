#!/usr/bin/env bash
# Builds DooMQ into web/: Doom compiled to WebAssembly, the Freedoom IWAD,
# and the lobby's music.
#
# Installs what is missing: build tools with apt-get, and Emscripten with
# emsdk in $EMSDK (default ~/emsdk) unless emcc is already on PATH, as in
# the emscripten/emsdk image. The Dockerfile builds with this script too.
set -euo pipefail

EMSCRIPTEN_VERSION=7.0.0
FREEDOOM_VERSION=0.13.0
FREEDOOM_SHA256=3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59

cd "$(dirname "$0")/.."

install_tools() {
  local tool missing=()
  for tool in "$@"; do
    command -v "$tool" >/dev/null || missing+=("$tool")
  done
  [ ${#missing[@]} -eq 0 ] && return
  if ! command -v apt-get >/dev/null; then
    echo "Install ${missing[*]} and run again" >&2
    exit 1
  fi
  local sudo=""
  [ "$(id -u)" -eq 0 ] || sudo=sudo
  $sudo apt-get update -q
  # the xz command comes in xz-utils, the others in packages of their name
  $sudo apt-get install -qy --no-install-recommends ca-certificates "${missing[@]/#xz/xz-utils}"
}

# A file's SHA-256: macOS has shasum instead of sha256sum
sha256() {
  if command -v sha256sum >/dev/null; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi | cut -d' ' -f1
}

if command -v emcc >/dev/null; then
  install_tools curl lame make unzip
else
  install_tools curl git lame make python3 unzip xz
  EMSDK=${EMSDK:-$HOME/emsdk}
  [ -d "$EMSDK" ] || git clone --depth 1 https://github.com/emscripten-core/emsdk "$EMSDK"
  "$EMSDK/emsdk" install "$EMSCRIPTEN_VERSION"
  "$EMSDK/emsdk" activate "$EMSCRIPTEN_VERSION" >/dev/null
  set +u # emsdk_env.sh reads unset variables
  # shellcheck source=/dev/null
  source "$EMSDK/emsdk_env.sh" 2>/dev/null
  set -u
fi

mkdir -p web

# Freedoom's license asks that its notice comes with every copy, so it is
# served next to the IWAD
if [ ! -f web/freedoom1.wad ] || [ ! -f web/freedoom-COPYING.txt ]; then
  zip=$(mktemp)
  trap 'rm -f "$zip"' EXIT
  curl -fsSL -o "$zip" "https://github.com/freedoom/freedoom/releases/download/v$FREEDOOM_VERSION/freedoom-$FREEDOOM_VERSION.zip"
  if [ "$(sha256 "$zip")" != "$FREEDOOM_SHA256" ]; then
    echo "freedoom-$FREEDOOM_VERSION.zip doesn't have the SHA-256 it should" >&2
    exit 1
  fi
  unzip -qjo "$zip" "*/freedoom1.wad" -d web
  unzip -qp "$zip" "*/COPYING.txt" > web/freedoom-COPYING.txt
fi

make -C doom -j"$(getconf _NPROCESSORS_ONLN)"
cp doom/build/doom.js doom/build/doom.wasm web/

# The lobby's music: Freedoom's E1M1, as the game plays it
if [ ! web/music.mp3 -nt doom/build/oplrender.cjs ]; then
  "${EMSDK_NODE:-node}" doom/build/oplrender.cjs web/freedoom1.wad D_E1M1 doom/build/music.wav >/dev/null
  lame --quiet -V 5 doom/build/music.wav web/music.mp3
fi
# The page keeps the files by hash, and shows download progress with the
# sizes, which servers that compress the files don't tell
(
  cd web
  for file in doom.js doom.wasm freedoom1.wad; do
    # wc pads the size with spaces on macOS
    printf '"%s": {"size": %d, "hash": "%s"}\n' "$file" "$(wc -c < "$file")" "$(sha256 "$file" | cut -c1-16)"
  done | paste -sd, - | sed 's/.*/{&}/'
) > web/files.json

echo "Built into web/ with $(emcc --version | head -1)"
