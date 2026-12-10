// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro mainboard firmware on QEMU (kiln-c5-mainboard)
// compiled to wasm, alone or with klippy (Pyodide) in lockstep on its
// clock. See kilnboard.js (the board) and klippyhost.js (klippy's side).
import { KilnBoard, FREE_RUN, LOCKSTEP } from './kilnboard.js';
import { setupKlippyHost } from './klippyhost.js';

const QEMU_JS = '/qemu/qemu-system-arm.js';
const PYODIDE = '/pyodide/';
const KLIPPY_ZIP = '/klippy/klippy.zip';
const CONFIG: Record<string, string> = { '/fw/mainboard.bin': '/config/c5-stage-a.cfg' };

const $ = (id: string) => document.getElementById(id)!;
const status = (s: string) => { $('status').textContent = s; };
const PORTS = 'ABCDEFGHIJK';

function describe(type: number, unit: number, index: number, value: number): string {
  switch (type) {
    case 1: return `P${PORTS[unit]}${index} = ${value}`;
    case 2: return `P${PORTS[unit]}${index} mode ${value}`;
    case 3: return `TIMER${unit} reg 0x${index.toString(16)} = ${value}`;
    case 4: return `reset (flags 0x${(value >>> 0).toString(16)})`;
    case 5: return `motor ${unit} angle ${((value | 0) * 1e-5).toFixed(5)} rad`;
    case 6: return `motor ${unit} current ${index ? 'B' : 'A'} ${((value | 0) / 1000).toFixed(3)} A`;
    default: return `type ${type} unit ${unit} index ${index} value ${value}`;
  }
}

function append(el: HTMLElement, lines: string[], keep = 300) {
  if (!lines.length) return;
  const all = (el.textContent ? el.textContent.split('\n') : []).concat(lines);
  el.textContent = all.slice(-keep).join('\n');
  el.scrollTop = el.scrollHeight;
}

async function boot(image: string, mode: string) {
  for (const id of ['boot', 'image', 'mode']) ($(id) as HTMLInputElement).disabled = true;
  if (!crossOriginIsolated) {
    status('This page needs cross-origin isolation (COOP/COEP headers) for shared memory.');
    return;
  }
  const lockstep = mode === 'klippy';
  const free = $('freerun') as HTMLInputElement;
  status('Loading the emulator…');
  const firmware = new Uint8Array(await (await fetch(image)).arrayBuffer());
  const qemuUrl = new URL(QEMU_JS, location.href);
  const factory = (await import(/* @vite-ignore */ qemuUrl.href)).default;
  const board: KilnBoard = await KilnBoard.boot({
    factory, firmware,
    flags: lockstep ? LOCKSTEP : free.checked ? FREE_RUN : 0,
    instantiate: (imports: WebAssembly.Imports) =>
      WebAssembly.instantiateStreaming(fetch(new URL('qemu-system-arm.wasm', qemuUrl)), imports),
    log: (s: string) => console.log('[qemu]', s),
  });

  // The pace: real time unless "as fast as possible". Board only: the
  // machine paces itself (FREE_RUN flag). Lockstep: klippy's host waits
  // before letting the board run on, so the pair keeps to wall time.
  const now = () => (lockstep ? board.parkTime() / 1e9 : board.clock());
  let base = { wall: performance.now(), emu: 0 };
  free.addEventListener('change', () => {
    if (!lockstep) board.setFlag(FREE_RUN, free.checked);
    base = { wall: performance.now(), emu: now() };
  });
  const pace = async (to: number) => {
    if (free.checked) return;
    const wait = base.wall + (to - base.emu) * 1000 - performance.now();
    if (wait > 1) await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
  };

  const t0 = performance.now();
  let lastVirt = 0, lastWall = t0, events = 0;
  const txText: string[] = [];
  setInterval(() => {
    const evs = board.readEvents();
    events += evs.length;
    append($('log'), evs.filter((e) => e[1] !== 5 && e[1] !== 6).map(
      ([t, ty, u, i, v]) => `${t.toFixed(6)}  ${describe(ty, u, i, v)}`), 200);
    const virt = now(), nowMs = performance.now();
    $('virt').textContent = `${virt.toFixed(3)} s`;
    $('wall').textContent = `${((nowMs - t0) / 1000).toFixed(1)} s`;
    if (nowMs - lastWall >= 1000) {
      $('speed').textContent = `${((virt - lastVirt) / ((nowMs - lastWall) / 1000)).toPrecision(3)}× real time`;
      lastVirt = virt; lastWall = nowMs;
    }
    $('events').textContent = `${events} (lost ${board.eventsLost()})`;
    if (!lockstep) {
      for (const b of board.readTx()) txText.push(b.toString(16).padStart(2, '0'));
      if (txText.length > 4096) txText.splice(0, txText.length - 4096);
      $('tx').textContent = txText.join(' ');
    }
  }, 100);

  if (!lockstep) {
    status('Running');
    return;
  }
  $('tx').textContent = '(read by klippy)';
  $('console-box').hidden = false;
  status('Loading Python and klippy…');
  const { loadPyodide } = await import(/* @vite-ignore */ new URL(PYODIDE + 'pyodide.mjs', location.href).href);
  const klog: string[] = [];
  // klippy's once-a-second Stats lines: only the latest, on its own line
  const out = (s: string) => {
    if (s.startsWith('Stats ')) $('kstats').textContent = s;
    else klog.push(s);
  };
  setInterval(() => { append($('klippy'), klog.splice(0)); }, 200);
  const py = await loadPyodide({ indexURL: PYODIDE, stdout: out, stderr: out });
  await py.loadPackage(['cffi', 'jinja2']);
  py.unpackArchive(await (await fetch(KLIPPY_ZIP)).arrayBuffer(), 'zip', { extractDir: '/' });
  const host = await setupKlippyHost({
    py, board, files: {}, pace,
    onResponse: (s: string) => out(`> ${s}`),
  });
  $('gcode-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('gcode') as HTMLInputElement;
    if (!inp.value.trim()) return;
    out(`$ ${inp.value}`);
    host.gcode(inp.value);
    inp.value = '';
  });
  base = { wall: performance.now(), emu: now() };
  status('Running: klippy in lockstep with the board');
  host.run(CONFIG[image] ?? '/config/c5-stage-a.cfg').then(
    (r: unknown) => status(`Klippy exited (${r})`),
    (e: unknown) => { status('Klippy failed (see the log)'); out(String(e)); });
}

$('boot').addEventListener('click', () =>
  boot(($('image') as HTMLSelectElement).value, ($('mode') as HTMLSelectElement).value));
