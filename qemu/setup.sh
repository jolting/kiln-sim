#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Add the Kiln machines (qemu/hw/arm/) to a QEMU tree.
# usage: qemu/setup.sh <QEMU checkout>   (tested with v11.1.4)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
Q=${1:?QEMU checkout}
cp "$HERE"/hw/arm/kiln_*.c "$HERE"/hw/arm/kiln_*.h "$Q/hw/arm/"
grep -q KILN_C5_MAINBOARD "$Q/hw/arm/Kconfig" || cat >> "$Q/hw/arm/Kconfig" <<'K'

config KILN_C5_MAINBOARD
    bool
    default y
    depends on TCG && ARM
    select ARM_V7M
K
# the machines and what they share (an earlier setup listed one file)
sed -i "/CONFIG_KILN_C5_MAINBOARD/d" "$Q/hw/arm/meson.build"
sed -i "/CONFIG_OLIMEX_STM32_H405/a arm_common_ss.add(when: 'CONFIG_KILN_C5_MAINBOARD', if_true: files('kiln_c5_mainboard.c', 'kiln_n32g455.c', 'kiln_common.c'))" "$Q/hw/arm/meson.build"
# each patch applied leaves a stamp (a later patch can change lines an
# earlier one added, so "does it reverse?" can't tell for every patch)
mkdir -p "$Q/.kiln-patches"
for p in "$HERE"/patches/*.patch; do
    stamp="$Q/.kiln-patches/$(basename "$p")"
    [ -e "$stamp" ] && continue
    if ! patch -d "$Q" -p1 --dry-run -R -s -f < "$p" >/dev/null 2>&1; then
        patch -d "$Q" -p1 -s < "$p"
    fi
    touch "$stamp"
done
echo "Kiln machines added to $Q"
