#!/bin/bash
# Build DuckWatch.apk without Gradle: aapt2 + ecj + d8 + zipalign + apksigner
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BTDIR="${BTDIR:-android-14}"
AJ="${AJ:-android-34-ext11/android.jar}"
OUT_APK="${OUT_APK:-out/DuckWatch.apk}"

rm -rf build/classes build/dex build/out
mkdir -p build/classes build/dex build/out "$(dirname "$OUT_APK")"

echo "== 1. compile java"
OKCP="jars/okhttp-3.14.9.jar:jars/okio-1.17.5.jar:jars/jsr305-3.0.2.jar"
java -jar jars/ecj.jar -nowarn -source 1.8 -target 1.8 -encoding UTF-8 \
  -cp "$AJ:$OKCP" -d build/classes src/com/golaso/duckwatch/*.java

echo "== 2. dex (d8)"
java -cp "$BTDIR/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 \
  --lib "$AJ" --output build/dex $(find build/classes -name '*.class') \
  jars/okhttp-3.14.9.jar jars/okio-1.17.5.jar jars/jsr305-3.0.2.jar

echo "== 3. compile & link resources (aapt2)"
"$BTDIR/aapt2" compile --dir res -o build/out/res.zip
"$BTDIR/aapt2" link -o build/out/base.apk -I "$AJ" \
  --manifest AndroidManifest.xml -A assets -R build/out/res.zip \
  --min-sdk-version 26 --target-sdk-version 28

echo "== 4. add classes.dex + native libs"
zip -q -j build/out/base.apk build/dex/classes.dex
zip -q build/out/base.apk lib/arm64-v8a/libduckjs.so lib/armeabi-v7a/libduckjs.so

echo "== 5. align + sign"
if [ ! -f duck.keystore ]; then
  keytool -genkeypair -v -keystore duck.keystore -alias duck -storepass android \
    -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=DuckWatch, O=golaso" >/dev/null 2>&1
fi
"$BTDIR/zipalign" -f 4 build/out/base.apk build/out/aligned.apk
java -jar "$BTDIR/lib/apksigner.jar" sign --ks duck.keystore --ks-pass pass:android \
  --ks-key-alias duck --out "$OUT_APK" build/out/aligned.apk
java -jar "$BTDIR/lib/apksigner.jar" verify --print-certs "$OUT_APK" | head -4
ls -la "$OUT_APK"
