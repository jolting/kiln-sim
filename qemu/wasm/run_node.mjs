// SPDX-License-Identifier: GPL-2.0-or-later
// Boot a firmware image on the wasm build of QEMU's kiln-c5-mainboard under
// Node and watch the shared-memory bridge (emulated clock, USART0, events).
// usage: node run_node.mjs <qemu-system-arm.js> <image.bin> [seconds]
import fs from 'node:fs';
import path from 'node:path';
const [js, image, secs = '10'] = process.argv.slice(2);
const mod = (await import(path.resolve(js))).default;
const t0 = Date.now();
let memory;
const wasmBytes = fs.readFileSync(path.resolve(js).replace(/\.js$/, '.wasm'));
const M = await mod({
  instantiateWasm(imports, done) {
    memory = imports.env?.memory ?? imports.a?.memory;
    WebAssembly.instantiate(wasmBytes, imports).then(r => done(r.instance, r.module));
    return {};
  },
  arguments: ['-M', 'kiln-c5-mainboard', '-kernel', '/fw.bin', '-nographic',
              '-icount', 'shift=0,sleep=off', '-d', 'guest_errors',
              '-monitor', 'none', '-serial', 'null'],
  preRun: [(m) => { m.FS.writeFile('/fw.bin', fs.readFileSync(image)); }],
  print: (s) => console.log('[out]', s),
  printErr: (s) => { if (s && !s.includes('unsupported syscall')) console.log('[err]', s); },
});
console.log('memory', memory && memory.buffer.byteLength);
const base = Number(M._kiln_bridge());
const drain = () => { const u = new Uint32Array(memory.buffer, base, 18); Atomics.store(u, 15, Atomics.load(u, 14)); Atomics.store(u, 11, Atomics.load(u, 10)); };
const view = () => new DataView(memory.buffer, base, 72);
const v = view();
if (process.env.KILN_FREE_RUN === '1') Atomics.or(new Uint32Array(memory.buffer, base, 18), 17, 1);
console.log('bridge at', base.toString(16), 'magic', v.getUint32(0, true).toString(16));
setInterval(() => {
  drain();
  const d = view();
  const virt = Number(d.getBigInt64(16, true)) / 1e9;
  const wall = (Date.now() - t0) / 1000;
  console.log(`wall ${wall.toFixed(1)} s  emulated ${virt.toFixed(4)} s  tx ${d.getUint32(40, true)}  events ${d.getUint32(56, true)} lost ${d.getUint32(64, true)}`);
}, 2000);
setTimeout(() => process.exit(0), +secs * 1000);
