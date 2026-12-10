#!/bin/bash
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
rm -f "$SIM/public/klippy/klippy.zip"
(cd "$T" && zip -qr "$SIM/public/klippy/klippy.zip" .)
ls -la "$SIM/public/klippy" "$SIM/public/pyodide" | head -20
