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

export class C5World {
  /**
   * @param {object} o
   * @param {import('./kilnboard.js').KilnBoard} o.main  the main board (motors, X switch)
   * @param {import('./kilnboard.js').KilnBoard} o.eboard  the toolhead board (Y switch)
   * @param {number[]} [o.origin]  where the head is at power-on (mm): the firmware can't know
   * @param {{a: number, b: number, z: number}} [o.rd]  mm per motor turn (creator5.cfg)
   */
  constructor({ main, eboard, origin = [155, 130, 10], rd = { a: 40.318, b: 40.484, z: 8 / 2.4 } }) {
    this.main = main;
    this.eboard = eboard;
    this.origin = origin;
    this.rd = rd;
    this.switches = { x: null, y: null };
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
    if (this.switches[name] === pressed) return;
    this.switches[name] = pressed;
    board.setInput(sw.port, sw.pin, pressed ? sw.pressed : 1 - sw.pressed);
  }

  /** Bring the boards' inputs up to the head's position */
  update() {
    const [x, y] = this.position();
    this._set('x', this.main, X_SWITCH, x <= 0);
    this._set('y', this.eboard, Y_SWITCH, y <= 0);
  }
}
