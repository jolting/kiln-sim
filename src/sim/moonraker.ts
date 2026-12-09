// The simulated printer behind a Moonraker-shaped interface: the status
// objects carry Klipper's names and fields (toolhead, extruder,
// heater_bed, fan, print_stats, virtual_sdcard, webhooks, motion_report,
// gcode_move), the methods Moonraker's names. The touchscreen panel talks
// only to a Transport, so a WebSocket transport to a real Moonraker can
// take this one's place.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { ConsoleLine, SimPrinter } from './printer';

export type Status = Record<string, Record<string, unknown>>;

export interface FileInfo {
  path: string;
  size: number;
  modified: number;
}

export interface Transport {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  // Full status first, then the fields that changed
  subscribe(cb: (status: Status) => void): () => void;
  onConsole(cb: (l: ConsoleLine) => void): () => void;
}

function round(v: number, d = 3): number {
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

export class SimMoonraker implements Transport {
  printer: SimPrinter;
  private subs = new Set<(s: Status) => void>();
  private consoleSubs = new Set<(l: ConsoleLine) => void>();
  private last: Status = {};

  constructor(printer: SimPrinter) {
    this.printer = printer;
    this.attach(printer);
  }

  // A new printer (another profile) behind the same transport
  attach(printer: SimPrinter): void {
    this.printer = printer;
    printer.onConsole = (l) => this.consoleSubs.forEach((cb) => cb(l));
    this.last = {};
  }

  status(): Status {
    const p = this.printer;
    const pos = p.livePosition();
    const vel = p.liveVelocity();
    const prof = p.profile;
    const homed = ['x', 'y', 'z'].filter((a) => p.homed.has(a as 'x')).join('');
    return {
      webhooks: { state: p.state, state_message: p.stateMessage },
      toolhead: {
        position: pos.map((v) => round(v)),
        homed_axes: homed,
        print_time: round(p.time, 2),
        max_velocity: p.planner.limits.maxVelocity,
        max_accel: p.planner.limits.maxAccel,
        square_corner_velocity: p.planner.limits.squareCornerVelocity,
        axis_minimum: [...prof.min, 0],
        axis_maximum: [...prof.max, 0],
      },
      motion_report: {
        live_position: pos.map((v) => round(v)),
        live_velocity: round(vel.v, 1),
        live_extruder_velocity: round(vel.v * vel.dir[3], 2),
      },
      gcode_move: {
        speed_factor: p.speedFactor,
        extrude_factor: p.extrudeFactor,
        absolute_coordinates: p.absolute,
        absolute_extrude: p.absoluteE,
        speed: round(p.speed * 60, 0),
      },
      extruder: {
        temperature: round(p.extruder.temperature, 1),
        target: p.extruder.target,
        power: round(p.extruder.power, 2),
      },
      heater_bed: {
        temperature: round(p.bed.temperature, 1),
        target: p.bed.target,
        power: round(p.bed.power, 2),
      },
      fan: { speed: round(p.fanSpeed, 2) },
      print_stats: {
        state: p.printState,
        filename: p.filename,
        print_duration: round(p.printDuration, 1),
        total_duration: round(p.totalDuration, 1),
        filament_used: round(p.filamentUsed, 1),
        message: p.printMessage,
        waiting_for: p.waiting,
      },
      virtual_sdcard: {
        progress: round(p.progress, 4),
        is_active: p.printState === 'printing',
      },
      display_status: { progress: round(p.progress, 4), message: p.printMessage },
    };
  }

  // Called by the app after each tick: send what changed
  publish(): void {
    const now = this.status();
    const diff: Status = {};
    for (const [obj, fields] of Object.entries(now)) {
      const prev = this.last[obj] || {};
      for (const [k, v] of Object.entries(fields)) {
        if (JSON.stringify(prev[k]) !== JSON.stringify(v)) (diff[obj] ||= {})[k] = v;
      }
    }
    this.last = now;
    if (Object.keys(diff).length) this.subs.forEach((cb) => cb(diff));
  }

  subscribe(cb: (s: Status) => void): () => void {
    this.subs.add(cb);
    cb(this.status());
    return () => this.subs.delete(cb);
  }

  onConsole(cb: (l: ConsoleLine) => void): () => void {
    this.consoleSubs.add(cb);
    return () => this.consoleSubs.delete(cb);
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const p = this.printer;
    switch (method) {
      case 'printer.objects.query':
        return { status: this.status() };
      case 'printer.gcode.script':
        p.runScript(String(params.script ?? ''));
        return 'ok';
      case 'printer.print.start':
        p.startPrint(String(params.filename));
        return 'ok';
      case 'printer.print.pause':
        p.pausePrint();
        return 'ok';
      case 'printer.print.resume':
        p.resumePrint();
        return 'ok';
      case 'printer.print.cancel':
        p.cancelPrint();
        return 'ok';
      case 'printer.emergency_stop':
        p.emergencyStop();
        return 'ok';
      case 'printer.firmware_restart':
        p.firmwareRestart();
        return 'ok';
      case 'server.files.list':
        return [...p.files.entries()].map(([path, text]): FileInfo => ({ path, size: text.length, modified: 0 }));
      case 'server.files.upload':
        p.addFile(String(params.filename), String(params.text));
        return 'ok';
      case 'server.gcode_store':
        return { gcode_store: p.console };
      default:
        throw new Error(`Method not found: ${method}`);
    }
  }
}
