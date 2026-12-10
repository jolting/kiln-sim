#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Add the Kiln machines (qemu/hw/arm/) to a QEMU tree.
# usage: qemu/setup.sh <QEMU checkout>   (tested with v11.1.4)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
Q=${1:?QEMU checkout}
cp "$HERE/hw/arm/kiln_c5_mainboard.c" "$Q/hw/arm/"
grep -q KILN_C5_MAINBOARD "$Q/hw/arm/Kconfig" || cat >> "$Q/hw/arm/Kconfig" <<'K'

config KILN_C5_MAINBOARD
    bool
    default y
    depends on TCG && ARM
    select ARM_V7M
K
grep -q kiln_c5_mainboard "$Q/hw/arm/meson.build" || \
    sed -i "/CONFIG_OLIMEX_STM32_H405/a arm_common_ss.add(when: 'CONFIG_KILN_C5_MAINBOARD', if_true: files('kiln_c5_mainboard.c'))" "$Q/hw/arm/meson.build"
for p in "$HERE"/patches/*.patch; do
    if patch -d "$Q" -p1 --dry-run -R -s -f < "$p" >/dev/null 2>&1; then
        continue # applied already
    fi
    patch -d "$Q" -p1 -s < "$p"
done
echo "Kiln machines added to $Q"
