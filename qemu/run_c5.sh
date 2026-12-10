#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Run a Creator 5 main board image (the exact .bin Kiln OS flashes) on the
# kiln-c5-mainboard machine; prints the pseudo-terminal klippy's [mcu]
# serial goes to.
# usage: qemu/run_c5.sh <mainboard.bin> [QEMU build dir]
#   ICOUNT: QEMU's -icount; default shift=auto,sleep=on (near wall time,
#   for a stock klippy). With klippy on the chip's clock (KILN_VCLOCK=
#   <file> here and for build/klippy/'s klippy): shift=0,align=off,sleep=on
set -euo pipefail
IMG=${1:?image}
Q=${2:-$HOME/workspace/qemu-kiln/build}
exec "$Q/qemu-system-arm" -M kiln-c5-mainboard -icount "${ICOUNT:-shift=auto,sleep=on}" \
    -kernel "$IMG" -display none -monitor none -serial pty \
    -d unimp,guest_errors -D "${QEMU_LOG:-/tmp/kiln-c5-qemu.log}"
