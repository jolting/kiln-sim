// SPDX-License-Identifier: GPL-3.0-or-later
// Spike: which of klippy's modules import under Pyodide (with the greenlet
// stand-in), and what stops the rest
import { loadPyodide } from 'pyodide';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
const KLIPPY = process.argv[2];
const py = await loadPyodide();
await py.loadPackage(['cffi', 'jinja2']);
function copy(src, dst) {
  py.FS.mkdirTree(dst);
  for (const f of readdirSync(src)) {
    const s = join(src, f);
    if (statSync(s).isDirectory()) copy(s, `${dst}/${f}`);
    else if (f.endsWith('.py') || f.endsWith('.c') || f.endsWith('.h')) py.FS.writeFile(`${dst}/${f}`, readFileSync(s));
  }
}
copy(KLIPPY, '/klippy');
py.FS.writeFile('/home/pyodide/greenlet.py', readFileSync(new URL('../py/greenlet.py', import.meta.url)));
const res = await py.runPythonAsync(`
import sys, importlib, traceback
sys.path[:0] = ['/home/pyodide', '/klippy', '/klippy/extras']
out = []
for m in ['reactor', 'util', 'msgproto', 'chelper', 'serialhdl', 'clocksync', 'mcu', 'configfile', 'gcode', 'toolhead', 'kinematics.corexy', 'stepper', 'heaters', 'webhooks', 'klippy']:
    try:
        importlib.import_module(m)
        out.append(f'ok    {m}')
    except BaseException as e:
        tb = traceback.extract_tb(e.__traceback__)[-1]
        out.append(f'FAIL  {m}: {type(e).__name__}: {e} ({tb.filename.split("/")[-1]}:{tb.lineno})')
'\\n'.join(out)
`);
console.log(res);
