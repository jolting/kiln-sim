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
import { KilnBoard, LOCKSTEP, PROFILE } from '../src/emu/kilnboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';
import { C5World } from '../src/emu/world.js';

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
const faults = {};
if (process.env.FAULT === 'nogrip') faults.noGrip = true;
if (process.env.FAULT?.startsWith('missing:')) faults.missing = process.env.FAULT.slice(8).split(',').map(Number);
const world = new C5World({ main, eboard, heater: process.env.NO_TOOLS ? undefined : heater, faults });
host = await setupKlippyHost({
  py, files: {}, world,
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
const hot = [0, 0, 0, 0];
setInterval(() => {
  for (const [t, type, unit, , value] of heater.readEvents()) {
    if (type === 7 && unit < 4) hot[unit] = (value | 0) / 100;
    if (type === 7 && unit === 3 && t >= nextT) {
      console.log(`[${wall()}] ${t.toFixed(1)} s: hotends ${hot.map((v) => v.toFixed(1)).join(' / ')} C`);
      nextT = t + 5;
    }
  }
  for (const [t, type, unit, index, value] of main.readEvents()) {
    if (type === 6 && process.env.CURRENTS) {
      const a = Math.abs((value | 0) / 1000);
      globalThis._peak ??= [0, 0, 0];
      globalThis._trace ??= [];
      if (a > _peak[unit]) _peak[unit] = a;
      _trace.push([t, unit, index, (value | 0) / 1000]);
      if (_trace.length > 60) _trace.shift();
    }
  }
  // the toolhead board's events are the world's (the grip motor)
  for (const l of world.log.splice(0)) console.log(`[${wall()}] world: ${l}`);
  if (process.env.POS) {
    const p = world.position();
    if (!globalThis._lastPos || Math.hypot(p[0] - _lastPos[0], p[1] - _lastPos[1]) > 20) {
      globalThis._lastPos = p;
      console.log(`[${wall()}] head ${p.map((v) => v.toFixed(2)).join(', ')} switches ${JSON.stringify(world.switches)}`);
    }
  }
}, 50);
setTimeout(() => { console.log(`[${wall()}] stopping`); process.exit(0); }, +secs * 1000);
if (process.env.PARKS) {
  setInterval(() => console.log(`[${wall()}] park times: main ${(main.parkTime() / 1e9).toFixed(3)} heater ${(heater.parkTime() / 1e9).toFixed(3)} eboard ${(eboard.parkTime() / 1e9).toFixed(3)}`), 1000);
}
// GCODE_AT='<printer s>@<line>|...': lines sent at those times, whatever klippy's state
if (process.env.GCODE_AT) {
  const todo = process.env.GCODE_AT.split('|').map((e) => { const i = e.indexOf('@'); return [+e.slice(0, i), e.slice(i + 1)]; });
  const timer = setInterval(() => {
    const now = main.parkTime() / 1e9;
    while (todo.length && now >= todo[0][0]) {
      const [, line] = todo.shift();
      console.log(`[${wall()}] ${now.toFixed(2)} s: sending ${line}`);
      host.gcode(line);
    }
    if (!todo.length) clearInterval(timer);
  }, 20);
}
// RESET=<board>@<printer s>: pull that board's reset then (main, heater, eboard)
if (process.env.RESET) {
  const [name, at] = process.env.RESET.split('@');
  const bd = { main, heater, eboard }[name];
  const timer = setInterval(() => {
    if (main.parkTime() / 1e9 >= +at) {
      clearInterval(timer);
      console.log(`[${wall()}] ${(main.parkTime() / 1e9).toFixed(2)} s: resetting ${name}`);
      bd.reset();
      if (process.env.PROFILE_RESET) {
        bd.setFlag(PROFILE, true);
        globalThis._prof = { bd, pcs: new Map() };
      }
    }
  }, 20);
}
if (process.env.PROFILE_RESET) {
  process.on('exit', () => {
    const top = [...(globalThis._prof?.pcs ?? new Map())].sort((a, b) => b[1] - a[1]).slice(0, 12);
    console.log('eboard PCs after the reset:', top.map(([k, n]) => `${k}: ${n}`).join(', '));
  });
}
if (process.env.CURRENTS) {
  process.on('exit', () => {
    console.log('peak |phase current| per motor (A):', (globalThis._peak ?? []).map((v) => v.toFixed(3)).join(' '));
    for (const [t, u, i, v] of (globalThis._trace ?? []).slice(-24)) console.log(`  ${t.toFixed(4)} motor ${u} phase ${'ab'[i]} ${v.toFixed(3)} A`);
  });
}
host.run(process.env.CONFIG ?? '/config/c5-stage-b.cfg').then((r) => console.log('klippy exited', r), (e) => console.log('klippy failed', e));
