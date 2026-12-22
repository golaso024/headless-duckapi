#!/bin/bash
# Сборка duckjs: CLI (Linux, libcurl h2) и libduckjs.so (arm64 + armv7, JNI).
# Запуск из корня проекта: bash scripts/build_duckjs.sh
# Требуется: gcc + libcurl-dev (для CLI), NDK r27c + quickjs-2026-06-04 (см. setup-toolchain.sh)
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
QJ=quickjs-2026-06-04
QS="$QJ/quickjs.c $QJ/dtoa.c $QJ/libregexp.c $QJ/libunicode.c $QJ/cutils.c"
QV='"2026-06-04"'
NDKBIN=ndk/android-ndk-r27c/toolchains/llvm/prebuilt/linux-x86_64/bin

mkdir -p out lib/arm64-v8a lib/armeabi-v7a

echo "== CLI (linux, curl h2)"
gcc -O2 -fwrapv -DBUILD_CLI -DCONFIG_VERSION=$QV -D_GNU_SOURCE -I$QJ duckjs.c $QS \
  -o out/duckjs_cli -lm -ldl -lpthread -lcurl

echo "== JNI arm64-v8a"
# max-page-size=16384: телефонам с 16-КБ страницами (Android 15+) 4-КБ ELF не грузится
$NDKBIN/aarch64-linux-android26-clang -O2 -fwrapv -shared -fPIC -DBUILD_JNI -DCONFIG_VERSION=$QV -I$QJ \
  -Wl,-z,max-page-size=16384 duckjs.c $QS -o lib/arm64-v8a/libduckjs.so -lm
$NDKBIN/llvm-strip --strip-unneeded lib/arm64-v8a/libduckjs.so

echo "== JNI armeabi-v7a"
$NDKBIN/armv7a-linux-androideabi26-clang -O2 -fwrapv -shared -fPIC -DBUILD_JNI -DCONFIG_VERSION=$QV -I$QJ -mfloat-abi=softfp -mfpu=neon \
  -Wl,-z,max-page-size=16384 duckjs.c $QS -o lib/armeabi-v7a/libduckjs.so -lm
$NDKBIN/llvm-strip --strip-unneeded lib/armeabi-v7a/libduckjs.so

echo "Готово:"
ls -la out/duckjs_cli lib/arm64-v8a/libduckjs.so lib/armeabi-v7a/libduckjs.so
