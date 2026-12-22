#!/bin/bash
# Готовит тулчейн для сборки (работает с нуля на свежем клоне):
#   android-14/          — build-tools r34 (aapt2, d8, apksigner, zipalign)
#   android-34-ext11/    — платформа android.jar (API 34)
#   ndk/android-ndk-r27c — NDK r27c (clang для libduckjs.so)
#   quickjs-2026-06-04/  — минимальный набор исходников QuickJS (SHA-256 verified)
#   jars/                — okhttp-3.14.9, okio-1.17.6, jsr305-3.0.2 (SHA-256 verified)
# Если локальных архивов нет, всё скачивается напрямую (dl.google.com / bellard.org / repo1.maven.org).
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BT_URL="https://dl.google.com/android/repository/build-tools_r34-linux.zip"
PLAT_URL="https://dl.google.com/android/repository/platform-34-ext11_r01.zip"
NDK_URL="https://dl.google.com/android/repository/android-ndk-r27c-linux.zip"
NDK_BIN=ndk/android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/bin/clang

QJ_VER="2026-06-04"
QJ_DIR="quickjs-${QJ_VER}"
QJ_URL="https://bellard.org/quickjs/quickjs-${QJ_VER}.tar.xz"
QJ_SHA256="b376e839b322978313d929fd20663b11ba58b75df5a46c126dd19ea2fa70ad2a"
QJ_FILES=(
  quickjs.c quickjs.h quickjs-atom.h quickjs-opcode.h
  dtoa.c dtoa.h
  cutils.c cutils.h list.h
  libregexp.c libregexp.h libregexp-opcode.h
  libunicode.c libunicode.h libunicode-table.h
  LICENSE VERSION
)

if [ ! -d android-14 ]; then
  if [ -f toolchain/bt34.zip ]; then
    echo "== распаковка build-tools r34 из toolchain/bt34.zip"
    unzip -q -o toolchain/bt34.zip -d .
  else
    echo "== скачивание build-tools r34 с dl.google.com"
    curl -L --fail -o bt34.zip "$BT_URL"
    rm -rf _tmp_bt && mkdir -p _tmp_bt
    unzip -q -o bt34.zip -d _tmp_bt
    rm -f bt34.zip
    if [ -d _tmp_bt/android-14 ]; then
      mv _tmp_bt/android-14 ./android-14
    else
      mv _tmp_bt/* ./android-14
    fi
    rm -rf _tmp_bt
  fi
fi

if [ ! -d android-34-ext11 ]; then
  if [ -f toolchain/plat34.zip ]; then
    echo "== распаковка платформы android-34-ext11 из toolchain/plat34.zip"
    unzip -q -o toolchain/plat34.zip -d .
  else
    echo "== скачивание android-34-ext11 с dl.google.com"
    curl -L --fail -o plat34.zip "$PLAT_URL"
    rm -rf _tmp_plat && mkdir -p _tmp_plat
    unzip -q -o plat34.zip -d _tmp_plat
    rm -f plat34.zip
    if [ -d _tmp_plat/android-34-ext11 ]; then
      mv _tmp_plat/android-34-ext11 ./android-34-ext11
    else
      mv _tmp_plat/* ./android-34-ext11
    fi
    rm -rf _tmp_plat
  fi
fi

if [ ! -x "$NDK_BIN" ]; then
  if [ -n "$NDK_ZIP" ] && [ -f "$NDK_ZIP" ]; then
    echo "== распаковка NDK из $NDK_ZIP"
    mkdir -p ndk && unzip -q -o "$NDK_ZIP" -d ndk && rm -f "$NDK_ZIP"
  else
    echo "== скачивание NDK r27c (~664 МБ) с dl.google.com"
    mkdir -p ndk
    curl -L --fail -o ndk.zip "$NDK_URL"
    unzip -q -o ndk.zip -d ndk
    rm -f ndk.zip
  fi
fi

if [ ! -f "$QJ_DIR/quickjs.c" ] || [ ! -f "$QJ_DIR/dtoa.c" ]; then
  TMP_TAR=""
  if [ -n "$QJ_TAR" ] && [ -f "$QJ_TAR" ]; then
    echo "== распаковка QuickJS ${QJ_VER} из $QJ_TAR"
    TAR_PATH="$QJ_TAR"
  else
    echo "== скачивание QuickJS ${QJ_VER} с bellard.org"
    TMP_TAR="_tmp_quickjs.tar.xz"
    curl -L --fail -o "$TMP_TAR" "$QJ_URL"
    TAR_PATH="$TMP_TAR"
  fi
  echo "${QJ_SHA256}  ${TAR_PATH}" | sha256sum -c -
  rm -rf "$QJ_DIR"
  EXTRACT_PATHS=()
  for f in "${QJ_FILES[@]}"; do
    EXTRACT_PATHS+=("${QJ_DIR}/${f}")
  done
  tar -xJf "$TAR_PATH" "${EXTRACT_PATHS[@]}"
  [ -n "$TMP_TAR" ] && rm -f "$TMP_TAR"
fi

mkdir -p jars
fetch_jar() {
  local name="$1" url="$2" sha="$3"
  if [ ! -f "jars/${name}" ]; then
    echo "== скачивание jars/${name} с repo1.maven.org"
    curl -L --fail -o "jars/${name}.tmp" "$url"
    echo "${sha}  jars/${name}.tmp" | sha256sum -c -
    mv "jars/${name}.tmp" "jars/${name}"
  fi
}

fetch_jar "okhttp-3.14.9.jar" \
  "https://repo1.maven.org/maven2/com/squareup/okhttp3/okhttp/3.14.9/okhttp-3.14.9.jar" \
  "2570fab55515cbf881d7a4ceef49fc515490bc027057e666776a2832465aeca0"
fetch_jar "okio-1.17.6.jar" \
  "https://repo1.maven.org/maven2/com/squareup/okio/okio/1.17.6/okio-1.17.6.jar" \
  "8e88b055523cc80613dfb844d598740e10ada62f4bd98304cdd140c5854cc3b6"
fetch_jar "jsr305-3.0.2.jar" \
  "https://repo1.maven.org/maven2/com/google/code/findbugs/jsr305/3.0.2/jsr305-3.0.2.jar" \
  "766ad2a0783f2687962c8ad74ceecc38a28b9f72a2d085ee438b7813e928d0c7"

echo "== проверка"
ls android-14/aapt2
ls android-34-ext11/android.jar
ls "$NDK_BIN"
ls "$QJ_DIR/quickjs.c" "$QJ_DIR/dtoa.c"
ls jars/okhttp-3.14.9.jar jars/okio-1.17.6.jar jars/jsr305-3.0.2.jar
echo "Тулчейн готов. Дальше: bash scripts/build_duckjs.sh && bash scripts/build_duckwatch.sh"
