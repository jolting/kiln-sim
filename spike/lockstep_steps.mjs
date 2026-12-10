// SPDX-License-Identifier: GPL-3.0-or-later
// Spike: drive the emulated board in lockstep from Node, 1 ms at a time
import fs from 'node:fs';
import path from 'node:path';
import { KilnBoard, LOCKSTEP } from '../src/emu/kilnboard.js';
const [js, image, steps = '200'] = process.argv.slice(2);
const factory = (await import(path.resolve(js))).default;
const wasm = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const b = await KilnBoard.boot({ factory, firmware: fs.readFileSync(image), flags: LOCKSTEP,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports), log: (s) => console.log('[qemu]', s) });
let seq = 0, t0 = performance.now(), parks = [];
for (let i = 0; i < +steps; i++) {
  seq = await b.parked(seq);
  const t = b.parkTime(), tx = b.readTx();
  parks.push(t);
  if (tx.length || i < 3 || i % 50 === 0) console.log(`park ${i}: ${(t / 1e6).toFixed(4)} ms, tx ${Array.from(tx, (x) => x.toString(16)).join(' ')}`);
  b.resume(t + 1e6);
}
console.log(`${steps} steps to ${(parks.at(-1) / 1e9).toFixed(3)} s emulated in ${((performance.now() - t0) / 1000).toFixed(2)} s`);
process.exit(0);
