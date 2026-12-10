#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Put lockstep klippy's files where the page loads them (public/, git-
# ignored): Pyodide (public/pyodide/), klippy's tree with the glue and the
# configs as one zip, and chelper built for Pyodide (public/klippy/).
#
# usage: py/stage.sh [<klippy dir>]   (default build/klippy/klippy, made by
#                                      qemu/klippy_tree.sh)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SIM=$(cd "$HERE/.." && pwd)
KLIPPY=$(cd "${1:-$SIM/build/klippy/klippy}" && pwd)
mkdir -p "$SIM/public/pyodide" "$SIM/public/klippy"
cp "$SIM"/node_modules/pyodide/{pyodide.mjs,pyodide.asm.mjs,pyodide.asm.wasm,python_stdlib.zip,pyodide-lock.json} \
   "$SIM"/node_modules/pyodide/*.whl "$SIM/public/pyodide/"
"$HERE/build_chelper.sh" "$KLIPPY"
# the zip unpacks at / : klippy/..., home/pyodide/*.py, config/*.cfg
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/klippy" "$T/home/pyodide" "$T/config"
(cd "$KLIPPY" && find . -name __pycache__ -prune -o \( -name '*.py' -o -name '*.cfg' \) -print | cpio -pdm --quiet "$T/klippy")
cp "$SIM/public/klippy/c_helper.so" "$T/klippy/chelper/"
cp "$HERE/greenlet.py" "$HERE/kiln_lockstep.py" "$T/home/pyodide/"
cp "$HERE"/config/*.cfg "$T/config/"
# Kiln OS's own Creator 5 config (config/c5-kiln.cfg, config/kiln/)
python3 "$HERE/kiln_c5_config.py" "${KILN:-$HOME/workspace/kiln-c5-integration3}" "$T/config"
rm -f "$SIM/public/klippy/klippy.zip"
(cd "$T" && zip -qr "$SIM/public/klippy/klippy.zip" .)
# The firmware images the page boots (public/fw/), from Kiln OS's build:
# the main board's .bin as flashed, the N32 boards' .hex as flash images
# (the application at 0x10000, after stock's boot loader)
FW=${KILN_FW:-$(ls -d "$HOME"/workspace/kiln-c5-integration3/firmware/builds/creator5/v* | sort -V | tail -1)}
mkdir -p "$SIM/public/fw"
cp "$FW/mainboard.bin" "$FW/mainboard-stageb.bin" "$SIM/public/fw/"
for b in heaterboard eboard; do
    python3 - "$FW/$b.hex" "$SIM/public/fw/$b.bin" <<'PY'
import sys
data, base = {}, 0
for line in open(sys.argv[1]):
    rec = bytes.fromhex(line.strip()[1:])
    n, addr, kind, body = rec[0], int.from_bytes(rec[1:3], "big"), rec[3], rec[4:4 + rec[0]]
    if kind == 0:
        for i, b in enumerate(body):
            data[base + addr + i] = b
    elif kind == 4:
        base = int.from_bytes(body, "big") << 16
lo, hi = 0x08000000, max(data) + 1
img = bytearray(b"\xff" * (hi - lo))
for a, b in data.items():
    img[a - lo] = b
open(sys.argv[2], "wb").write(img)
PY
done
echo "firmware from $FW"
ls -la "$SIM/public/klippy" "$SIM/public/pyodide" "$SIM/public/fw" | head -30
