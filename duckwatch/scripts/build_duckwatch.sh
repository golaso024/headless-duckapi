#!/bin/bash
# Build DuckWatch.apk without Gradle: aapt2 + javac + d8 + zipalign + apksigner
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BTDIR="${BTDIR:-android-14}"
AJ="${AJ:-android-34-ext11/android.jar}"
JAVAC="${JAVAC:-javac}"
DUCKAI_SRC="${DUCKAI_JS:-../bot/lib/duckai.js}"
OUT_APK="${OUT_APK:-out/DuckWatch.apk}"

if [ ! -f "$DUCKAI_SRC" ]; then
  echo "ERROR: duckai.js not found at '$DUCKAI_SRC' (set DUCKAI_JS=/path/to/duckai.js)" >&2
  exit 1
fi

rm -rf build/classes build/dex build/out build/assets
mkdir -p build/classes build/dex build/out build/assets "$(dirname "$OUT_APK")"

echo "== 0. stage duckai.js ($DUCKAI_SRC)"
cp "$DUCKAI_SRC" build/assets/duckai.js

echo "== 1. compile java ($JAVAC)"
OKCP="jars/okhttp-3.14.9.jar:jars/okio-1.17.6.jar:jars/jsr305-3.0.2.jar"
"$JAVAC" -Xlint:-options -nowarn -source 1.8 -target 1.8 -encoding UTF-8 \
  -cp "$AJ:$OKCP" -d build/classes src/com/golaso/duckwatch/*.java

echo "== 2. dex (d8)"
java -cp "$BTDIR/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 \
  --lib "$AJ" --output build/dex $(find build/classes -name '*.class') \
  jars/okhttp-3.14.9.jar jars/okio-1.17.6.jar jars/jsr305-3.0.2.jar

echo "== 3. compile & link resources (aapt2)"
"$BTDIR/aapt2" compile --dir res -o build/out/res.zip
"$BTDIR/aapt2" link -o build/out/base.apk -I "$AJ" \
  --manifest AndroidManifest.xml -A build/assets -R build/out/res.zip \
  --min-sdk-version 26 --target-sdk-version 28

echo "== 4. add classes.dex + native libs"
zip -q -j build/out/base.apk build/dex/classes.dex
zip -q build/out/base.apk lib/arm64-v8a/libduckjs.so lib/armeabi-v7a/libduckjs.so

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
"$BTDIR/zipalign" -f 4 build/out/base.apk build/out/aligned.apk
java -jar "$BTDIR/lib/apksigner.jar" sign --ks "$KS_FILE" --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KEY_PASS" --ks-key-alias "$KEY_ALIAS" --out "$OUT_APK" build/out/aligned.apk
java -jar "$BTDIR/lib/apksigner.jar" verify --print-certs "$OUT_APK" | head -4
ls -la "$OUT_APK"
