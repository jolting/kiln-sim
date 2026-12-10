#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Build QEMU (arm-softmmu, with the Kiln machines) for the browser, and put
# it where the page loads it (public/qemu/).
#
# usage: qemu/wasm/build.sh <QEMU v11.1.4 checkout>
#
# The checkout gets the wasm64 TCG backend (0001-*.patch here), the Kiln
# machines and patches (qemu/setup.sh), and a build-wasm/ directory. The
# build runs in QEMU's emsdk cross image (emsdk-wasm64-cross.docker).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/../.." && pwd)
Q=$(cd "${1:?QEMU v11.1.4 checkout}" && pwd)
IMAGE=kiln-qemu-wasm64-cross:4.0.23

# each patch applied leaves a stamp (a later patch can change lines an
# earlier one added, so "does it reverse?" can't tell for every patch)
mkdir -p "$Q/.kiln-patches"
for p in "$HERE"/0*.patch; do
    stamp="$Q/.kiln-patches/$(basename "$p")"
    [ -e "$stamp" ] && continue
    if ! patch -d "$Q" -p1 --dry-run -R -s -f < "$p" >/dev/null 2>&1; then
        patch -d "$Q" -p1 -s < "$p"
    fi
    touch "$stamp"
done
"$SIM/qemu/setup.sh" "$Q"

docker image inspect "$IMAGE" >/dev/null 2>&1 ||
    docker build -t "$IMAGE" -f "$HERE/emsdk-wasm64-cross.docker" "$HERE"

mkdir -p "$Q/build-wasm"
# the tree must be at /qemu: configs/meson/emscripten.txt reads the vCPU
# thread's Asyncify exclusions from /qemu/tcg/wasm64/ (0002-*.patch)
docker run --rm -u "$(id -u):$(id -g)" -v "$Q:/qemu" -w /qemu/build-wasm -e JOBS="${JOBS:-16}" "$IMAGE" bash -c '
    set -e
    export HOME=/tmp
    [ -f build.ninja ] || emconfigure ../configure --static --cpu=wasm64 \
        --target-list=arm-softmmu --disable-tools --disable-docs \
        --disable-pixman --disable-sdl --disable-gtk --disable-vnc \
        --disable-slirp --disable-werror
    ninja -j${JOBS:-16} qemu-system-arm.js'

mkdir -p "$SIM/public/qemu"
cp "$Q/build-wasm/qemu-system-arm.js" "$Q/build-wasm/qemu-system-arm.wasm" "$SIM/public/qemu/"
echo "public/qemu/ updated"
