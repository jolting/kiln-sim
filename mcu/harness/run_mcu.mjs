// Run Klipper's MCU code (src/mcu/wasm/) in Node, on stdin/stdout as its
// serial port, with its clock at wall time. pty_bridge.py puts a
// pseudo-terminal in front of it for a real klippy.
//
// Pin models for a first test: every ADC pin reads 25 C on a 4.7k
// pull-up 100k NTC (Generic 3950); step pins are counted and reported on
// stderr at exit.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.
import createKlipperMcu from '../../src/mcu/wasm/klipper_mcu.mjs';

const FREQ = 20e6; // CONFIG_CLOCK_FREQ of the simulator target
let wake = null;
const M = await createKlipperMcu({
  wasmWait: () => new Promise((r) => (wake = r)),
  print: (s) => process.stderr.write(`[mcu] ${s}\n`),
  printErr: (s) => process.stderr.write(`[mcu] ${s}\n`),
});
const ADC_25C = Math.round((100000 / (100000 + 4700)) * 4095);
for (let pin = 0; pin < 176; pin++) M._wasm_set_adc(pin, ADC_25C);

const buf = M._malloc(65536);
const evbuf = M._malloc(4 * 8 * 4096);
const toggles = new Map();
const levels = new Map(); // pin -> level (dir pins)
const steps = new Map(); // step pin -> signed position in steps
// step pin -> dir pin, from STEP_DIR="PA0:PA1,PA3:PA4"
const pinNum = (n) => (n.charCodeAt(1) - 65) * 16 + Number(n.slice(2));
const stepDir = new Map(
  (process.env.STEP_DIR || '').split(',').filter(Boolean).map((p) => p.split(':').map(pinNum)),
);
const t0 = performance.now();

process.stdin.on('data', (d) => {
  let off = 0;
  while (off < d.length) {
    const n = Math.min(d.length - off, 65536);
    M.HEAPU8.set(d.subarray(off, off + n), buf);
    off += M._wasm_rx(buf, n);
  }
  pump();
});

function drain() {
  for (;;) {
    const n = M._wasm_tx(buf, 65536);
    if (!n) break;
    process.stdout.write(Buffer.from(M.HEAPU8.subarray(buf, buf + n)));
  }
  for (;;) {
    const n = M._wasm_events(evbuf, 4096);
    if (!n) break;
    const ev = M.HEAPF64.subarray(evbuf >> 3, (evbuf >> 3) + 4 * n);
    for (let i = 0; i < n; i++) {
      const pin = ev[4 * i + 1];
      toggles.set(pin, (toggles.get(pin) || 0) + 1);
      levels.set(pin, ev[4 * i + 2]);
      const dir = stepDir.get(pin);
      if (dir !== undefined) steps.set(pin, (steps.get(pin) || 0) + (levels.get(dir) ? 1 : -1));
    }
  }
}

function pump() {
  M._wasm_grant(((performance.now() - t0) / 1000) * FREQ);
  if (wake) {
    const w = wake;
    wake = null;
    w();
  }
  setImmediate(drain);
}

setInterval(pump, 1);
// Counts for tests: MCU_STATS=<file>, rewritten every second
const name = (p) => `P${String.fromCharCode(65 + Math.floor(p / 16))}${p % 16}`;
if (process.env.MCU_STATS) {
  const { writeFileSync } = await import('node:fs');
  setInterval(() => {
    writeFileSync(
      process.env.MCU_STATS,
      JSON.stringify({
        clock_s: M._wasm_now() / FREQ,
        wall_s: (performance.now() - t0) / 1000,
        lost: M._wasm_events_lost(),
        changes: Object.fromEntries([...toggles].map(([p, n]) => [name(p), n])),
        steps: Object.fromEntries([...steps].map(([p, n]) => [name(p), n])),
      }),
    );
  }, 1000);
}
process.on('SIGTERM', () => {
  process.stderr.write(`[mcu] clock ${(M._wasm_now() / FREQ).toFixed(3)} s, events lost ${M._wasm_events_lost()}\n`);
  for (const [p, n] of [...toggles].sort((a, b) => a[0] - b[0])) process.stderr.write(`[mcu] ${name(p)}: ${n} changes\n`);
  process.exit(0);
});
M._wasm_main(); // runs on, yielding in irq_wait()
pump();
