#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Build the motor simulation for the browser (src/motor/wasm/): Kiln OS's
# step glue simulation, SimpleFOC (as Kiln fetches and patches it) and the
# hybrid stepper model, with Emscripten.
#
# usage: KILN=<Kiln OS checkout> motor/build.sh
#   needs emcc (Emscripten 4.x) on PATH, and SimpleFOC fetched in the
#   checkout (KILN/tools/test_creator5_simplefoc.sh --fetch-only).
#   The Creator 5 board's 22.08 V winding limit (SG_VLIMIT_MV=22080).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KILN=${KILN:?set KILN to a Kiln OS checkout}
MOTOR=$KILN/klipper/creator5/motor
SF=${SIMPLEFOC_SRC:-$KILN/firmware/builds/simplefoc}
FOC=$SF/Arduino-FOC/src
DRV=$SF/Arduino-FOC-drivers/src
OUT=$HERE/../src/motor/wasm
mkdir -p "$OUT"
FOC_SRC="$FOC/common/base_classes/FOCMotor.cpp $FOC/common/base_classes/CurrentSense.cpp
 $FOC/common/base_classes/Sensor.cpp $FOC/common/foc_utils.cpp $FOC/common/lowpass_filter.cpp
 $FOC/common/pid.cpp $FOC/common/time_utils.cpp $FOC/communication/SimpleFOCDebug.cpp
 $FOC/StepperMotor.cpp $FOC/drivers/StepperDriver4PWM.cpp $FOC/current_sense/GenericCurrentSense.cpp
 $FOC/sensors/GenericSensor.cpp $DRV/encoders/MXLEMMING_observer/MXLEMMINGObserverSensor.cpp
 $MOTOR/shim/arduino_shim.cpp"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
emcc -O2 -std=gnu11 -DSG_VLIMIT_MV=22080 -c "$MOTOR/stepglue/stepglue.c" -o "$TMP/stepglue.o"
# shellcheck disable=SC2086
em++ -O2 -std=c++17 -fno-exceptions -fno-rtti -DSG_VLIMIT_MV=22080 \
    -I"$MOTOR/shim" -I"$FOC" -I"$DRV" -I"$MOTOR/stepglue" -I"$MOTOR/sim" \
    "$HERE/motor_wasm.cpp" "$MOTOR/sim/hybrid_stepper.cpp" "$MOTOR/stepglue/stepglue_foc.cpp" \
    $FOC_SRC "$TMP/stepglue.o" \
    -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createMotorSim -sENVIRONMENT=web,worker \
    -sALLOW_MEMORY_GROWTH -sFORCE_FILESYSTEM \
    -sEXPORTED_FUNCTIONS=_mw_alloc,_mw_free,_mw_run,_mw_result,_malloc,_free \
    -sEXPORTED_RUNTIME_METHODS=FS,HEAPF64 \
    -o "$OUT/motor.mjs"
{
    echo "Built from Kiln OS $(git -C "$KILN" rev-parse --short HEAD) ($(git -C "$KILN" log -1 --format=%cs)),"
    echo "SimpleFOC: Arduino-FOC $(git -C "$SF/Arduino-FOC" rev-parse --short HEAD 2>/dev/null || echo '?'),"
    echo "Arduino-FOC-drivers $(git -C "$SF/Arduino-FOC-drivers" rev-parse --short HEAD 2>/dev/null || echo '?'), emcc $(emcc --version | head -1 | sed 's/.*) //')"
} > "$OUT/BUILD.txt"
ls -la "$OUT"
