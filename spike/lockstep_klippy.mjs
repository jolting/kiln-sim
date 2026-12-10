// SPDX-License-Identifier: GPL-3.0-or-later
// Klippy under Pyodide in lockstep with the emulated board, in Node.
// usage: node --experimental-wasm-jspi spike/lockstep_klippy.mjs <qemu-system-arm.js> <image.bin> <printer.cfg> [wall seconds]
import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { KilnBoard, LOCKSTEP } from '../src/emu/kilnboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';

const [js, image, cfg, secs = '60'] = process.argv.slice(2);
const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const KLIPPY = path.join(SIM, 'build/klippy/klippy');
const t0 = performance.now();
const wall = () => ((performance.now() - t0) / 1000).toFixed(1);

const factory = (await import(path.resolve(js))).default;
const wasm = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const board = await KilnBoard.boot({
  factory, firmware: fs.readFileSync(image), flags: LOCKSTEP,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports),
  log: (s) => s && console.log('[qemu]', s),
});

const py = await loadPyodide({ stdout: (s) => console.log('[klippy]', s), stderr: (s) => console.log('[klippy!]', s) });
await py.loadPackage(['cffi', 'jinja2']);
const files = {};
(function walk(dir, dst) {
  for (const f of fs.readdirSync(dir)) {
    const s = path.join(dir, f);
    if (fs.statSync(s).isDirectory()) { if (f !== '__pycache__') walk(s, `${dst}/${f}`); }
    else if (f.endsWith('.py') || f.endsWith('.cfg')) files[`${dst}/${f}`] = fs.readFileSync(s);
  }
})(KLIPPY, '/klippy');
files['/klippy/chelper/c_helper.so'] = fs.readFileSync(path.join(SIM, 'public/klippy/c_helper.so'));
files['/home/pyodide/greenlet.py'] = fs.readFileSync(path.join(SIM, 'py/greenlet.py'));
files['/home/pyodide/kiln_lockstep.py'] = fs.readFileSync(path.join(SIM, 'py/kiln_lockstep.py'));
globalThis.__statusCount = 0;
files['/printer.cfg'] = fs.readFileSync(cfg);

const GCODE = (process.env.GCODE ?? 'SET_PIN PIN=chamber_light VALUE=1').split('|').filter(Boolean);
let host;
let sent = false;
host = await setupKlippyHost({ py, board, files, onResponse: (s) => {
  console.log('[gcode]', s);
  if (!sent && s.includes('Klipper state: Ready')) {
    sent = true;
    for (const g of GCODE) { console.log(`[${wall()}] sending ${g}`); host.gcode(g); }
  }
} });
console.log(`[${wall()}] board parked at ${board.parkTime() / 1e6} ms; starting klippy`);

// watch the board: PB5, the motors' angles (every 0.25 s of emulated time)
let nextAngle = 0;
const angle = {};
const watch = setInterval(() => {
  for (const [t, type, unit, index, value] of board.readEvents()) {
    if (type === 1 && unit === 1 && index === 5) console.log(`[${wall()}] PB5 = ${value} at ${t.toFixed(6)} s emulated`);
    if (type === 5) angle[unit] = (value | 0) * 1e-5;
    if (type === 5 && t >= nextAngle) {
      console.log(`[${wall()}] ${t.toFixed(3)} s: motor angles ${Object.entries(angle).map(([u, a]) => `${u}:${a.toFixed(4)}`).join(' ')} rad`);
      nextAngle = t + 0.25;
    }
  }
}, 20);
setTimeout(() => {
  console.log(`[${wall()}] emulated ${(board.parkTime() / 1e9).toFixed(3)} s; stopping`);
  clearInterval(watch);
  process.exit(0);
}, +secs * 1000);
host.run('/printer.cfg').then((r) => console.log('klippy exited', r), (e) => console.log('klippy failed', e));
