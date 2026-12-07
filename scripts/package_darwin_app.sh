#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(awk -F'"' '/Version[[:space:]]*=/{print $2; exit}' internal/buildinfo/buildinfo.go || true)"
VERSION="${VERSION:-0.1.0}"

APP_DIR="$ROOT_DIR/bin/Berth.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

echo "Building Berth production binary for darwin..."
GOTOOLCHAIN=auto go build -tags production -o "$MACOS_DIR/Berth" ./cmd/berth-gui
cp "$MACOS_DIR/Berth" "$ROOT_DIR/bin/berth"

if command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1 && [ -f "cmd/berth-gui/assets/appicon.png" ]; then
  TMP_ICON_WORK="$(mktemp -d)"
  ICONSET="$TMP_ICON_WORK/iconfile.iconset"
  mkdir -p "$ICONSET"
  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "cmd/berth-gui/assets/appicon.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
    dbl=$((sz * 2))
    sips -z "$dbl" "$dbl" "cmd/berth-gui/assets/appicon.png" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$RESOURCES_DIR/iconfile.icns"
  rm -rf "$TMP_ICON_WORK"
fi

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Berth</string>
  <key>CFBundleDisplayName</key>
  <string>Berth</string>
  <key>CFBundleIdentifier</key>
  <string>com.shusfun.berth</string>
  <key>CFBundleExecutable</key>
  <string>Berth</string>
  <key>CFBundleIconFile</key>
  <string>iconfile.icns</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

SIGN_IDENTITY="${BERTH_CODESIGN_IDENTITY:-}"
if [ -z "$SIGN_IDENTITY" ] && command -v security >/dev/null 2>&1; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application:[^"]*\|Berth[^"]*\)".*/\1/p' | head -n 1 || true)"
fi

if [ -n "$SIGN_IDENTITY" ]; then
  echo "Signing Berth.app with identity: $SIGN_IDENTITY"
  codesign --force --deep --options runtime --sign "$SIGN_IDENTITY" "$APP_DIR"
else
  echo "Signing Berth.app ad-hoc (set BERTH_CODESIGN_IDENTITY to persist TCC/Keychain grants across rebuilds)."
  codesign --force --deep --sign - "$APP_DIR"
fi

echo "Packaged $APP_DIR"
