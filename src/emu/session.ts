// Start the emulated printer: the board (QEMU in wasm, a firmware image)
// on the page, and klippy (Pyodide) in lockstep on its clock in a worker.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { KilnBoard, LOCKSTEP } from './kilnboard.js';
import type { FromWorker, ToWorker } from './klippy.worker';
import type { Status } from '../sim/moonraker';

const QEMU_JS = '/qemu/qemu-system-arm.js';

export interface SessionOptions {
  image: string;               // the main board's firmware image (URL)
  boards?: { machine: string; image: string; path: string }[]; // the printer's other MCUs
  config: string;              // klippy's config, a path in the bundle
  realTime: boolean;           // hold the printer to wall time (else as fast as it goes)
  onStage?: (s: string) => void;
  onLog?: (s: string) => void;
  onResponse?: (s: string) => void;
  onStatus?: (st: Status) => void;
  onExit?: (r: string) => void;
  // the world (world.js): the toolhead board's events, the tool held, its log
  onWorld?: (w: { events: number[][]; tool: number; log: string[] }) => void;
}

export interface Session {
  board: KilnBoard;            // the main board
  boards: Record<string, KilnBoard>; // every MCU, by machine name
  gcode(line: string): void;
  addFile(name: string, text: string): void;  // into klippy's virtual_sdcard
  time(): number;              // the printer's time (s)
  setRealTime(on: boolean): void;
}

export async function startSession(o: SessionOptions): Promise<Session> {
  if (!crossOriginIsolated) throw new Error('the page is not cross-origin isolated (COOP/COEP)');
  o.onStage?.('Starting the emulated board…');
  const qemuUrl = new URL(QEMU_JS, location.href);
  const factory = (await import(/* @vite-ignore */ qemuUrl.href)).default;
  // one QEMU per MCU: the main board first, then the others
  const specs = [{ machine: 'kiln-c5-mainboard', image: o.image, path: '/dev/kiln' }, ...(o.boards ?? [])];
  const all: { board: KilnBoard; path: string }[] = [];
  for (const spec of specs) {
    const firmware = new Uint8Array(await (await fetch(spec.image)).arrayBuffer());
    const bd: KilnBoard = await KilnBoard.boot({
      factory, firmware, flags: LOCKSTEP, machine: spec.machine,
      instantiate: (imports: WebAssembly.Imports) =>
        WebAssembly.instantiateStreaming(fetch(new URL('qemu-system-arm.wasm', qemuUrl)), imports),
      log: (s: string) => console.log(`[${spec.machine}]`, s),
    });
    all.push({ board: bd, path: spec.path });
  }
  const board = all[0].board;

  const worker = new Worker(new URL('./klippy.worker.ts', import.meta.url), { type: 'module' });
  const send = (m: ToWorker) => worker.postMessage(m);
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data;
    if (m.kind === 'stage') o.onStage?.(m.text);
    else if (m.kind === 'log') o.onLog?.(m.text);
    else if (m.kind === 'response') o.onResponse?.(m.text);
    else if (m.kind === 'status') o.onStatus?.(m.status);
    else if (m.kind === 'exit') o.onExit?.(m.result);
    else if (m.kind === 'world') o.onWorld?.(m);
  };
  send({ kind: 'start', boards: all.map((b) => ({ memory: b.board.memory, base: b.board.base, path: b.path })),
         config: o.config, realTime: o.realTime, origin: location.origin });
  return {
    board,
    boards: Object.fromEntries(specs.map((sp, i) => [sp.machine, all[i].board])),
    gcode: (line) => send({ kind: 'gcode', line }),
    addFile: (name, text) => send({ kind: 'file', name, text }),
    time: () => board.parkTime() / 1e9,
    setRealTime: (on) => send({ kind: 'realTime', on }),
  };
}
