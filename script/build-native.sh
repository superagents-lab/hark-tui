#!/bin/sh
# Builds the Swift capture helper and puts it where the npm package ships it.
# Set HARK_SIGN_IDENTITY to a "Developer ID Application" identity to sign it for release.
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/swift"
swift build -c release --arch arm64
mkdir -p "$root/native"
# Copy to a new file and rename it into place: overwriting the binary in place would
# invalidate the code signature macOS has cached for it, and it would be killed on launch.
tmp="$root/native/.hark-capture.tmp"
cp "$(swift build -c release --arch arm64 --show-bin-path)/hark-capture" "$tmp"
chmod 755 "$tmp"

if [ -n "${HARK_SIGN_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$HARK_SIGN_IDENTITY" "$tmp"
fi
mv -f "$tmp" "$root/native/hark-capture"

"$root/native/hark-capture" --version >/dev/null
echo "built native/hark-capture ($(du -h "$root/native/hark-capture" | cut -f1 | tr -d ' '))"
