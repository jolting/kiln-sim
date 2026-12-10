// SPDX-License-Identifier: GPL-3.0-or-later
// Where the wall time goes with the whole printer moving: klippy vs each board.
// usage: node --experimental-wasm-jspi spike/lockstep_speed.mjs <qemu-system-arm.js> <fw dir> [wall s]
import fs from 'node:fs';
import path from 'node:path';
import { loadPyodide } from 'pyodide';
import { KilnBoard, LOCKSTEP, PROFILE } from '../src/emu/kilnboard.js';
import { setupKlippyHost } from '../src/emu/klippyhost.js';

const [js, fw, secs = '90'] = process.argv.slice(2);
const SIM = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const factory = (await import(path.resolve(js))).default;
const wasm = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const boot = (machine, file) => KilnBoard.boot({
  factory, machine, firmware: fs.readFileSync(path.join(fw, file)), flags: LOCKSTEP,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports),
  log: (s) => s && !/NVIC|delta zero/.test(s) && console.log(`[${machine}]`, s),
});
const names = ['main', 'heater', 'eboard'];
const boards = [await boot('kiln-c5-mainboard', 'mainboard-stageb.bin'),
  await boot('kiln-c5-heaterboard', 'heaterboard.bin'), await boot('kiln-c5-eboard', 'eboard.bin')];
// per-board wall time from resume to park
const busy = [0, 0, 0], last = [0, 0, 0];
boards.forEach((b, i) => {
  const res = b.resume.bind(b), pk = b.parked.bind(b);
  b.resume = (u) => { last[i] = performance.now(); return res(u); };
  b.parked = async (s) => { const r = await pk(s); if (last[i]) { busy[i] += performance.now() - last[i]; last[i] = 0; } return r; };
});
const py = await loadPyodide({ stdout: (s) => !s.startsWith('Stats') && console.log('[klippy]', s) });
await py.loadPackage(['cffi', 'jinja2']);
py.unpackArchive(new Uint8Array(fs.readFileSync(path.join(SIM, 'public/klippy/klippy.zip'))), 'zip', { extractDir: '/' });
let host, inAdvance = 0, advStart = 0, mark = null;
const moves = [];
for (let i = 0; i < +(process.env.N ?? 10); i++) moves.push(`G1 X${i % 2 ? 205 : 105} Y${i % 4 < 2 ? 80 : 180} F${process.env.F ?? 6000}`);
host = await setupKlippyHost({
  py, files: {},
  boards: boards.map((b, i) => ({ board: b, path: ['/dev/kiln', '/dev/kiln-heater', '/dev/kiln-eboard'][i] })),
  onResponse: (s) => {
    if (s.includes('Klipper state: Ready')) {
      host.gcode('G28'); host.gcode('G4 P1500');
      host.gcode('M118 go');
      for (const m of moves) host.gcode(m);
      host.gcode('M400'); host.gcode('M118 end');
    }
    if (s === 'echo: go') { boards[0].setFlag(PROFILE, true); mark = { wall: performance.now(), emu: boards[0].parkTime() / 1e9, busy: [...busy], adv: inAdvance }; console.log('moving'); }
    if (s === 'echo: end' && mark) {
      const w = (performance.now() - mark.wall) / 1000, e = boards[0].parkTime() / 1e9 - mark.emu;
      console.log(`motion: ${e.toFixed(2)} s emulated in ${w.toFixed(2)} s wall = ${(e / w).toFixed(2)}x`);
      busy.forEach((b, i) => console.log(`  ${names[i]} busy ${((b - mark.busy[i]) / 1000).toFixed(2)} s`));
      console.log(`  in advance ${((inAdvance - mark.adv) / 1000).toFixed(2)} s; klippy (outside advance) ${(w - (inAdvance - mark.adv) / 1000).toFixed(2)} s`);
      fs.writeFileSync(process.env.PROF ?? '/dev/null', JSON.stringify(pcs));
      process.exit(0);
    }
  },
});
const pcs = {};
setInterval(() => {
  for (const [, type, , index, value] of boards[0].readEvents()) {
    if (type === 9) { const k = (value >>> 0).toString(16) + ':' + index; pcs[k] = (pcs[k] ?? 0) + 1; }
  }
  boards[1].readEvents(); boards[2].readEvents();
}, 20);
const adv = globalThis.kilnHost.advance;
globalThis.kilnHost.advance = async (t) => { const s = performance.now(); const r = await adv(t); inAdvance += performance.now() - s; return r; };
setInterval(() => { if (mark) { const w = (performance.now() - mark.wall) / 1000, e = boards[0].parkTime() / 1e9 - mark.emu; console.log(`  ... ${e.toFixed(1)} s emu / ${w.toFixed(1)} s wall; main busy ${((busy[0]-mark.busy[0])/1000).toFixed(1)} adv ${((inAdvance-mark.adv)/1000).toFixed(1)}`); } }, 10000);
setTimeout(() => { console.log('timeout'); process.exit(1); }, +secs * 1000);
host.run('/config/c5-stage-b.cfg');
