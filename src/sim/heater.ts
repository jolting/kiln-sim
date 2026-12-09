// A heater: a first-order thermal model (heat in from the element, loss to
// the room) under a PID controller with Klipper's control law
// (klippy/extras/heaters.py ControlPID: derivative on the measurement,
// integral clamped to what full power holds).
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export interface HeaterModel {
  name: string;
  ambient: number; // C
  // full power raises the temperature at this rate at ambient (C/s)
  heatRate: number;
  // loss per second per degree above ambient (1/s)
  lossRate: number;
  maxTemp: number;
  pid: { kp: number; ki: number; kd: number }; // Klipper's units (/255)
}

const PID_PARAM_BASE = 255;

export class Heater {
  model: HeaterModel;
  temperature: number;
  target = 0;
  power = 0;
  private prevTemp: number;
  private integ = 0;
  private derivSmooth = 0;

  constructor(model: HeaterModel) {
    this.model = model;
    this.temperature = model.ambient;
    this.prevTemp = model.ambient;
  }

  setTarget(t: number): void {
    if (t < 0 || t > this.model.maxTemp)
      throw new Error(
        `Requested temperature (${t.toFixed(1)}) out of range (0.0:${this.model.maxTemp.toFixed(1)})`,
      );
    this.target = t;
  }

  step(dt: number): void {
    const m = this.model;
    // controller
    if (this.target <= 0) {
      this.power = 0;
      this.integ = 0;
    } else {
      const kp = m.pid.kp / PID_PARAM_BASE;
      const ki = m.pid.ki / PID_PARAM_BASE;
      const kd = m.pid.kd / PID_PARAM_BASE;
      const err = this.target - this.temperature;
      const deriv = (this.temperature - this.prevTemp) / dt;
      this.derivSmooth += (deriv - this.derivSmooth) * Math.min(1, dt / 1.0);
      const integMax = ki > 0 ? 1 / ki : 0;
      let integ = this.integ + err * dt;
      integ = Math.max(0, Math.min(integMax, integ));
      let out = kp * err + ki * integ - kd * this.derivSmooth;
      out = Math.max(0, Math.min(1, out));
      // anti-windup as Klipper: keep the integral only when not saturated
      if (out > 0 && out < 1) this.integ = integ;
      this.power = out;
    }
    this.prevTemp = this.temperature;
    // plant
    const dT = m.heatRate * this.power - m.lossRate * (this.temperature - m.ambient);
    this.temperature += dT * dt;
  }

  // Reached the target (Klipper's M109/M190 wait: within 1 C above, or any above when cooling)
  atTarget(): boolean {
    if (this.target <= 0) return true;
    return this.temperature >= this.target - 1;
  }
}
