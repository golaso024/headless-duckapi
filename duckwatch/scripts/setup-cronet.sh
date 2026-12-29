#!/bin/bash
# Download & SHA-256 verify standalone Chromium 143 Cronet (cronet-embedded) — zero Play Services.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VER="143.7445.0"
SO_NAME="libcronet.143.0.7445.0.so"
GBASE="https://dl.google.com/dl/android/maven2/org/chromium/net"
MBASE="https://repo1.maven.org/maven2/com/google/protobuf/protobuf-javalite/3.25.5"

if [ -f "cronet/lib/arm64-v8a/$SO_NAME" ] && [ -f "cronet/lib/armeabi-v7a/$SO_NAME" ] && [ -f "cronet/jars/cronet-embedded-$VER.jar" ]; then
  echo "Cronet $VER already present in duckwatch/cronet/"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p cronet/jars cronet/lib/arm64-v8a cronet/lib/armeabi-v7a

fetch_check() {
  local url="$1" dst="$2" sha="$3"
  curl -fsSL "$url" -o "$dst"
  echo "$sha  $dst" | sha256sum -c -
}

fetch_check "$GBASE/cronet-embedded/$VER/cronet-embedded-$VER.aar" "$TMP/cronet-embedded-$VER.aar" "afdd7af7568e9758e3690c3a4a228f30993ac3e4ef0f94c72bb68503c0167697"
fetch_check "$GBASE/cronet-api/$VER/cronet-api-$VER.aar"           "$TMP/cronet-api.aar"           "8397f5b3752e3387571a0ff33e19a0db4cc14da16f4337872dcf3aa66ad9372a"
fetch_check "$GBASE/cronet-common/$VER/cronet-common-$VER.aar"     "$TMP/cronet-common.aar"        "cc88d8f1eadda836b7eb95408a2ebbb0cb99454c2cd66c6da93b13f1cb4f4524"
fetch_check "$GBASE/cronet-shared/$VER/cronet-shared-$VER.aar"     "$TMP/cronet-shared.aar"        "4c4e615be83ca05e9b4138322ca89c92452f2340278333f44ee6aab5bff13b3d"
fetch_check "$MBASE/protobuf-javalite-3.25.5.jar"                  "cronet/jars/protobuf-javalite.jar" "79a3ff51ac2a8b1be7fffa228483d64974f17f3effffd966b054d87179e45634"

for name in "cronet-embedded-$VER" "cronet-api" "cronet-common" "cronet-shared"; do
  unzip -p "$TMP/$name.aar" classes.jar > "cronet/jars/$name.jar"
done

unzip -p "$TMP/cronet-embedded-$VER.aar" "jni/arm64-v8a/$SO_NAME"   > "cronet/lib/arm64-v8a/$SO_NAME"
unzip -p "$TMP/cronet-embedded-$VER.aar" "jni/armeabi-v7a/$SO_NAME" > "cronet/lib/armeabi-v7a/$SO_NAME"

ls -lh cronet/jars/*.jar cronet/lib/*/"$SO_NAME"
