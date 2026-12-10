// The Creator 5 Pro mainboard on QEMU compiled to wasm: boot it and talk
// to it through the machine's shared-memory bridge (KilnBridge in
// qemu/hw/arm/kiln_c5_mainboard.c). Plain JS, for the page and for Node.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

// KilnBridge offsets
const CLK_SEQ = 8, CLK_VIRT = 16;
const TX_HEAD = 40, TX_TAIL = 44, RX_HEAD = 48, RX_TAIL = 52;
const EV_HEAD = 56, EV_TAIL = 60, EV_LOST = 64, FLAGS = 68;
const RUN_UNTIL = 72, PARK_VIRT = 80, RUN_SEQ = 88, PARK_SEQ = 92;
const TX = 96, TX_SIZE = 64 * 1024, RX = TX + TX_SIZE, RX_SIZE = 16 * 1024;
const EV = RX + RX_SIZE, EV_COUNT = 65536, REC = 16;
// version 2: the host's inputs, the main board's motor angles
const IN_HEAD = EV + EV_COUNT * REC, IN_TAIL = IN_HEAD + 4, ANGLES = IN_HEAD + 8;
const IN = ANGLES + 4 * 8, IN_COUNT = 1024;
const IN_GPIO_LEVEL = 0x81, IN_ANALOG = 0x82, IN_RESET = 0x83;
export const FREE_RUN = 1, LOCKSTEP = 2, ATTENTION = 4, PROFILE = 8;

export class KilnBoard {
  /**
   * @param {object} o
   * @param {Function} o.factory  the Emscripten module factory (qemu-system-arm.js's default export)
   * @param {(imports: WebAssembly.Imports) => Promise<WebAssembly.WebAssemblyInstantiatedSource>} o.instantiate  instantiates qemu-system-arm.wasm with the given imports
   * @param {Uint8Array} o.firmware  the image (.bin) to boot
   * @param {number} [o.flags]  FREE_RUN, LOCKSTEP
   * @param {(s: string) => void} [o.log]
   * @param {string} [o.machine]  QEMU's machine: kiln-c5-mainboard (default), kiln-c5-heaterboard, kiln-c5-eboard
   */
  static async boot({ factory, instantiate, firmware, flags = 0, log = () => {}, machine = 'kiln-c5-mainboard' }) {
    let memory;
    const M = await factory({
      arguments: ['-M', machine, '-kernel', '/fw.bin', '-display', 'none',
                  '-icount', 'shift=0,sleep=off', '-d', 'guest_errors',
                  '-monitor', 'none', '-serial', 'null'],
      instantiateWasm(imports, done) {
        memory = imports.env?.memory ?? imports.a?.memory;
        instantiate(imports).then((r) => done(r.instance, r.module));
        return {};
      },
      preRun: [(m) => {
        m.FS.writeFile('/fw.bin', firmware);
        // before the machine starts: it may park at its first idle point
        const b = new KilnBoard(memory, Number(m._kiln_bridge()));
        Atomics.store(b.u32, FLAGS / 4, flags);
      }],
      print: (s) => log(s),
      printErr: (s) => { if (s && !s.includes('unsupported syscall')) log(s); },
    });
    return new KilnBoard(memory, Number(M._kiln_bridge()));
  }

  constructor(memory, base) {
    this.memory = memory;
    this.base = base;
  }
  get u32() { return new Uint32Array(this.memory.buffer, this.base, 24); }
  // through the input ring's head and tail (version 2)
  get u32in() { return new Uint32Array(this.memory.buffer, this.base, IN_TAIL / 4 + 1); }
  get i32() { return new Int32Array(this.memory.buffer, this.base, 24); }
  get u8() { return new Uint8Array(this.memory.buffer, this.base); }
  get view() { return new DataView(this.memory.buffer, this.base); }

  setFlag(flag, on) {
    if (on) Atomics.or(this.u32, FLAGS / 4, flag);
    else Atomics.and(this.u32, FLAGS / 4, ~flag);
  }

  /** The emulated clock as last published (s); see parkTime() in lockstep */
  clock() {
    const u32 = this.u32, d = this.view;
    for (;;) {
      const s0 = Atomics.load(u32, CLK_SEQ / 4);
      if (s0 & 1) continue;
      const v = Number(d.getBigInt64(CLK_VIRT, true));
      if (Atomics.load(u32, CLK_SEQ / 4) === s0) return v / 1e9;
    }
  }

  /** The board's bytes out since the last call */
  readTx() {
    const u32 = this.u32, u8 = this.u8;
    let tail = u32[TX_TAIL / 4];
    const head = Atomics.load(u32, TX_HEAD / 4);
    const out = new Uint8Array((head - tail) >>> 0);
    for (let i = 0; tail !== head; tail = (tail + 1) >>> 0, i++) out[i] = u8[TX + (tail % TX_SIZE)];
    Atomics.store(u32, TX_TAIL / 4, tail);
    return out;
  }
  txPending() {
    const u32 = this.u32;
    return Atomics.load(u32, TX_HEAD / 4) !== u32[TX_TAIL / 4];
  }

  /** Bytes in to the board; returns how many fitted */
  writeRx(bytes) {
    const u32 = this.u32, u8 = this.u8;
    let head = u32[RX_HEAD / 4];
    const tail = Atomics.load(u32, RX_TAIL / 4);
    let n = 0;
    for (; n < bytes.length && ((head - tail) >>> 0) < RX_SIZE; n++, head = (head + 1) >>> 0)
      u8[RX + (head % RX_SIZE)] = bytes[n];
    Atomics.store(u32, RX_HEAD / 4, head);
    return n;
  }

  /** The event records since the last call: [t (s), type, unit, index, value] */
  readEvents(max = Infinity) {
    const u32 = this.u32, u8 = this.u8, d = this.view, out = [];
    let tail = u32[EV_TAIL / 4];
    const head = Atomics.load(u32, EV_HEAD / 4);
    for (; tail !== head && out.length < max; tail = (tail + 1) >>> 0) {
      const o = EV + (tail % EV_COUNT) * REC;
      out.push([Number(d.getBigUint64(o, true)) / 1e9, u8[o + 8], u8[o + 9],
                d.getUint16(o + 10, true), d.getUint32(o + 12, true)]);
    }
    Atomics.store(u32, EV_TAIL / 4, tail);
    return out;
  }
  eventsLost() { return this.u32[EV_LOST / 4]; }

  // Lockstep (LOCKSTEP flag): the board runs to a limit, then parks
  parkSeq() { return Atomics.load(this.u32, PARK_SEQ / 4); }
  /** Resolves once the board has parked after park sequence `seq` */
  async parked(seq) {
    const i32 = this.i32;  // Atomics.wait* take only Int32Array
    while ((Atomics.load(i32, PARK_SEQ / 4) >>> 0) === seq) {
      const w = Atomics.waitAsync(i32, PARK_SEQ / 4, seq | 0);
      if (w.async) await w.value;
    }
    return Atomics.load(i32, PARK_SEQ / 4) >>> 0;
  }
  // An input record for the board: applied at its next serial poll or
  // lockstep resume, in order
  _input(type, port, pin, value) {
    const u32 = this.u32in, d = this.view;
    const head = Atomics.load(u32, IN_HEAD / 4);
    if (head - Atomics.load(u32, IN_TAIL / 4) >= IN_COUNT) return false;
    const o = IN + (head % IN_COUNT) * REC;
    d.setBigUint64(o, 0n, true);
    this.u8[o + 8] = type;
    this.u8[o + 9] = port;
    d.setUint16(o + 10, pin, true);
    d.setUint32(o + 12, value >>> 0, true);
    Atomics.store(u32, IN_HEAD / 4, (head + 1) >>> 0);
    return true;
  }

  /** Drive an input pin (port 0 = A) to a level, as a switch or sensor would */
  setInput(port, pin, level) {
    return this._input(IN_GPIO_LEVEL, port, pin, level ? 1 : 0);
  }

  /** Set an analog input's level (0-65535 of the supply) */
  setAnalog(port, pin, level) {
    return this._input(IN_ANALOG, port, pin, level);
  }

  /** Reset the board (its NRST pulled), at its next poll */
  reset() {
    return this._input(IN_RESET, 0, 0, 0);
  }

  /** The main board's motor angles (rad), as its motor model has them */
  motorAngles() {
    return Array.from(new Float64Array(this.view.buffer, this.view.byteOffset + ANGLES, 3));
  }

  /** Where the board parked (ns of the emulated clock) */
  parkTime() { return Number(this.view.getBigInt64(PARK_VIRT, true)); }
  /** Let a parked board run to `untilNs` */
  resume(untilNs) {
    this.view.setBigInt64(RUN_UNTIL, BigInt(Math.floor(untilNs)), true);
    Atomics.add(this.u32, RUN_SEQ / 4, 1);
    Atomics.notify(this.i32, RUN_SEQ / 4);
  }
}
