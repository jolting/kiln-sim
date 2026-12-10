// The emulated printer for the page: the board (QEMU, the real firmware)
// with klippy in lockstep. EmulatedPrinter is what the 3D view reads: the
// toolhead where the emulated motors put it. KlippyTransport is what the
// touchscreen talks to: klippy's G-code terminal and its objects' status,
// behind the same Moonraker-shaped interface as the simulated printer.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { ConsoleLine } from '../sim/printer';
import type { FileInfo, Status, Transport } from '../sim/moonraker';
import type { PrinterProfile } from '../sim/profiles';

type Vec4 = [number, number, number, number];
type Vec3 = [number, number, number];
const TAU = Math.PI * 2;
const EV_GPIO_LEVEL = 1;
const EV_ANGLE = 5;
// The extruder (on the toolhead board, Kiln OS creator5.cfg): step PB14,
// dir PB15; 200 full steps x 16 microsteps x 6.5:1 gearing per 19.15 mm
// of filament. The sim's config has no tmc2209 section for it, so klippy
// steps it with whole pulses: a step is a rising edge
const E_STEP = { port: 1, pin: 14 }, E_DIR = { port: 1, pin: 15 };
const E_STEPS_PER_MM = (200 * 16 * 6.5) / 19.15;
// a line is laid when the filament has advanced and the head moved this far
const LAY_MIN_E_MM = 0.002, LAY_MIN_XY_MM = 0.25;
// what the 3D view reads of a deposit: when it ends, where it goes
type EmuDeposit = { from: Vec3; to: Vec3; move: { printTime: number; endTime: number; positionAt: () => { pos: Vec4 } } };

export class EmulatedPrinter {
  profile: PrinterProfile;
  time = 0;
  deposits: EmuDeposit[] = [];
  // the filament pushed into the hotend (mm), from the extruder's steps
  filament = 0;
  private eDir = 1;
  private layFrom: Vec4 | null = null;
  private layE = 0;
  fanSpeed = 0;
  // the tool on the carriage (0-3), -1 for none (the world's tool changer)
  activeTool = -1;
  bed = { temperature: 0, target: 0 };
  extruder = { temperature: 0, target: 0 };
  // motor angles (rad), as the emulated motors report them
  angles = [0, 0, 0];
  private origin: Vec4;
  private prev = { t: 0, pos: [0, 0, 0, 0] as Vec4 };
  private vel = { v: 0, dir: [1, 0, 0, 0] as Vec4 };

  constructor(profile: PrinterProfile) {
    this.profile = profile;
    // where the head is at power-on: the firmware can't know, the view
    // starts it mid-bed
    this.origin = [
      (Math.max(0, profile.min[0]) + profile.max[0]) / 2,
      (Math.max(0, profile.min[1]) + profile.max[1]) / 2,
      10, 0];
    this.prev.pos = [...this.origin];
  }

  /** The board's event records ([t s, type, unit, index, value]) */
  ingest(events: number[][]): void {
    for (const [t, type, unit, , value] of events) {
      if (type === EV_ANGLE && unit < 3) {
        this.angles[unit] = (value | 0) * 1e-5;
        if (t > this.time) this.time = Math.max(t, 1e-6);
      }
    }
    this.lay();
    const pos = this.livePosition();
    const dt = this.time - this.prev.t;
    if (dt >= 0.02) {
      const d = pos.map((v, i) => v - this.prev.pos[i]) as Vec4;
      const len = Math.hypot(d[0], d[1], d[2]);
      this.vel = { v: len / dt, dir: len > 1e-9 ? (d.map((v) => v / len) as Vec4) : [1, 0, 0, 0] };
      this.prev = { t: this.time, pos };
    }
  }

  /** The toolhead board's event records: the extruder's steps */
  ingestEboard(events: number[][]): void {
    for (const [, type, unit, index, value] of events) {
      if (type !== EV_GPIO_LEVEL || unit !== E_STEP.port) continue;
      if (index === E_DIR.pin) this.eDir = value ? 1 : -1;
      else if (index === E_STEP.pin && value) this.filament += this.eDir / E_STEPS_PER_MM;
    }
    this.lay();
  }

  // Lines where filament went in while the head moved
  private lay(): void {
    const pos = this.livePosition();
    if (!this.layFrom) {
      this.layFrom = pos;
      this.layE = this.filament;
      return;
    }
    const de = this.filament - this.layE;
    const dxy = Math.hypot(pos[0] - this.layFrom[0], pos[1] - this.layFrom[1]);
    if (dxy < LAY_MIN_XY_MM && Math.abs(pos[2] - this.layFrom[2]) < 0.05) return;
    if (de > LAY_MIN_E_MM) {
      const to: Vec4 = [...pos];
      const t = this.time;
      this.deposits.push({
        from: [this.layFrom[0], this.layFrom[1], this.layFrom[2]],
        to: [to[0], to[1], to[2]],
        move: { printTime: t, endTime: t, positionAt: () => ({ pos: to }) },
      });
    }
    this.layFrom = pos;
    this.layE = this.filament;
  }

  /** Klippy's objects (temperatures for the view) */
  applyStatus(st: Status): void {
    const temp = (o?: Record<string, unknown>) => Number(o?.temperature ?? 0);
    const bed = st['heater_bed'] ?? st['temperature_sensor bed'];
    if (bed) this.bed.temperature = temp(bed);
    if (st.extruder) this.extruder.temperature = temp(st.extruder);
    if (st.fan) this.fanSpeed = Number(st.fan.speed ?? 0);
  }

  // CoreXY: stepper_x is motor A (a = x + y), stepper_y motor B
  // (b = x - y). Measured on the emulated motors: A turns positive for a
  // positive a; B negative for a positive b (stepper_y's dir_pin is
  // inverted in the config, !motor1_dir); Z positive for up
  livePosition(): Vec4 {
    const rd = this.profile.rotationDistance;
    const a = (this.angles[0] / TAU) * rd.ab;
    const b = (-this.angles[1] / TAU) * rd.ab;
    const z = (this.angles[2] / TAU) * rd.z;
    return [this.origin[0] + (a + b) / 2, this.origin[1] + (a - b) / 2, this.origin[2] + z, 0];
  }

  liveVelocity(): { v: number; dir: Vec4 } {
    return this.vel;
  }
}

export class KlippyTransport implements Transport {
  private subs = new Set<(s: Status) => void>();
  private consoleSubs = new Set<(l: ConsoleLine) => void>();
  private last: Status = {};
  private send: (gcode: string) => void = () => {};
  // files added before klippy runs wait here
  private early: [string, string][] = [];
  private store: (name: string, text: string) => void = (n, t) => { this.early.push([n, t]); };
  private files: FileInfo[] = [];
  time = () => 0;

  /** Where G-code goes (klippy's terminal), once klippy runs */
  connect(send: (gcode: string) => void, store: (name: string, text: string) => void): void {
    this.send = send;
    this.store = store;
    for (const [n, t] of this.early.splice(0)) store(n, t);
  }

  /** A status from klippy: all the objects it publishes */
  push(st: Status): void {
    // The bed's thermistor is on the main board, its heater isn't emulated
    // yet: the panel's bed is the sensor, never heating
    const bedSensor = st['temperature_sensor bed'];
    if (bedSensor) st = { ...st, heater_bed: { temperature: bedSensor.temperature, target: 0, power: 0 } };
    const changed: Status = {};
    for (const [name, obj] of Object.entries(st)) {
      if (JSON.stringify(this.last[name]) !== JSON.stringify(obj)) changed[name] = obj;
    }
    this.last = { ...this.last, ...st };
    if (Object.keys(changed).length) this.subs.forEach((cb) => cb(changed));
  }

  /** The last status of one object */
  statusOf(name: string): Record<string, unknown> | undefined {
    return this.last[name];
  }

  /** A line of klippy's terminal */
  console(message: string, type: ConsoleLine['type'] = 'response'): void {
    const l: ConsoleLine = { time: this.time(), type, message };
    this.consoleSubs.forEach((cb) => cb(l));
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const gcode = (g: string) => {
      this.console(g, 'command');
      this.send(g);
      return 'ok';
    };
    switch (method) {
      case 'printer.gcode.script':
        return gcode(String(params.script ?? ''));
      case 'printer.emergency_stop':
        return gcode('M112');
      case 'printer.firmware_restart':
        return gcode('FIRMWARE_RESTART');
      case 'printer.print.pause':
        return gcode('PAUSE');
      case 'printer.print.resume':
        return gcode('RESUME');
      case 'printer.print.cancel':
        return gcode('CANCEL_PRINT');
      case 'server.files.list':
        return this.files;
      case 'server.files.upload': {
        // A file name klippy's SDCARD_PRINT_FILE takes as it is
        const name = String(params.filename ?? 'upload.gcode').replace(/[^\w.-]+/g, '_');
        const text = String(params.text ?? '');
        this.store(name, text);
        this.files = this.files.filter((f) => f.path !== name)
          .concat({ path: name, size: text.length, modified: Date.now() / 1000 });
        return `Added ${name}`;
      }
      case 'printer.print.start':
        // home first (the files a slicer writes for another printer may not)
        return gcode(`G28\nSDCARD_PRINT_FILE FILENAME="${String(params.filename)}"`);
      default:
        throw new Error(`${method}: not available on the emulated printer yet`);
    }
  }

  subscribe(cb: (status: Status) => void): () => void {
    this.subs.add(cb);
    if (Object.keys(this.last).length) cb(this.last);
    return () => this.subs.delete(cb);
  }

  onConsole(cb: (l: ConsoleLine) => void): () => void {
    this.consoleSubs.add(cb);
    return () => this.consoleSubs.delete(cb);
  }
}
