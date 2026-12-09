#!/bin/sh
set -eu
test "${CI:-}" = true || { echo 'Native builds are CI-only' >&2; exit 1; }
# Use Clang for faster, lower-memory TDLib builds while keeping Alpine's
# build-base (libstdc++, libgcc, musl, binutils) so runtime licensing stays unchanged.
apk add --no-cache build-base clang linux-headers cmake ninja gperf openssl-dev openssl-libs-static zlib-dev zlib-static
# TDLib creates threads with default attributes; musl defaults to 128 KiB stacks.
# Static musl takes the default from PT_GNU_STACK (capped at 8 MiB), so match
# glibc's usual 8 MiB.
thread_stack=8388608
cmake -S upstream -B /tmp/bot-api-build -G Ninja \
  -DCMAKE_C_COMPILER=clang \
  -DCMAKE_CXX_COMPILER=clang++ \
  -DCMAKE_BUILD_TYPE=Release -DOPENSSL_USE_STATIC_LIBS=TRUE \
  -DZLIB_USE_STATIC_LIBS=ON \
  "-DCMAKE_EXE_LINKER_FLAGS=-static -Wl,-z,stack-size=$thread_stack"
cpus=$(nproc)
mem_kib=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
# Budget ~2.5 GiB per Clang job as an OOM-avoidance heuristic; on 24 GB / 8 vCPU
# ARM64 runners this allows all 8 cores.
mem_jobs=$((mem_kib / 2621440))
jobs=$cpus
if [ "$mem_jobs" -lt "$jobs" ]; then
  jobs=$mem_jobs
fi
if [ "$jobs" -lt 1 ]; then
  jobs=1
fi
echo "Building with $jobs parallel jobs ($cpus CPUs, $((mem_kib / 1024)) MiB RAM)"
cmake --build /tmp/bot-api-build --target telegram-bot-api --parallel "$jobs"
if [ -r /sys/fs/cgroup/memory.peak ]; then
  peak_bytes=$(cat /sys/fs/cgroup/memory.peak)
  case "$peak_bytes" in
    *[!0-9]*|'') ;;
    *) echo "Peak container memory: $((peak_bytes / 1048576)) MiB" ;;
  esac
fi
mkdir -p dist
apk info -v > dist/build-environment.txt
cp /tmp/bot-api-build/telegram-bot-api dist/telegram-bot-api
strip dist/telegram-bot-api
if ldd dist/telegram-bot-api 2>&1 | grep -q '=>'; then
  echo 'Expected a fully static Linux binary' >&2
  exit 1
fi
program_headers=$(readelf -lW dist/telegram-bot-api)
if printf '%s\n' "$program_headers" | grep -qE '^[[:space:]]*INTERP[[:space:]]'; then
  printf '%s\n' "$program_headers" | grep -E '^[[:space:]]*INTERP[[:space:]]' >&2
  echo 'Expected a static Linux binary without PT_INTERP' >&2
  exit 1
fi
if ! printf '%s\n' "$program_headers" | grep GNU_STACK | grep -q "$(printf '0x%06x' "$thread_stack")"; then
  printf '%s\n' "$program_headers" | grep GNU_STACK >&2
  echo 'Expected an 8 MiB default thread stack in PT_GNU_STACK' >&2
  exit 1
fi
