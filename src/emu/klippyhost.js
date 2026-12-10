// Klippy (Pyodide) in lockstep with the emulated board (KilnBoard): the
// devices klippy talks through and the clock it runs on. Plain JS, for
// the page and for Node.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { ATTENTION } from './kilnboard.js';

const EAGAIN = 6, POLLIN = 1, POLLOUT = 4;
// klippy's clock: the emulated one, from 1000 s (as native klippy's)
const T0 = 1000;

/**
 * Set up Pyodide for lockstep klippy on `board`.
 * @param {object} o
 * @param {any} o.py  a loaded Pyodide (cffi and jinja2 loaded)
 * @param {import('./kilnboard.js').KilnBoard} o.board
 * @param {Record<string, Uint8Array>} o.files  path -> contents: the klippy tree under /klippy,
 *   /klippy/chelper/c_helper.so, /home/pyodide/greenlet.py, /home/pyodide/kiln_lockstep.py, the config
 * @param {(s: string) => void} [o.onResponse]  klippy's G-code responses
 * @param {(status: Record<string, Record<string, unknown>>) => void} [o.onStatus]  klippy's objects'
 *   status, every 0.25 s of printer time (kiln_lockstep.py)
 * @param {(emulated: number) => Promise<void> | void} [o.pace]  called before each run of the board
 *   with the time it will run to (s); may wait (to hold the printer to wall time)
 */
export async function setupKlippyHost({ py, board, files, onResponse = () => {}, onStatus = () => {}, pace }) {
  const FS = py.FS;
  for (const [path, data] of Object.entries(files)) {
    FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    FS.writeFile(path, data);
  }

  // The board's UART
  let rxq = new Uint8Array(0);
  const fill = () => {
    const more = board.readTx();
    if (more.length) {
      const q = new Uint8Array(rxq.length + more.length);
      q.set(rxq); q.set(more, rxq.length); rxq = q;
    }
  };
  const uart = FS.makedev(64, 0);
  FS.registerDevice(uart, {
    open() {}, close() {},
    read(stream, buffer, offset, length) {
      fill();
      if (!rxq.length) throw new FS.ErrnoError(EAGAIN);
      const n = Math.min(length, rxq.length);
      buffer.set(rxq.subarray(0, n), offset);
      rxq = rxq.slice(n);
      return n;
    },
    write(stream, buffer, offset, length) {
      const n = board.writeRx(buffer.subarray(offset, offset + length));
      if (!n && length) throw new FS.ErrnoError(EAGAIN);
      return n;
    },
    poll() { fill(); return POLLOUT | (rxq.length ? POLLIN : 0); },
  });
  FS.mkdev('/dev/kiln', uart);

  // Klippy's G-code terminal
  const gq = [];
  let gbuf = new Uint8Array(0);
  const enc = new TextEncoder(), dec = new TextDecoder();
  let partial = '';
  const tty = FS.makedev(64, 1);
  FS.registerDevice(tty, {
    open() {}, close() {},
    read(stream, buffer, offset, length) {
      if (!gbuf.length && gq.length) gbuf = enc.encode(gq.shift());
      if (!gbuf.length) throw new FS.ErrnoError(EAGAIN);
      const n = Math.min(length, gbuf.length);
      buffer.set(gbuf.subarray(0, n), offset);
      gbuf = gbuf.slice(n);
      return n;
    },
    write(stream, buffer, offset, length) {
      partial += dec.decode(buffer.subarray(offset, offset + length));
      let i;
      while ((i = partial.indexOf('\n')) >= 0) {
        onResponse(partial.slice(0, i));
        partial = partial.slice(i + 1);
      }
      return length;
    },
    poll() { return POLLOUT | (gq.length || gbuf.length ? POLLIN : 0); },
  });
  FS.mkdev('/dev/kiln-gcode', tty);

  // The clock: klippy works while the board is parked
  let seq = await board.parked(0);
  let wake = () => {};
  const host = {
    async parkTime() { return T0 + board.parkTime() / 1e9; },
    status(json) { onStatus(JSON.parse(json)); },
    async advance(waketime) {
      // the pace's wait ends early when G-code comes in
      if (pace) await Promise.race([pace(waketime - T0), new Promise((r) => { wake = r; })]);
      board.resume((waketime - T0) * 1e9);
      seq = await board.parked(seq);
      return T0 + board.parkTime() / 1e9;
    },
  };
  globalThis.kilnHost = host;
  return {
    /** Queue a line of G-code, as typed at klippy's terminal */
    gcode(line) {
      for (const l of String(line).split('\n')) if (l.trim()) gq.push(l.trim() + '\n');
      board.setFlag(ATTENTION, true); // park soon, so klippy reads it
      wake();
    },
    /** Run klippy on `config` (a path in Pyodide's FS); resolves when it exits */
    run(config) {
      const run = py.pyimport('kiln_lockstep').run;
      return run.callPromising(config);
    },
  };
}
