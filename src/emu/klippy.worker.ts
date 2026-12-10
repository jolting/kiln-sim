// Klippy (Pyodide) in lockstep with the emulated board, in a worker: the
// page's rendering doesn't delay klippy's turns. The board itself runs on
// QEMU's threads; this worker reaches its bridge through the shared wasm
// memory the page hands over.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { KilnBoard } from './kilnboard.js';
import { setupKlippyHost } from './klippyhost.js';
import { C5World } from './world.js';

export type ToWorker =
  | { kind: 'start'; boards: { memory: WebAssembly.Memory; base: number; path: string }[]; config: string; realTime: boolean; origin: string }
  | { kind: 'gcode'; line: string }
  | { kind: 'file'; name: string; text: string }
  | { kind: 'realTime'; on: boolean };

export type FromWorker =
  | { kind: 'stage'; text: string }
  | { kind: 'log'; text: string }
  | { kind: 'response'; text: string }
  | { kind: 'status'; status: Record<string, Record<string, unknown>> }
  | { kind: 'exit'; result: string }
  | { kind: 'world'; events: number[][]; tool: number; log: string[] };

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
let host: { gcode(l: string): void; run(c: string): Promise<unknown> } | null = null;
const pending: string[] = [];
let realTime = true;
let base = { wall: 0, emu: 0 };
let board: KilnBoard | null = null; // the main board (its clock for the pace)
// G-code files for klippy's virtual_sdcard (py/config: path /gcodes)
let pyFS: { mkdirTree(p: string): void; writeFile(p: string, d: string): void } | null = null;
const pendingFiles: { name: string; text: string }[] = [];
function writeFile(name: string, text: string) {
  if (!pyFS) return pendingFiles.push({ name, text });
  pyFS.mkdirTree('/gcodes');
  pyFS.writeFile('/gcodes/' + name, text);
}

async function start(m: Extract<ToWorker, { kind: 'start' }>) {
  const boards = m.boards.map((b) => ({ board: new KilnBoard(b.memory, b.base), path: b.path }));
  board = boards[0].board;
  realTime = m.realTime;
  post({ kind: 'stage', text: 'Loading Python and klippy…' });
  const pyodideUrl = new URL('/pyodide/', m.origin).href;
  const { loadPyodide } = await import(/* @vite-ignore */ pyodideUrl + 'pyodide.mjs');
  const log = (text: string) => post({ kind: 'log', text });
  const py = await loadPyodide({ indexURL: pyodideUrl, stdout: log, stderr: log });
  await py.loadPackage(['cffi', 'jinja2']);
  pyFS = py.FS;
  py.FS.mkdirTree('/gcodes');
  for (const f of pendingFiles.splice(0)) writeFile(f.name, f.text);
  py.unpackArchive(await (await fetch(new URL('/klippy/klippy.zip', m.origin))).arrayBuffer(), 'zip', { extractDir: '/' });
  const b = board;
  base = { wall: performance.now(), emu: b.parkTime() / 1e9 };
  const pace = async (to: number) => {
    if (!realTime) return;
    const wait = base.wall + (to - base.emu) * 1000 - performance.now();
    if (wait > 1) await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
  };
  // the printer around the boards: the switches the head trips, the tool
  // changer; the toolhead board's events go to the page from here
  const eboard = boards.find((x) => x.path === '/dev/kiln-eboard')?.board;
  const heater = boards.find((x) => x.path === '/dev/kiln-heater')?.board;
  const world = eboard ? new C5World({ main: b, eboard, heater, forward: true }) : undefined;
  if (world) {
    setInterval(() => post({ kind: 'world', events: world.takeEboardEvents(), tool: world.heldTool(),
                             log: world.log.splice(0) }), 50);
  }
  host = await setupKlippyHost({
    py, boards, files: {}, pace, world,
    onResponse: (text: string) => post({ kind: 'response', text }),
    onStatus: (status: Record<string, Record<string, unknown>>) => post({ kind: 'status', status }),
  });
  for (const l of pending.splice(0)) host.gcode(l);
  post({ kind: 'stage', text: '' });
  host.run(m.config).then(
    (r) => post({ kind: 'exit', result: String(r) }),
    (e) => post({ kind: 'exit', result: `error: ${e}` }));
}

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.kind === 'start') start(m).catch((err) => post({ kind: 'exit', result: `could not start: ${err}` }));
  else if (m.kind === 'gcode') {
    if (host) host.gcode(m.line);
    else pending.push(m.line);
  } else if (m.kind === 'file') {
    writeFile(m.name, m.text);
  } else if (m.kind === 'realTime') {
    realTime = m.on;
    if (board) base = { wall: performance.now(), emu: board.parkTime() / 1e9 };
  }
};
