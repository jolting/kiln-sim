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
files['/printer.cfg'] = fs.readFileSync(cfg);

const host = await setupKlippyHost({ py, board, files, onResponse: (s) => console.log('[gcode]', s) });
console.log(`[${wall()}] board parked at ${board.parkTime() / 1e6} ms; starting klippy`);

// watch the board's pins; send G-code once klippy is up
let sent = false;
const watch = setInterval(() => {
  for (const [t, type, unit, index, value] of board.readEvents()) {
    if (type === 1 && unit === 1 && index === 5) console.log(`[${wall()}] PB5 = ${value} at ${t.toFixed(6)} s emulated`);
  }
}, 50);
setTimeout(() => { host.gcode('STATUS'); host.gcode('SET_PIN PIN=chamber_light VALUE=1'); sent = true; console.log(`[${wall()}] sent SET_PIN`); }, 12000);
setTimeout(() => {
  console.log(`[${wall()}] emulated ${(board.parkTime() / 1e9).toFixed(3)} s; stopping`);
  clearInterval(watch);
  process.exit(0);
}, +secs * 1000);
host.run('/printer.cfg').then((r) => console.log('klippy exited', r), (e) => console.log('klippy failed', e));
