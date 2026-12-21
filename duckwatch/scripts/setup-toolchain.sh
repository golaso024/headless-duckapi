#!/bin/bash
# Готовит тулчейн для сборки (работает с нуля на свежем клоне):
#   android-14/          — build-tools r34 (aapt2, d8, apksigner, zipalign)
#   android-34-ext11/    — платформа android.jar (API 34)
#   ndk/android-ndk-r27c — NDK r27c (clang для libduckjs.so)
# Если локальных toolchain/*.zip нет, всё скачивается напрямую с dl.google.com.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BT_URL="https://dl.google.com/android/repository/build-tools_r34-linux.zip"
PLAT_URL="https://dl.google.com/android/repository/platform-34-ext11_r01.zip"
NDK_URL="https://dl.google.com/android/repository/android-ndk-r27c-linux.zip"
NDK_BIN=ndk/android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/bin/clang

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

echo "== проверка"
ls android-14/aapt2
ls android-34-ext11/android.jar
ls "$NDK_BIN"
echo "Тулчейн готов. Дальше: bash scripts/build_duckjs.sh && bash scripts/build_duckwatch.sh"
