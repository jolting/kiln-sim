// SPDX-License-Identifier: GPL-3.0-or-later
// Spike: klippy's chelper as a Pyodide side module, through klippy's own
// chelper.get_ffi()
import { loadPyodide } from 'pyodide';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const KLIPPY = process.argv[2];
const py = await loadPyodide();
await py.loadPackage(['cffi']);
function copy(src, dst) {
  py.FS.mkdirTree(dst);
  for (const f of readdirSync(src)) {
    const s = join(src, f);
    if (statSync(s).isDirectory()) { if (f !== '__pycache__') copy(s, `${dst}/${f}`); }
    else if (f.endsWith('.py')) py.FS.writeFile(`${dst}/${f}`, readFileSync(s));
  }
}
copy(KLIPPY, '/klippy');
py.FS.writeFile('/klippy/chelper/c_helper.so', readFileSync(new URL('../public/klippy/c_helper.so', import.meta.url)));
console.log(await py.runPythonAsync(`
import sys; sys.path.insert(0, '/klippy')
import chelper
chelper.check_build_c_library = lambda: '/klippy/chelper/c_helper.so'
ffi, lib = chelper.get_ffi()
ffi.cdef("void kiln_set_monotonic(double t); double serialqueue_step(struct serialqueue *sq);"
         " int serialqueue_pull_nowait(struct serialqueue *sq, struct pull_queue_message *pqm);")
a = lib.get_monotonic()
lib.kiln_set_monotonic(1234.5)
tq = lib.trapq_alloc()
f"monotonic {a} -> {lib.get_monotonic()}; trapq {tq}; step {lib.serialqueue_step}"
`));
