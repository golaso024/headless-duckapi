#!/bin/bash
# Build DuckWatch-cronet.apk (standalone Chromium 143 Cronet, zero WebView, zero Play Services)
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BTDIR="${BTDIR:-android-14}"
AJ="${AJ:-android-34-ext11/android.jar}"
JAVAC="${JAVAC:-javac}"
DUCKAI_SRC="${DUCKAI_JS:-../core/duckai.js}"
OUT_APK="${OUT_APK:-out/DuckWatch-cronet.apk}"
SO_NAME="libcronet.143.0.7445.0.so"

if [ ! -f "$DUCKAI_SRC" ]; then
  echo "ERROR: duckai.js not found at '$DUCKAI_SRC'" >&2
  exit 1
fi
if [ ! -f "cronet/lib/arm64-v8a/$SO_NAME" ] || [ ! -f "cronet/lib/armeabi-v7a/$SO_NAME" ]; then
  echo "ERROR: Cronet libs missing — run 'bash scripts/setup-cronet.sh' first" >&2
  exit 1
fi

rm -rf build_cronet/classes build_cronet/dex build_cronet/out build_cronet/assets
mkdir -p build_cronet/classes build_cronet/dex build_cronet/out build_cronet/assets "$(dirname "$OUT_APK")"

echo "== 0. stage duckai.js ($DUCKAI_SRC)"
cp "$DUCKAI_SRC" build_cronet/assets/duckai.js

echo "== 1. compile java + CronetTransport ($JAVAC)"
OKCP="jars/okhttp-3.14.9.jar:jars/okio-1.17.6.jar:jars/jsr305-3.0.2.jar"
CRONET_CP="$(echo cronet/jars/*.jar | tr ' ' ':')"
"$JAVAC" -Xlint:-options -nowarn -source 1.8 -target 1.8 -encoding UTF-8 \
  -cp "$AJ:$OKCP:$CRONET_CP" -d build_cronet/classes \
  src/com/golaso/duckwatch/*.java src_cronet/com/golaso/duckwatch/*.java

echo "== 2. dex (d8)"
java -cp "$BTDIR/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 \
  --lib "$AJ" --output build_cronet/dex $(find build_cronet/classes -name '*.class') \
  jars/okhttp-3.14.9.jar jars/okio-1.17.6.jar jars/jsr305-3.0.2.jar cronet/jars/*.jar

echo "== 3. compile & link resources (aapt2)"
"$BTDIR/aapt2" compile --dir res -o build_cronet/out/res.zip
"$BTDIR/aapt2" link -o build_cronet/out/base.apk -I "$AJ" \
  --manifest AndroidManifest.xml -A build_cronet/assets -R build_cronet/out/res.zip \
  --min-sdk-version 26 --target-sdk-version 28

echo "== 4. add classes.dex + QuickJS libs + Cronet libs"
zip -q -j build_cronet/out/base.apk build_cronet/dex/classes.dex
zip -q build_cronet/out/base.apk lib/arm64-v8a/libduckjs.so lib/armeabi-v7a/libduckjs.so
(cd cronet && zip -q ../build_cronet/out/base.apk "lib/arm64-v8a/$SO_NAME" "lib/armeabi-v7a/$SO_NAME")

echo "== 5. align + sign"
KS_FILE="${KEYSTORE_FILE:-duck.keystore}"
KS_PASS="${KEYSTORE_PASS:-android}"
KEY_ALIAS="${KEY_ALIAS:-duck}"
KEY_PASS="${KEY_PASS:-$KS_PASS}"
if [ -n "$DUCKWATCH_KEYSTORE_B64" ] && [ ! -f "$KS_FILE" ]; then
  echo "$DUCKWATCH_KEYSTORE_B64" | tr -d '[:space:]' | base64 -d > "$KS_FILE"
fi
if [ ! -f "$KS_FILE" ]; then
  echo "WARN: no persistent keystore ($KS_FILE / DUCKWATCH_KEYSTORE_B64) — generating ephemeral key!" >&2
  keytool -genkeypair -v -keystore "$KS_FILE" -alias "$KEY_ALIAS" -storepass "$KS_PASS" \
    -keypass "$KEY_PASS" -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=DuckWatch, O=golaso" >/dev/null 2>&1
fi
"$BTDIR/zipalign" -f 4 build_cronet/out/base.apk build_cronet/out/aligned.apk
java -jar "$BTDIR/lib/apksigner.jar" sign --ks "$KS_FILE" --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KEY_PASS" --ks-key-alias "$KEY_ALIAS" --out "$OUT_APK" build_cronet/out/aligned.apk
java -jar "$BTDIR/lib/apksigner.jar" verify --print-certs "$OUT_APK" | head -4
ls -la "$OUT_APK"
