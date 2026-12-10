// SPDX-License-Identifier: GPL-3.0-or-later
// The Creator 5 Pro around its boards: where the head is, from the main
// board's motor angles (its motor model), and what that trips: the X
// switch on the main board, the Y switch on the toolhead board. The
// lockstep host calls update() before it lets the boards run on, so a
// switch changes within one step of the head reaching it.
//
// Copyright (C) 2026  Hunter Laux

const TAU = Math.PI * 2;

// Kiln OS creator5.cfg: the X switch on the main board's PA15 (high when
// pressed), the Y switch on the toolhead board's PA15 (low when pressed,
// "!eboard:PA15"); both at position 0
const PORT_A = 0;
const X_SWITCH = { port: PORT_A, pin: 15, pressed: 1 };
const Y_SWITCH = { port: PORT_A, pin: 15, pressed: 0 };

// The tool changer (Kiln OS creator5.cfg, toolchanger.cfg). On the heater
// board, per tool: the dock switch (tool in its dock) and the grip switch
// (tool held by the carriage's grip), all "^!": pressed reads low
const HEATER_PORT = { A: 0, B: 1, C: 2, D: 3 };
const pin = (name) => ({ port: HEATER_PORT[name[1]], pin: +name.slice(2), pressed: 0 });
const DOCK_SWITCH = ['PC12', 'PC4', 'PB14', 'PC5'].map(pin);
const GRIP_SWITCH = ['PC10', 'PB6', 'PD2', 'PA12'].map(pin);
// The carriage's grip motor on the toolhead board: manual_stepper
// gear_stepper, step PC14, dir PA2, 20 full steps x 16 per 0.00215841 mm;
// its endstop at the open end, !eboard:PC15 (pressed reads low)
const GRIP_STEP = { port: 2, pin: 14 }, GRIP_DIR = { port: 0, pin: 2 };
const GRIP_MM_PER_STEP = 0.00215841 / (20 * 16);
const GRIP_ENDSTOP = { port: 2, pin: 15, pressed: 0 };
const GRIP_CLOSED_MM = 0.04; // gripped past this (stock grips with +0.07)
const AT_DOCK_MM = 1.5;      // the carriage counts as at a dock within this
const EV_GPIO_LEVEL = 1;

export class C5World {
  /**
   * @param {object} o
   * @param {import('./kilnboard.js').KilnBoard} o.main  the main board (motors, X switch)
   * @param {import('./kilnboard.js').KilnBoard} o.eboard  the toolhead board (Y switch)
   * @param {number[]} [o.origin]  where the head is at power-on (mm): the firmware can't know
   * @param {{a: number, b: number, z: number}} [o.rd]  mm per motor turn (creator5.cfg)
   * @param {import('./kilnboard.js').KilnBoard} [o.heater]  the heater board (dock and grip switches):
   *   without it, no tool changer
   * @param {number[][]} [o.docks]  the carriage's X, Y at each tool's dock
   * @param {{noGrip?: boolean, missing?: number[]}} [o.faults]  faults to test with
   * @param {boolean} [o.forward]  keep the toolhead board's events for takeEboardEvents()
   */
  constructor({ main, eboard, heater, origin = [155, 130, 10], rd = { a: 40.318, b: 40.484, z: 8 / 2.4 },
                docks = [[297, 56], [297, 105], [297, 155], [297, 205]], faults = {}, forward = false }) {
    this.forward = forward;
    this.forwarded = [];
    this.main = main;
    this.eboard = eboard;
    this.heater = heater;
    this.origin = origin;
    this.rd = rd;
    this.switches = { x: null, y: null };
    // the tool changer: carriage positions at the four docks (the first
    // unit's, docs/creator5/stock-klipper.md), each tool in its dock
    this.docks = docks;
    this.tools = docks.map(() => ({ held: false, released: null }));
    // faults to test with: noGrip (closing the grip takes no tool),
    // missing: [n...] (those docks are empty)
    this.faults = { noGrip: false, missing: [], ...faults };
    this.grip = { mm: 0, dir: 1 };
    this.updates = 0;
    this.log = [];
  }

  // The toolhead board's outputs since the last update: the grip motor's
  // steps. (This reads the toolhead board's event ring: its only reader.)
  _gripSteps() {
    for (const [, type, port, index, value] of this._eboardEvents()) {
      if (type !== EV_GPIO_LEVEL) continue;
      if (port === GRIP_DIR.port && index === GRIP_DIR.pin) this.grip.dir = value ? 1 : -1;
      else if (port === GRIP_STEP.port && index === GRIP_STEP.pin && value) {
        this.grip.mm += this.grip.dir * GRIP_MM_PER_STEP;
      }
    }
  }

  // The toolhead board's events since the last update, kept for whoever
  // else wants them (the page: the extruder's steps), as the world is
  // their only reader
  _eboardEvents() {
    const evs = this.eboard.readEvents();
    if (this.forward) {
      for (const e of evs) this.forwarded.push(e);
      if (this.forwarded.length > 200000) this.forwarded.splice(0, this.forwarded.length - 200000);
    }
    return evs;
  }

  /** The toolhead board's events since the last call (forward: true) */
  takeEboardEvents() {
    return this.forwarded.splice(0);
  }

  _atDock(i, x, y) {
    const [dx, dy] = this.docks[i];
    return Math.abs(x - dx) < AT_DOCK_MM && Math.abs(y - dy) < AT_DOCK_MM;
  }

  // Tools follow the grip: closing it at a dock takes that dock's tool,
  // opening it at a dock leaves the held tool there
  _toolChanger(x, y) {
    if (!this.heater) {
      this._eboardEvents();
      return;
    }
    this._gripSteps();
    const closed = this.grip.mm > GRIP_CLOSED_MM;
    this.tools.forEach((t, i) => {
      const atDock = this._atDock(i, x, y);
      const missing = this.faults.missing.includes(i);
      if (!t.held && closed && atDock && t.released !== true && !this.faults.noGrip && !missing) {
        t.held = true;
        this.log.push(`T${i} gripped at its dock`);
      } else if (t.held && !closed && atDock) {
        t.held = false;
        t.released = true; // grip switch stays closed until the carriage leaves
        this.log.push(`T${i} released in its dock`);
      }
      if (t.released && !atDock) t.released = null;
      if (t.held && !closed && !atDock) {
        // the grip opened away from the docks: the tool would fall
        t.held = false;
        this.log.push(`T${i} DROPPED: grip opened at ${x.toFixed(1)}, ${y.toFixed(1)}`);
      }
      const inDock = (!t.held || atDock) && !missing;
      const gripped = t.held || t.released === true;
      this._set(`dock${i}`, this.heater, DOCK_SWITCH[i], inDock);
      this._set(`grip${i}`, this.heater, GRIP_SWITCH[i], gripped);
    });
    this._set('gripEnd', this.eboard, GRIP_ENDSTOP, this.grip.mm <= 0);
  }

  /** The tool on the carriage (0-3), or -1 */
  heldTool() {
    return this.tools.findIndex((t) => t.held);
  }

  /** The head (x, y) and the bed's height (z), in mm */
  position() {
    // CoreXY: stepper_x is motor A (a = x + y), stepper_y motor B
    // (b = x - y, its dir inverted in the config), as the 3D view has it
    const [ta, tb, tz] = this.main.motorAngles();
    const a = (ta / TAU) * this.rd.a;
    const b = (-tb / TAU) * this.rd.b;
    const z = (tz / TAU) * this.rd.z;
    return [this.origin[0] + (a + b) / 2, this.origin[1] + (a - b) / 2, this.origin[2] + z];
  }

  _set(name, board, sw, pressed) {
    // on change, and now and then anyway (a board's reset sets its inputs
    // back to their power-on levels)
    if (this.switches[name] === pressed && this.updates % 64) return;
    this.switches[name] = pressed;
    board.setInput(sw.port, sw.pin, pressed ? sw.pressed : 1 - sw.pressed);
  }

  /** Bring the boards' inputs up to the head's position */
  update() {
    this.updates++;
    const [x, y] = this.position();
    this._set('x', this.main, X_SWITCH, x <= 0);
    this._set('y', this.eboard, Y_SWITCH, y <= 0);
    this._toolChanger(x, y);
  }
}
