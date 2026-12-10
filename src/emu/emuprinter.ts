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
const TAU = Math.PI * 2;
const EV_ANGLE = 5;

export class EmulatedPrinter {
  profile: PrinterProfile;
  time = 0;
  deposits: never[] = [];
  fanSpeed = 0;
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
        if (t > this.time) this.time = t;
      }
    }
    const pos = this.livePosition();
    const dt = this.time - this.prev.t;
    if (dt >= 0.02) {
      const d = pos.map((v, i) => v - this.prev.pos[i]) as Vec4;
      const len = Math.hypot(d[0], d[1], d[2]);
      this.vel = { v: len / dt, dir: len > 1e-9 ? (d.map((v) => v / len) as Vec4) : [1, 0, 0, 0] };
      this.prev = { t: this.time, pos };
    }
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
  // (b = x - y). A positive step turns an emulated motor negative;
  // stepper_y's dir_pin is inverted in the config (!motor1_dir), so B
  // turns positive for a positive b
  livePosition(): Vec4 {
    const rd = this.profile.rotationDistance;
    const a = (-this.angles[0] / TAU) * rd.ab;
    const b = (this.angles[1] / TAU) * rd.ab;
    const z = (-this.angles[2] / TAU) * rd.z;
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
  time = () => 0;

  /** Where G-code goes (klippy's terminal), once klippy runs */
  connect(send: (gcode: string) => void): void {
    this.send = send;
  }

  /** A status from klippy: all the objects it publishes */
  push(st: Status): void {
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
        return [] as FileInfo[];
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
