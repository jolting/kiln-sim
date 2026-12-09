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

## Next

- Klipper's own Python host code under Pyodide.
- A WebSocket transport, so the screen can drive a real printer.

## License

GNU GPLv3 (`LICENSE`). three.js is MIT, used as a dependency.
