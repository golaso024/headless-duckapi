#!/bin/bash
# Готовит тулчейн для сборки:
#   android-14/          — build-tools r34 (aapt2, d8, apksigner, zipalign)
#   android-34-ext11/    — платформа android.jar
#   ndk/android-ndk-r27c — NDK r27c (clang для libduckjs.so)
# Первые два распаковываются из toolchain/*.zip (лежат в архиве, offline).
# NDK, если его нет, скачивается с dl.google.com (~664 МБ) либо берётся
# из локального файла: NDK_ZIP=/путь/android-ndk-r27c-linux.zip bash scripts/setup-toolchain.sh
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
NDK_URL="https://dl.google.com/android/repository/android-ndk-r27c-linux.zip"
NDK_BIN=ndk/android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/bin/clang

if [ ! -d android-14 ]; then
  if [ -f toolchain/bt34.zip ]; then
    echo "== распаковка build-tools r34 (появятся в каталоге android-14)"
    unzip -q -o toolchain/bt34.zip -d .
  else
    echo "нет android-14 и нет toolchain/bt34.zip — скачай build-tools r34 и положи в toolchain/"
    exit 1
  fi
fi

if [ ! -d android-34-ext11 ]; then
  if [ -f toolchain/plat34.zip ]; then
    echo "== распаковка платформы android-34-ext11"
    unzip -q -o toolchain/plat34.zip -d .
  else
    echo "нет android-34-ext11 и нет toolchain/plat34.zip"
    exit 1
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
