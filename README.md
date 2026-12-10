# Kiln printer simulator

A printer you can run in the browser: a 3D view of a Flashforge Creator 5
Pro or AD5X running Kiln OS, and its touchscreen next to it. Print the
sample files or drop your own G-code on the page.

```sh
npm install
npm run dev      # http://localhost:5173
npm test         # the engine's tests
npm run build    # static site in dist/
```

`?printer=ad5x` or `?printer=creator5pro` and `?speed=20` set the printer
and the simulation speed at load; the touchscreen's Settings change both.

## What is simulated

- **Motion** (`src/sim/planner.ts`): Klipper's model. Trapezoid moves,
  corner speed from `square_corner_velocity` (junction deviation and the
  centripetal limit, as `toolhead.py`'s `calc_junction`), a lookahead
  queue. The limits, homing and heater PIDs come from Kiln OS's configs
  (`src/sim/profiles.ts`).
- **G-code** (`src/sim/printer.ts`): moves, homing, G90/G91/G92, M82/M83,
  heaters with waits (M104/M109, M140/M190, `SET_HEATER_TEMPERATURE`,
  `TEMPERATURE_WAIT`), fan, M220/M221, `SET_VELOCITY_LIMIT`, M400, M84,
  M112 and `FIRMWARE_RESTART`, print start, pause, resume and cancel.
  Errors read as Klipper's ("Must home axis first", "Move out of range").
  One deviation: an unknown command is reported and skipped instead of
  stopping a print, because slicer files call macros this printer
  doesn't have. `PRINT_START`/`START_PRINT` and `PRINT_END`/`END_PRINT`
  are built in.
- **Heaters**: a first-order thermal model under Klipper's PID law.
  The thermal figures are plausible, not measured.
- **The interface** (`src/sim/moonraker.ts`): the status objects carry
  Klipper's names and fields (`toolhead`, `extruder`, `heater_bed`, `fan`,
  `print_stats`, `virtual_sdcard`, `webhooks`, `motion_report`,
  `gcode_move`); the methods carry Moonraker's names. The touchscreen
  talks only to this, so a WebSocket transport to a real Moonraker can
  take its place.

## The view and the screen

- `src/view/scene.ts`: three.js. A CoreXY frame with the bed moving in Z,
  the printed lines as one instanced mesh, the CoreXY motor pulleys
  turning by X+Y and X−Y, the nozzle and bed glowing with heat.
- `src/panel/`: the touchscreen, 800×480, laid out after HelixScreen
  (navigation rail, emergency stop, its Nord colors). It is a lookalike
  in HTML, not HelixScreen itself.
- The readout over the 3D view shows the CoreXY motors' turn and step
  rates and, on the Creator 5, the belt speed against Kiln's open-loop
  speed cap.

## The motor model

`src/motor/`: Kiln OS's step glue simulation (the glue, SimpleFOC and the
hybrid stepper model; `klipper/creator5/motor/sim` in Kiln OS), compiled
unmodified to WebAssembly by `motor/build.sh`, with the Creator 5 board's
22.08 V limit. The panel under the touchscreen runs it on the next 1.5 s
of one CoreXY motor's motion (A = X + Y, B = X − Y), with a lead-in from
rest and a lead-out to rest shaded on the charts, or on a test move (50 mm
at 150 mm/s, out and back: 13.2 / 55.3 µm rms / max error, 1.50 A peak,
the native simulation's figures within a micron). `src/motor/wasm/BUILD.txt`
names the Kiln OS commit it was built from. To rebuild:

```sh
source ~/.local/emsdk/emsdk_env.sh   # Emscripten 4.x
KILN=~/workspace/kiln-c5-integration3 motor/build.sh
```

## Klipper's MCU code in WebAssembly

`mcu/`: Klipper's firmware sources (by default the Klipper tree of a Kiln
OS checkout, with Kiln's patches) built for WebAssembly with this repo's
board layer (`mcu/board/`) in place of Klipper's simulator target stubs:

- a virtual clock, event driven: when nothing is due it jumps to the next
  timer, so every timer runs on its scheduled tick; reading the clock
  costs a sixteenth of a tick (busy waits end); it never runs past the
  time the host granted, and yields to JavaScript there (Asyncify);
- the serial port as byte queues the host fills and drains;
- STM32-style pin names (PA0-PK15); output changes come out as events
  with their clock, inputs and ADC readings are what the host sets.

`mcu/build.sh` links the Klipper tree's tracked files into `build/mcu/`,
lets Klipper's own native build make the command tables and the data
dictionary, then compiles the same sources with Emscripten
(`src/mcu/wasm/`).

Run it under a real klippy:

```sh
cd mcu/harness
STEP_DIR=PA0:PA1,PA3:PA4,PA6:PA7 MCU_STATS=/tmp/mcu.json python3 pty_bridge.py /tmp/kiln-sim-mcu &
python3 ../../build/mcu/tree/klippy/klippy.py test.cfg -a /tmp/kiln-sim-uds
```

First result: klippy identifies and configures it (126 commands, 1024
moves); X +50 then Y +50 mm on CoreXY gives motor A exactly 8000 steps
(100 mm of belt), motor B a net 0, Z +2 mm exactly 800; the firmware's
clock stays on wall time.

## The real firmware on an emulated chip (QEMU)

Closest to the hardware: the exact images Kiln OS flashes, on an emulated
GD32H757. `qemu/hw/arm/kiln_c5_mainboard.c` is a QEMU machine
(`kiln-c5-mainboard`, GPL-2.0-or-later like QEMU): QEMU's Cortex-M7 at
600 MHz, flash/ITCM/DTCM/AXI SRAM, a DWT cycle counter (Klipper's clock),
RCU and PMU ready bits, USART0 on a pseudo-terminal; every other
peripheral register reads back what was written and its first access is
logged (`-d unimp`), which says what to model next.
`qemu/patches/0001-armv7m_systick-reload-on-CVR-write.patch` fixes QEMU's
SysTick for Klipper's one-shot ("RVR = n; CVR = 0; RVR = 0"): the hardware
reloads on the next clock edge, before the RVR = 0 lands; QEMU deferred
the reload and stopped the timer.

```sh
git clone --depth 1 --branch v11.1.4 https://gitlab.com/qemu-project/qemu.git ~/workspace/qemu-kiln
qemu/setup.sh ~/workspace/qemu-kiln
cd ~/workspace/qemu-kiln && mkdir build && cd build
../configure --target-list=arm-softmmu --disable-docs --disable-tools --disable-pixman \
  --disable-sdl --disable-gtk --disable-vnc --disable-slirp --disable-werror
ninja qemu-system-arm
qemu/run_c5.sh <kiln>/firmware/builds/creator5/<version>/mainboard.bin
```

Also modeled: GPIO ports A-K (modes, outputs, inputs the host sets),
TIMER0-7 (counting on the emulated clock, update interrupts, PWM
registers reported), the free watchdog (a reset when it isn't fed, with
RCU_RSTSCK's flag; RAM keeps its contents over a reset, as on the chip).
With `-chardev socket,id=kiln,path=SOCK,server=on,wait=on` the machine
streams pin and timer events and takes input levels;
`qemu/kiln_board.py SOCK` is the host side.

So far: stage A's and stage B's images boot and identify to a real klippy
(gd32h757zg, 600 MHz); stage A configures, runs its timers (SET_PIN,
periodic stats) and stays up; SET_PIN on PB5 comes out as level events at
the scheduled times; at boot the motor pins become low outputs
(creator5_stage_off); the bench image's debug_test_hang ends in a free
watchdog reset, RCU_RSTSCK 0x0c000003 at power-on, 0x20000003 after it, as
read on the printer after its hangs.

Timing: the whole printer can run on the chip's time. With
`KILN_VCLOCK=<file>` the machine publishes its emulated clock in a shared
page, and `qemu/klippy_tree.sh` makes a klippy (`build/klippy/`) whose
`get_monotonic()` reads it: its reactor, serial queue and clock sync all
run on the emulated clock. With exact instruction counting
(`-icount shift=0,...`, one instruction per cycle of the 600 MHz core)
klippy measures the chip at 600.000 MHz with a 1 ms round trip.

Klipper's idle loop on the M7 spins (`cpsie i; nop; cpsid i`, no wfi,
which can stop the cycle counter).
`qemu/patches/0002-arm-m-profile-idle-Klipper-loop-to-next-event.patch`
recognizes that exact sequence: right after the `cpsie`, with no
interrupt pending, nothing can happen before the next timer event, so the
clock goes straight there, as through a wfi (`KILN_IDLE_WFI=0` turns it
off). The firmware can't tell: its clock (DWT) is the emulated clock.
Since emulated time then moves in jumps, the machine holds it to wall time
for a host on wall time: the idle helper calls the machine
(`arm_kiln_idle_pace`) before each jump, without QEMU's big lock, and it
sleeps until wall time gets there (sleeping in a timer callback without
the lock deadlocked QEMU's shutdown, so SIGINT hung). With
`KILN_FREE_RUN=1` it runs as fast as it can instead, for a host on the
emulated clock. Stage B's image, native: 1x real time on about a fifth of
one core, or about 25x real time free-running.
`qemu/patches/0003-icount-notify-only-AioContexts-with-a-timer-due.patch`
stops QEMU waking its main loop on every timer deadline under icount
(the vCPU thread runs those timers itself).

### In the browser

`qemu/wasm/build.sh <QEMU v11.1.4 checkout>` builds the same machine for
the browser (in QEMU's emsdk cross image, `emsdk-wasm64-cross.docker`)
and puts `qemu-system-arm.js`/`.wasm` (19 MB) in `public/qemu/`; copy a
firmware image to `public/fw/` and open `/emu.html` (`npm run dev`). The
build carries QEMU's proposed wasm64 TCG backend (Kohei Tokunaga's v4
series, not merged; `qemu/wasm/0001-*.patch` is it rebased onto v11.1.4),
which compiles hot code to wasm. QEMU runs on its own threads over shared
memory (the page is cross-origin isolated, `vite.config.ts`); the page
reads the machine's bridge (`KilnBridge` in the machine: the clock,
USART0's bytes both ways, the event records) with atomics. In Chromium:
stage B at 1.00x real time, or about 9x with "Run as fast as possible"
(the bridge's `KB_FREE_RUN` flag). `qemu/wasm/run_node.mjs` runs it under
Node.

### Klippy in the page, in lockstep

`/emu.html` with "Klippy in lockstep" runs the whole printer on the
board's clock: klippy itself (Kiln's tree, unmodified) under Pyodide,
with the emulated board. The machine's lockstep mode (`KB_LOCKSTEP`)
parks the board at an idle point once it reaches the host's limit, or
50 us after it sends bytes (the serial line's latency), and holds the
clock there; klippy's clock is the board's, so klippy does its work while
nothing moves, then lets the board run to its next timer
(`py/kiln_lockstep.py`: a reactor whose "sleep" is that run, klippy's
serialqueue without its thread, a pyserial stand-in). Klippy's C helper is
built for Pyodide (`py/build_chelper.sh`, Emscripten 5.0.3 like Pyodide
314; `py/chelper_wasm.c` adds a one-pass serialqueue step and the settable
clock). The page wires them up (`src/emu/kilnboard.js`: the bridge;
`src/emu/klippyhost.js`: `/dev/kiln`, the board's UART, and
`/dev/kiln-gcode`, klippy's G-code terminal, as Pyodide devices).
`py/stage.sh` puts Pyodide, klippy's tree and chelper in `public/`.

Stage A: klippy configures the board ("Configured MCU", 600.000 MHz, a
round trip of zero: the board stands still while klippy works), and
`SET_PIN PIN=chamber_light VALUE=1` typed in the page drives PB5 high on
the emulated chip. Real time, or about 12x with "Run as fast as possible"
(in lockstep the pace is klippy's: it waits before letting the board run
on). `spike/lockstep_klippy.mjs` runs the same under Node.

## Next

- Stage B in lockstep: the motors under klippy's moves, shown in the 3D
  view; the screen panel on klippy's objects.
- G-code reaches klippy at its next wake (up to a second of emulated time
  when idle): a page-side "attention" to park the board early.
- A WebSocket transport, so the screen can drive a real printer.

## License

Two licenses, by directory; each file says which in its header
(`SPDX-License-Identifier`).

- **Everything outside `qemu/`**: GNU GPL v3 or later (`LICENSE`): the
  page, the simulated printer, klippy's lockstep host (`py/`, with
  Klipper's klippy, GPLv3), the spikes. The committed WebAssembly builds
  come from GPLv3 sources: `src/mcu/wasm/` from Klipper, `src/motor/wasm/`
  from Kiln OS's step glue with SimpleFOC (MIT) compiled in; their
  `BUILD.txt` says which versions.
- **`qemu/`**: the emulated boards are QEMU machines, so this directory
  follows QEMU, which as a whole is GNU GPL v2 (`qemu/COPYING`):
  - our machines (`qemu/hw/arm/kiln_*`) and scripts: GPL v2 or later;
  - the patches (`qemu/patches/`, `qemu/wasm/0002-*`) change QEMU files
    and are under those files' licenses: GPL-2.0-or-later
    (`target/arm/ptw.c`, `m_helper.c`, `helper-defs.h`,
    `hw/timer/armv7m_systick.c`, `include/exec/icount.h`, the wasm
    backend's `tcg/wasm64.c`), LGPL-2.1-or-later (`accel/tcg/cputlb.c`,
    `cpu-exec.c`, `target/arm/tcg/translate.c`, `op_helper.c`,
    `target/arm/cpu.h`) or MIT (the icount and timer files in `accel/tcg/`
    and `util/`, the backend's `tcg-target.*`); files with no license
    header (`include/qemu/timer.h`, build files) are GPL v2, QEMU's
    default;
  - `qemu/wasm/0001-*` is the wasm64 TCG backend series (Kohei
    Tokunaga, v4) rebased onto v11.1.4, under its files' own headers.

  A QEMU built from v11.1.4 with these patches is GPL v2; its source is
  QEMU v11.1.4 plus this directory.

Dependencies keep their own licenses: three.js (MIT), Pyodide (MPL-2.0,
staged into `public/pyodide/`, not committed).
