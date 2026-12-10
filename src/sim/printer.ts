// The simulated printer: Klipper's G-code handling, toolhead, heaters, fan
// and print job on a simulated clock. Commands run ahead of the clock by
// the planner's lookahead, like Klipper's host does; tick() advances the
// clock.
//
// Deviation from Klipper, for usability: an unknown command is reported
// and skipped instead of stopping a print (slicer files call macros this
// printer doesn't have). PRINT_START/START_PRINT and PRINT_END/END_PRINT
// are built in.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import { GCommand, num, parseLine } from './gcode';
import { Heater } from './heater';
import { Limits, Move, Planner, Vec4 } from './planner';
import type { PrinterProfile } from './profiles';

export type PrintState = 'standby' | 'printing' | 'paused' | 'complete' | 'cancelled' | 'error';

// An extruded line; its timing is its move's (printTime, endTime)
export interface Deposit {
  from: [number, number, number];
  to: [number, number, number];
  move: Move;
}

export interface ConsoleLine {
  time: number;
  type: 'command' | 'response' | 'error';
  message: string;
}

interface FileJob {
  name: string;
  lines: string[];
  index: number;
  bytes: number;
  pos: number;
}

const FILAMENT_AREA = Math.PI * 0.875 * 0.875; // 1.75 mm filament

export class SimPrinter {
  profile: PrinterProfile;
  time = 0;
  planner: Planner;
  extruder: Heater;
  bed: Heater;
  fanSpeed = 0;
  state: 'ready' | 'shutdown' = 'ready';
  stateMessage = 'Printer is ready';
  homed = new Set<'x' | 'y' | 'z'>();
  // G-code state
  absolute = true;
  absoluteE = true;
  speed = 25; // mm/s (F/60)
  speedFactor = 1;
  extrudeFactor = 1;
  private commanded: Vec4; // toolhead position in printer coordinates
  private offset: Vec4 = [0, 0, 0, 0]; // G92 offsets (gcode = printer + offset... see gcodePosition)
  // input
  private scriptQueue: string[] = [];
  private job: FileJob | null = null;
  printState: PrintState = 'standby';
  printMessage = '';
  printDuration = 0;
  totalDuration = 0;
  filamentUsed = 0;
  private pauseRequested = false;
  private wait: { until: () => boolean; label: string } | null = null;
  files = new Map<string, string>();
  console: ConsoleLine[] = [];
  deposits: Deposit[] = [];
  onConsole?: (l: ConsoleLine) => void;
  onReset?: () => void;
  // the layer the deposits are on (for the view)
  layerHeight = 0.2;

  constructor(profile: PrinterProfile) {
    this.profile = profile;
    this.planner = new Planner({ ...profile.limits });
    this.extruder = new Heater(profile.extruder);
    this.bed = new Heater(profile.bed);
    // the carriage sits mid-bed, Z at its endstop's side, until homed
    const mx = (profile.min[0] + profile.max[0]) / 2;
    const my = (profile.min[1] + profile.max[1]) / 2;
    this.commanded = [mx, my, profile.max[2] * 0.5, 0];
  }

  /****************************************************************
   * Input
   ****************************************************************/

  // A script from the console or a panel button (one or more lines)
  runScript(script: string): void {
    for (const l of script.split('\n')) if (l.trim()) this.scriptQueue.push(l);
  }

  addFile(name: string, text: string): void {
    this.files.set(name, text);
  }

  startPrint(name: string): void {
    const text = this.files.get(name);
    if (text === undefined) throw new Error(`File ${name} not found`);
    if (this.state !== 'ready') throw new Error('Printer not ready');
    if (this.printState === 'printing' || this.printState === 'paused')
      throw new Error('Print already in progress');
    const lines = text.split('\n');
    // home first, as the screen says: a file may leave it to the printer
    if (!['x', 'y', 'z'].every((a) => this.homed.has(a as 'x'))) lines.unshift('G28');
    this.job = { name, lines, index: 0, bytes: text.length, pos: 0 };
    this.printState = 'printing';
    this.printMessage = '';
    this.printDuration = 0;
    this.totalDuration = 0;
    this.filamentUsed = 0;
    this.pauseRequested = false;
    this.deposits = [];
    this.lastFilename = name;
    this.onReset?.();
    this.log('response', `Starting print ${name}`);
  }

  pausePrint(): void {
    if (this.printState !== 'printing') return;
    this.pauseRequested = true;
  }

  resumePrint(): void {
    if (this.printState !== 'paused') return;
    this.printState = 'printing';
    this.pauseRequested = false;
  }

  cancelPrint(): void {
    if (this.printState !== 'printing' && this.printState !== 'paused') return;
    this.job = null;
    this.wait = null;
    this.planner.dropQueued();
    this.extruder.target = 0;
    this.bed.target = 0;
    this.fanSpeed = 0;
    this.printState = 'cancelled';
    this.log('response', 'Print cancelled');
  }

  emergencyStop(): void {
    this.shutdown('Shutdown due to M112 command');
  }

  // Klipper restarts; the heaters keep their heat, the toolhead stays
  // where it is, unhomed
  firmwareRestart(): void {
    this.commanded = this.livePosition();
    this.planner = new Planner({ ...this.profile.limits });
    this.planner.reset(this.time);
    this.extruder.target = 0;
    this.bed.target = 0;
    this.fanSpeed = 0;
    this.homed.clear();
    this.state = 'ready';
    this.stateMessage = 'Printer is ready';
    this.absolute = this.absoluteE = true;
    this.speed = 25;
    this.speedFactor = this.extrudeFactor = 1;
    this.offset = [0, 0, 0, 0];
    this.scriptQueue = [];
    this.wait = null;
    this.job = null;
    this.pauseRequested = false;
    if (this.printState === 'printing' || this.printState === 'paused') this.printState = 'cancelled';
    this.log('response', 'Klipper state: Ready');
  }

  private shutdown(msg: string): void {
    this.state = 'shutdown';
    this.stateMessage = msg;
    this.planner.reset(this.time);
    this.commanded = this.livePosition();
    this.extruder.target = 0;
    this.bed.target = 0;
    this.fanSpeed = 0;
    this.scriptQueue = [];
    this.wait = null;
    if (this.printState === 'printing' || this.printState === 'paused') {
      this.printState = 'error';
      this.printMessage = msg;
    }
    this.job = null;
    this.homed.clear();
    this.log('error', `!! ${msg}`);
  }

  /****************************************************************
   * Clock
   ****************************************************************/

  tick(dt: number): void {
    // heaters in steps of at most 0.1 s
    let left = dt;
    while (left > 0) {
      const h = Math.min(0.1, left);
      this.extruder.step(h);
      this.bed.step(h);
      left -= h;
    }
    this.time += dt;
    if (this.printState === 'printing' || this.printState === 'paused') {
      this.totalDuration += dt;
      if (this.printState === 'printing') this.printDuration += dt;
    }
    this.process();
  }

  private process(): void {
    // Run commands while the planner isn't too far ahead of the clock
    let guard = 0;
    while (guard++ < 5000) {
      if (this.wait) {
        if (!this.wait.until()) break;
        this.wait = null;
      }
      if (this.planner.committedUntil > this.time + 1.0) break;
      const line = this.nextLine();
      if (line === null) break;
      this.execute(line);
    }
    // Nothing more to read: let the queued moves run (Klipper's flush timer)
    if (!this.hasInput() && this.planner.busy && this.planner.committedUntil < this.time + 0.25)
      this.planner.flushAll();
    // Pause takes effect once the moves already planned have run
    if (this.pauseRequested && this.printState === 'printing') {
      this.planner.flushAll();
      if (this.planner.committedUntil <= this.time) {
        this.printState = 'paused';
        this.pauseRequested = false;
        this.log('response', 'Print paused');
      }
    }
    // Job finished
    if (this.job && this.job.index >= this.job.lines.length && !this.wait) {
      this.planner.flushAll();
      if (this.planner.committedUntil <= this.time) {
        this.log('response', `Done printing file ${this.job.name}`);
        this.job = null;
        this.printState = 'complete';
      }
    }
  }

  private hasInput(): boolean {
    if (this.scriptQueue.length) return true;
    return !!(this.job && this.printState === 'printing' && !this.pauseRequested && this.job.index < this.job.lines.length);
  }

  private nextLine(): string | null {
    if (this.scriptQueue.length) {
      const l = this.scriptQueue.shift()!;
      this.log('command', l);
      return l;
    }
    const j = this.job;
    if (j && this.printState === 'printing' && !this.pauseRequested && j.index < j.lines.length) {
      const l = j.lines[j.index++];
      j.pos += l.length + 1;
      return l;
    }
    return null;
  }

  /****************************************************************
   * Commands
   ****************************************************************/

  private execute(line: string): void {
    let c: GCommand | null;
    try {
      c = parseLine(line);
    } catch (e) {
      this.log('error', `!! ${(e as Error).message}`);
      return;
    }
    if (!c) return;
    if (this.state === 'shutdown' && !['FIRMWARE_RESTART', 'RESTART', 'M999', 'STATUS'].includes(c.cmd)) {
      this.log('error', `!! Printer is shutdown`);
      return;
    }
    try {
      this.dispatch(c);
    } catch (e) {
      const msg = (e as Error).message;
      this.log('error', `!! ${msg}`);
      if (this.job) {
        // An error ends a print, as in Klipper
        this.job = null;
        this.planner.dropQueued();
        this.printState = 'error';
        this.printMessage = msg;
      }
      this.scriptQueue = [];
    }
  }

  private dispatch(c: GCommand): void {
    const p = c.params;
    switch (c.cmd) {
      case 'G0':
      case 'G1':
        return this.cmdMove(p);
      case 'G2':
      case 'G3':
        return this.cmdArc(p, c.cmd === 'G2');
      case 'G17': // arcs in the XY plane (the only one here)
      case 'G21': // millimetres (the only unit here)
      case 'SET_PRESSURE_ADVANCE': // no effect on the simulated path
        return;
      case 'G4': {
        const ms = p.P !== undefined ? num(p, 'P') : num(p, 'S', 0) * 1000;
        this.planner.delayUntil(Math.max(this.planner.committedUntil, this.time) + ms / 1000);
        return;
      }
      case 'G28':
        return this.cmdHome(p);
      case 'G90':
        this.absolute = true;
        this.absoluteE = true;
        return;
      case 'G91':
        this.absolute = false;
        this.absoluteE = false;
        return;
      case 'M82':
        this.absoluteE = true;
        return;
      case 'M83':
        this.absoluteE = false;
        return;
      case 'G92': {
        const g = this.gcodePosition();
        const axes: [string, number][] = [['X', 0], ['Y', 1], ['Z', 2], ['E', 3]];
        let any = false;
        for (const [k, i] of axes) {
          if (p[k] !== undefined) {
            any = true;
            g[i] = num(p, k);
          }
        }
        if (!any) g[0] = g[1] = g[2] = g[3] = 0;
        for (let i = 0; i < 4; i++) this.offset[i] = g[i] - this.commanded[i];
        return;
      }
      case 'M104':
      case 'M109': {
        const t = num(p, 'S', 0);
        this.extruder.setTarget(t);
        if (c.cmd === 'M109' && t > 0) this.waitFor(() => this.extruder.atTarget(), 'extruder');
        return;
      }
      case 'M140':
      case 'M190': {
        const t = num(p, 'S', 0);
        this.bed.setTarget(t);
        if (c.cmd === 'M190' && t > 0) this.waitFor(() => this.bed.atTarget(), 'bed');
        return;
      }
      case 'SET_HEATER_TEMPERATURE': {
        const h = (p.HEATER || '').toLowerCase();
        const heater = h === 'extruder' ? this.extruder : h === 'heater_bed' ? this.bed : null;
        if (!heater) throw new Error(`Unknown heater '${p.HEATER}'`);
        heater.setTarget(num(p, 'TARGET', 0));
        return;
      }
      case 'TEMPERATURE_WAIT': {
        const s = (p.SENSOR || '').toLowerCase();
        const heater = s === 'extruder' ? this.extruder : s === 'heater_bed' ? this.bed : null;
        if (!heater) throw new Error(`Unknown sensor '${p.SENSOR}'`);
        const min = num(p, 'MINIMUM', -Infinity);
        const max = num(p, 'MAXIMUM', Infinity);
        this.waitFor(() => heater.temperature >= min && heater.temperature <= max, s);
        return;
      }
      case 'TURN_OFF_HEATERS':
        this.extruder.target = 0;
        this.bed.target = 0;
        return;
      case 'M106':
        this.fanSpeed = Math.max(0, Math.min(1, num(p, 'S', 255) / 255));
        return;
      case 'M107':
        this.fanSpeed = 0;
        return;
      case 'SET_FAN_SPEED':
        this.fanSpeed = Math.max(0, Math.min(1, num(p, 'SPEED', 0)));
        return;
      case 'M220':
        this.speedFactor = num(p, 'S', 100) / 100;
        return;
      case 'M221':
        this.extrudeFactor = num(p, 'S', 100) / 100;
        return;
      case 'M204': {
        const a = p.S !== undefined ? num(p, 'S') : Math.min(num(p, 'P', Infinity), num(p, 'T', Infinity));
        if (Number.isFinite(a)) this.setLimits({ maxAccel: a });
        return;
      }
      case 'SET_VELOCITY_LIMIT': {
        const l: Partial<Limits> = {};
        if (p.VELOCITY !== undefined) l.maxVelocity = num(p, 'VELOCITY');
        if (p.ACCEL !== undefined) l.maxAccel = num(p, 'ACCEL');
        if (p.SQUARE_CORNER_VELOCITY !== undefined) l.squareCornerVelocity = num(p, 'SQUARE_CORNER_VELOCITY');
        this.setLimits(l);
        // Klipper reports the limits only when asked (no parameters)
        if (Object.keys(p).length) return;
        const L = this.planner.limits;
        this.log(
          'response',
          `max_velocity: ${L.maxVelocity.toFixed(6)}\nmax_accel: ${L.maxAccel.toFixed(6)}\nsquare_corner_velocity: ${L.squareCornerVelocity.toFixed(6)}`,
        );
        return;
      }
      case 'M400':
        this.planner.flushAll();
        this.waitFor(() => this.planner.committedUntil <= this.time, 'moves');
        return;
      case 'M84':
      case 'M18':
        this.planner.flushAll();
        this.waitFor(() => {
          if (this.planner.committedUntil > this.time) return false;
          this.homed.clear();
          return true;
        }, 'moves');
        return;
      case 'M112':
        this.emergencyStop();
        return;
      case 'M117':
      case 'M118':
        this.printMessage = c.raw.replace(/^\s*M11[78]\s*/i, '');
        return;
      case 'M73':
      case 'M105':
      case 'M115':
      case 'G10':
      case 'G11':
      case 'G21':
      case 'G29':
      case 'M201':
      case 'M203':
      case 'M205':
      case 'M900':
      case 'BED_MESH_CALIBRATE':
      case 'BED_MESH_PROFILE':
      case 'BED_MESH_CLEAR':
      case 'EXCLUDE_OBJECT_DEFINE':
      case 'EXCLUDE_OBJECT_START':
      case 'EXCLUDE_OBJECT_END':
      case 'SET_PRESSURE_ADVANCE':
      case 'SET_RETRACTION':
        return; // accepted, no effect in the simulation
      case 'PRINT_START':
      case 'START_PRINT': {
        const bed = num(p, 'BED', num(p, 'BED_TEMP', 60));
        const ext = num(p, 'EXTRUDER', num(p, 'EXTRUDER_TEMP', num(p, 'HOTEND', 210)));
        this.runInline([`M140 S${bed}`, `M104 S${ext}`, 'G28', `M190 S${bed}`, `M109 S${ext}`]);
        return;
      }
      case 'PRINT_END':
      case 'END_PRINT':
        this.runInline(['M400', 'G91', 'G1 E-2 F1800', 'G1 Z5 F600', 'G90', 'TURN_OFF_HEATERS', 'M107']);
        return;
      case 'PAUSE':
        this.pausePrint();
        return;
      case 'RESUME':
        this.resumePrint();
        return;
      case 'CANCEL_PRINT':
        this.cancelPrint();
        return;
      case 'FIRMWARE_RESTART':
      case 'RESTART':
      case 'M999':
        this.firmwareRestart();
        return;
      case 'STATUS':
        this.log('response', `Klipper state: ${this.state === 'ready' ? 'Ready' : 'Shutdown'}`);
        return;
      case 'GET_POSITION': {
        const g = this.gcodePosition();
        this.log('response', `gcode: X:${g[0].toFixed(6)} Y:${g[1].toFixed(6)} Z:${g[2].toFixed(6)} E:${g[3].toFixed(6)}`);
        return;
      }
      case 'HELP':
        this.log('response', 'Simulated: G0 G1 G2 G3 G4 G17 G21 G28 G90 G91 G92 M82 M83 M84 M104 M106 M107 M109 M112 M117 M140 M190 M204 M220 M221 M400 SET_HEATER_TEMPERATURE SET_FAN_SPEED SET_VELOCITY_LIMIT TURN_OFF_HEATERS SET_PRESSURE_ADVANCE PRINT_START PRINT_END PAUSE RESUME CANCEL_PRINT FIRMWARE_RESTART GET_POSITION STATUS');
        return;
      default:
        if (/^T\d+$/.test(c.cmd)) return; // tool change: one tool in the simulation
        this.log('error', `Unknown command:"${c.cmd}" (skipped)`);
    }
  }

  // Lines that a macro expands to, run before anything else queued
  private runInline(lines: string[]): void {
    this.scriptQueue.unshift(...lines);
  }

  // As Klipper: moves already queued keep the limits they were made with
  // (Move copies them), so no flush; slicers change them thousands of times
  private setLimits(l: Partial<Limits>): void {
    Object.assign(this.planner.limits, l);
  }

  private waitFor(until: () => boolean, label: string): void {
    this.planner.flushAll();
    this.wait = {
      label,
      until: () => {
        if (!until()) return false;
        // moves after the wait start now, not in the past
        this.planner.delayUntil(this.time);
        return true;
      },
    };
  }

  get waiting(): string | null {
    return this.wait ? this.wait.label : null;
  }

  private gcodePosition(): Vec4 {
    const c = this.commanded;
    const o = this.offset;
    return [c[0] + o[0], c[1] + o[1], c[2] + o[2], c[3] + o[3]];
  }

  // G2 (clockwise) / G3: an arc in the XY plane around the start + (I, J),
  // as 1 mm moves (Klipper's gcode_arcs), Z and E spread along it
  private cmdArc(p: Record<string, string>, clockwise: boolean): void {
    if (p.I === undefined && p.J === undefined) throw new Error('G2/G3 needs I and J (R is not supported)');
    const g = this.gcodePosition();
    const end = [0, 1, 2].map((i) => {
      const k = 'XYZ'[i];
      if (p[k] === undefined) return g[i];
      return this.absolute ? num(p, k) : g[i] + num(p, k);
    });
    const cx = g[0] + num(p, 'I', 0), cy = g[1] + num(p, 'J', 0);
    const r = Math.hypot(g[0] - cx, g[1] - cy);
    const a0 = Math.atan2(g[1] - cy, g[0] - cx);
    let sweep = Math.atan2(end[1] - cy, end[0] - cx) - a0;
    if (clockwise) { while (sweep >= -1e-9) sweep -= 2 * Math.PI; }
    else { while (sweep <= 1e-9) sweep += 2 * Math.PI; }
    const n = Math.max(1, Math.floor(Math.hypot(Math.abs(sweep) * r, end[2] - g[2]) / 1.0));
    const eRaw = p.E === undefined ? 0
      : this.absoluteE ? num(p, 'E') - g[3] / this.extrudeFactor : num(p, 'E');
    const saved = [this.absolute, this.absoluteE];
    this.absolute = true;
    this.absoluteE = false;
    try {
      for (let k = 1; k <= n; k++) {
        const a = a0 + (sweep * k) / n;
        const seg: Record<string, string> = {
          X: String(k === n ? end[0] : cx + r * Math.cos(a)),
          Y: String(k === n ? end[1] : cy + r * Math.sin(a)),
          Z: String(g[2] + ((end[2] - g[2]) * k) / n),
        };
        if (p.E !== undefined) seg.E = String(eRaw / n);
        if (k === 1 && p.F !== undefined) seg.F = p.F;
        this.cmdMove(seg);
      }
    } finally {
      [this.absolute, this.absoluteE] = saved;
    }
  }

  private cmdMove(p: Record<string, string>): void {
    const g = this.gcodePosition();
    const axes: [string, number][] = [['X', 0], ['Y', 1], ['Z', 2]];
    for (const [k, i] of axes) {
      if (p[k] !== undefined) {
        const v = num(p, k);
        g[i] = this.absolute ? v : g[i] + v;
      }
    }
    if (p.E !== undefined) {
      const v = num(p, 'E') * this.extrudeFactor;
      g[3] = this.absoluteE ? v : g[3] + v;
    }
    if (p.F !== undefined) {
      const f = num(p, 'F');
      if (f <= 0) throw new Error(`Invalid speed in '${p.F}'`);
      this.speed = f / 60;
    }
    const target: Vec4 = [g[0] - this.offset[0], g[1] - this.offset[1], g[2] - this.offset[2], g[3] - this.offset[3]];
    const start = this.commanded;
    const moved = [0, 1, 2].filter((i) => Math.abs(target[i] - start[i]) > 1e-9);
    if (moved.length) {
      const names = ['x', 'y', 'z'] as const;
      const missing = moved.filter((i) => !this.homed.has(names[i]));
      if (missing.length) throw new Error(`Must home axis first: ${target.slice(0, 3).map((v) => v.toFixed(3)).join(' ')} [${target[3].toFixed(3)}]`);
      for (const i of moved) {
        if (target[i] < this.profile.min[i] - 1e-6 || target[i] > this.profile.max[i] + 1e-6)
          throw new Error(`Move out of range: ${target.slice(0, 3).map((v) => v.toFixed(3)).join(' ')} [${target[3].toFixed(3)}]`);
      }
    }
    const de = target[3] - start[3];
    if (moved.length === 0 && Math.abs(de) < 1e-9) return;
    this.queueMove(start, target, this.speed * this.speedFactor, de > 0 && moved.length > 0);
    if (de > 0) this.filamentUsed += de;
  }

  private queueMove(start: Vec4, end: Vec4, speed: number, extrudes: boolean): void {
    if (!this.planner.busy && this.planner.committedUntil < this.time) this.planner.delayUntil(this.time + 0.05);
    const m = this.planner.add([...start] as Vec4, [...end] as Vec4, speed);
    this.commanded = [...end] as Vec4;
    if (m && extrudes) {
      // width from the extruded volume over a layer-high line
      this.deposits.push({
        from: [start[0], start[1], start[2]],
        to: [end[0], end[1], end[2]],
        move: m,
      });
    }
  }

  private cmdHome(p: Record<string, string>): void {
    const want: ('x' | 'y' | 'z')[] = [];
    for (const a of ['X', 'Y', 'Z'] as const) if (p[a] !== undefined) want.push(a.toLowerCase() as 'x' | 'y' | 'z');
    const axes = want.length ? want : (['x', 'y', 'z'] as const).slice();
    const idx = { x: 0, y: 1, z: 2 };
    for (const a of axes) {
      const i = idx[a];
      const target = [...this.commanded] as Vec4;
      target[i] = this.profile.endstop[i];
      if (Math.abs(target[i] - this.commanded[i]) > 1e-6)
        this.queueMove(this.commanded, target, this.profile.homingSpeed[i], false);
      this.homed.add(a);
    }
    // Klipper's homing waits for the moves before it reports
    this.planner.flushAll();
  }

  /****************************************************************
   * State
   ****************************************************************/

  livePosition(t = this.time): Vec4 {
    const m = this.planner.moveAt(t);
    if (m) return m.positionAt(t - m.printTime).pos;
    const last = this.planner.lastMoveBefore(t);
    if (last) return [...last.end] as Vec4;
    return [...this.commanded] as Vec4;
  }

  liveVelocity(t = this.time): { v: number; dir: Vec4 } {
    const m = this.planner.moveAt(t);
    if (!m) return { v: 0, dir: [0, 0, 0, 0] };
    return { v: m.positionAt(t - m.printTime).v, dir: m.axesR };
  }

  get progress(): number {
    return this.job ? this.job.pos / Math.max(1, this.job.bytes) : this.printState === 'complete' ? 1 : 0;
  }

  get filename(): string {
    return this.job?.name ?? this.lastFilename;
  }
  private lastFilename = '';

  private log(type: ConsoleLine['type'], message: string): void {
    const l = { time: this.time, type, message };
    this.console.push(l);
    if (this.console.length > 500) this.console.shift();
    this.onConsole?.(l);
  }

  get filamentArea(): number {
    return FILAMENT_AREA;
  }
}
