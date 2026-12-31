#!/bin/sh
# Builds hark's TinyASR helper and puts it where the npm package ships it.
#
# The model itself is a Rust library (https://github.com/dkaraush/tinyasr, Apache-2.0, pinned by
# the commit below) with a C API and no dependencies. This builds its static library, then links
# native-src/tinyasr-worker.c against it: the helper that reads audio on fd 3 and writes events.
#
# Needs a Rust toolchain (rustup). Set HARK_TINYASR_SRC to a checkout to build from it instead of
# the one prepared under vendor/, and HARK_SIGN_IDENTITY to a "Developer ID Application" identity
# to sign the helper for release, as build-native.sh does.
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

TINYASR_COMMIT=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
src="${HARK_TINYASR_SRC:-$root/vendor/tinyasr}"
cargo="${CARGO:-cargo}"

if ! command -v "$cargo" >/dev/null 2>&1; then
  echo "build:tinyasr needs a Rust toolchain: https://rustup.rs (or set CARGO to one)" >&2
  exit 1
fi

if [ ! -d "$src/src" ]; then
  echo "fetching tinyasr $TINYASR_COMMIT into vendor/tinyasr"
  rm -rf "$src"
  mkdir -p "$(dirname "$src")"
  git clone --quiet --filter=blob:none --sparse https://github.com/dkaraush/tinyasr.git "$src"
  (cd "$src" && git sparse-checkout set src include && git checkout --quiet "$TINYASR_COMMIT")
fi

echo "building libtinyasr.a"
(cd "$src" && "$cargo" build --quiet --release --features c-api)

mkdir -p "$root/native"
# Copy to a new file and rename it into place: overwriting the binary in place would invalidate
# the code signature macOS has cached for it, and it would be killed on launch.
tmp="$root/native/.hark-tinyasr.tmp"
clang -O2 -I "$src/include" -o "$tmp" native-src/tinyasr-worker.c "$src/target/release/libtinyasr.a" -lm -lpthread
chmod 755 "$tmp"

if [ -n "${HARK_SIGN_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$HARK_SIGN_IDENTITY" "$tmp"
fi
mv -f "$tmp" "$root/native/hark-tinyasr"

"$root/native/hark-tinyasr" --version >/dev/null
echo "built native/hark-tinyasr ($(du -h "$root/native/hark-tinyasr" | cut -f1 | tr -d ' '))"
