// SPDX-License-Identifier: GPL-3.0-or-later
// Spike: the greenlet stand-in (py/greenlet.py) on JSPI, with Klipper's
// reactor pattern: a main loop resuming workers that pause back to it.
import { loadPyodide } from 'pyodide';
import { readFileSync } from 'node:fs';
const py = await loadPyodide();
py.FS.writeFile('/home/pyodide/greenlet.py', readFileSync(new URL('../py/greenlet.py', import.meta.url)));
const run = py.runPython(`
import sys; sys.path.insert(0, '/home/pyodide')
import greenlet
log = []
def main():
    me = greenlet.getcurrent()
    def worker(n):
        for i in range(3):
            log.append(f'w{n}:{i}')
            got = me.switch(('paused', n, i))
            log.append(f'w{n} resumed with {got}')
        return f'w{n} done'
    ws = [greenlet.greenlet(run=lambda *a, n=n: worker(n)) for n in range(2)]
    rounds = 0
    while any(not w.dead for w in ws):
        for w in ws:
            if not w.dead:
                v = w.switch(rounds)
                log.append(f'main got {v}')
        rounds += 1
    # a deep recursion inside a greenlet survives switches
    def deep(k):
        if k == 0:
            return me.switch('deep bottom')
        return deep(k - 1) + 1
    g = greenlet.greenlet(run=lambda: deep(200))
    log.append(f'main got {g.switch()}')
    log.append(f'deep returned {g.switch(0)}')
    return log
main
`);
const t0 = performance.now();
const log = await run.callPromising();
console.log(log.toJs().join('\n'));
console.log(`(${(performance.now() - t0).toFixed(1)} ms)`);
