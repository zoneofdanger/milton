#!/usr/bin/env bash
# Assembles MiltonVoice.app from `swift build -c release` into .build/ (ignored by git).
# Signs ad hoc by default; no signing key or secret lives in the repository. To sign for
# distribution, set MILTON_VOICE_SIGN_IDENTITY to a Developer ID identity in your own
# keychain: the app is then signed with the hardened runtime and Support/MiltonVoice.entitlements.
set -euo pipefail
cd "$(dirname "$0")/.."

swift build -c release --product MiltonVoice
bin="$(swift build -c release --show-bin-path)"
app=".build/MiltonVoice.app"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin/MiltonVoice" "$app/Contents/MacOS/MiltonVoice"
cp Support/Info.plist "$app/Contents/Info.plist"
printf 'APPL????' > "$app/Contents/PkgInfo"
plutil -lint "$app/Contents/Info.plist"

identity="${MILTON_VOICE_SIGN_IDENTITY:-}"
if [ -n "$identity" ]; then
  codesign --force --options runtime --timestamp --entitlements Support/MiltonVoice.entitlements --sign "$identity" "$app"
else
  codesign --force --sign - "$app"
fi
codesign --verify --strict "$app"
echo "Built $app"
