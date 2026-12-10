// SPDX-License-Identifier: GPL-3.0-or-later
// The whole Creator 5 Pro in Node: the main board (stage B), the heater
// board and the toolhead board on QEMU (wasm), klippy (Pyodide) in
// lockstep with all three.
// usage: node --experimental-wasm-jspi spike/lockstep_printer.mjs <qemu-system-arm.js> <fw dir> [wall s]
//   <fw dir>: mainboard-stageb.bin, heaterboard.bin, eboard.bin (flash images)
//   GCODE='M104 S200|...' is sent once klippy is ready
import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { KilnBoard, LOCKSTEP } from '../src/emu/kilnboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';

const [js, fw, secs = '60'] = process.argv.slice(2);
const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const t0 = performance.now();
const wall = () => ((performance.now() - t0) / 1000).toFixed(1);
const factory = (await import(path.resolve(js))).default;
const wasm = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const boot = (machine, file) => KilnBoard.boot({
  factory, machine, firmware: fs.readFileSync(path.join(fw, file)), flags: LOCKSTEP,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports),
  log: (s) => s && !/NVIC|delta zero/.test(s) && console.log(`[${machine}]`, s),
});
const main = await boot('kiln-c5-mainboard', 'mainboard-stageb.bin');
const heater = await boot('kiln-c5-heaterboard', 'heaterboard.bin');
const eboard = await boot('kiln-c5-eboard', 'eboard.bin');
console.log(`[${wall()}] three boards up`);

const py = await loadPyodide({ stdout: (s) => !s.startsWith('Stats') && console.log('[klippy]', s) });
await py.loadPackage(['cffi', 'jinja2']);
py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(SIM, 'public/klippy/klippy.zip'))), 'zip', { extractDir: '/' });
const GCODE = (process.env.GCODE ?? 'M104 S200').split('|').filter(Boolean);
let sent = false, host;
host = await setupKlippyHost({
  py, files: {},
  boards: [{ board: main, path: '/dev/kiln' }, { board: heater, path: '/dev/kiln-heater' }, { board: eboard, path: '/dev/kiln-eboard' }],
  onResponse: (s) => {
    console.log('[gcode]', s);
    if (!sent && s.includes('Klipper state: Ready')) {
      sent = true;
      for (const g of GCODE) { console.log(`[${wall()}] sending ${g}`); host.gcode(g); }
    }
  },
});
let nextT = 0;
setInterval(() => {
  for (const [t, type, unit, , value] of heater.readEvents()) {
    if (type === 7 && unit === 0 && t >= nextT) {
      console.log(`[${wall()}] ${t.toFixed(1)} s: hotend 0 at ${((value | 0) / 100).toFixed(1)} C`);
      nextT = t + 5;
    }
  }
  main.readEvents(); eboard.readEvents();
}, 50);
setTimeout(() => { console.log(`[${wall()}] stopping`); process.exit(0); }, +secs * 1000);
host.run('/config/c5-stage-b.cfg').then((r) => console.log('klippy exited', r), (e) => console.log('klippy failed', e));
