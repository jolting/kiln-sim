#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Klipper's MCU code in WebAssembly (src/mcu/wasm/): Klipper's sources with
# this repo's board layer (mcu/board/: a virtual clock, serial queues, pin
# events) in place of the simulator target's stubs.
#
# usage: [KLIPPER=<Klipper checkout>] mcu/build.sh
#   Default: the Klipper tree of a Kiln OS checkout (its build worktree,
#   with Kiln's patches); never written to: the build links its tracked
#   files into build/mcu/tree. Needs gcc (Klipper's own build makes the
#   command tables and the data dictionary) and emcc (Emscripten 4.x).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KLIPPER=${KLIPPER:-$HOME/workspace/kiln-c5-integration3/firmware/builds/klipper-mainline}
W=$HERE/../build/mcu
DEST=$HERE/../src/mcu/wasm
rm -rf "$W"
mkdir -p "$W/tree" "$DEST"
(cd "$KLIPPER" && git ls-files) | while read -r f; do
    mkdir -p "$W/tree/$(dirname "$f")"
    ln -s "$KLIPPER/$f" "$W/tree/$f"
done
for f in main.c timer.c serial.c gpio.c wasm_board.h; do
    rm -f "$W/tree/src/simulator/$f"
    cp "$HERE/board/$f" "$W/tree/src/simulator/$f"
done
echo "CONFIG_MACH_SIMU=y" > "$W/.config"
make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" olddefconfig >/dev/null
make -s -C "$W/tree" KCONFIG_CONFIG="$W/.config" OUT="$W/native/" -j8 >/dev/null
test -f "$W/native/compile_time_request.c" -a -f "$W/native/klipper.dict"

# The same sources, with emcc
CFLAGS="-std=gnu11 -O2 -Wall -Wno-unused-function -ffunction-sections -fdata-sections
 -fno-delete-null-pointer-checks -I$W/native/ -I$W/tree/src -I$W/native/board-generic/"
mkdir -p "$W/wasm"
objs=()
while read -r o; do
    rel=${o#"$W/native/"}
    src=$W/tree/${rel%.o}.c
    obj=$W/wasm/$(echo "$rel" | tr / _)
    # shellcheck disable=SC2086
    emcc $CFLAGS -c "$src" -o "$obj"
    objs+=("$obj")
done < <(find "$W/native/src" -name '*.o' | sort)
# shellcheck disable=SC2086
emcc $CFLAGS -c "$W/native/compile_time_request.c" -o "$W/wasm/ctr.o"
emcc -O2 "${objs[@]}" "$W/wasm/ctr.o" \
    -sASYNCIFY -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createKlipperMcu \
    -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=262144 \
    -sEXPORTED_FUNCTIONS=_wasm_main,_wasm_grant,_wasm_now,_wasm_rx,_wasm_tx,_wasm_events,_wasm_events_lost,_wasm_set_input,_wasm_set_adc,_malloc,_free \
    -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF64,ccall \
    -o "$DEST/klipper_mcu.mjs"
cp "$W/native/klipper.dict" "$DEST/klipper.dict"
{
    echo "Klipper $(git -C "$KLIPPER" describe --always --tags 2>/dev/null) ($(git -C "$KLIPPER" log -1 --format=%cs)),"
    echo "simulator target with mcu/board/, $(grep -c . "$W/native/compile_time_request.c") lines of tables, emcc $(emcc --version | head -1 | sed 's/.*) //')"
} > "$DEST/BUILD.txt"
ls -la "$DEST"
