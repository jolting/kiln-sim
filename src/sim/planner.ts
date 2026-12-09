// Motion planner: Klipper's model (klippy/toolhead.py) in short. Moves
// are straight lines in X, Y, Z, E with a trapezoid velocity profile;
// the speed at a corner comes from square_corner_velocity (junction
// deviation plus Klipper's centripetal limit); a lookahead queue sets
// each move's start, cruise and end speed. Committed moves have absolute
// start times, so the position at any time can be read back.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export type Vec4 = [number, number, number, number];

export interface Limits {
  maxVelocity: number; // mm/s
  maxAccel: number; // mm/s^2
  squareCornerVelocity: number; // mm/s
  maxZVelocity: number;
  maxZAccel: number;
}

export class Move {
  start: Vec4;
  end: Vec4;
  axesD: Vec4;
  moveD: number; // length of the XYZ path, or |E| for an extrude-only move
  axesR: Vec4; // axesD / moveD
  isKinematic: boolean;
  accel: number;
  junctionDeviation: number;
  maxCruiseV2: number;
  deltaV2: number;
  maxStartV2 = 0;
  // set by the planner
  startV = 0;
  cruiseV = 0;
  endV = 0;
  accelT = 0;
  cruiseT = 0;
  decelT = 0;
  printTime = 0; // absolute start, seconds of simulation time
  tag: unknown = undefined; // anything the caller attaches (line number, ...)

  constructor(start: Vec4, end: Vec4, speed: number, limits: Limits) {
    this.start = start;
    this.end = end;
    this.axesD = [end[0] - start[0], end[1] - start[1], end[2] - start[2], end[3] - start[3]];
    const xyz = Math.hypot(this.axesD[0], this.axesD[1], this.axesD[2]);
    let accel = limits.maxAccel;
    let velocity = Math.min(speed, limits.maxVelocity);
    if (xyz < 0.000000001) {
      // extrude-only move
      this.moveD = Math.abs(this.axesD[3]);
      this.isKinematic = false;
    } else {
      this.moveD = xyz;
      this.isKinematic = true;
      // Z limits scale with the Z share of the move (cartesian Z)
      const zRatio = Math.abs(this.axesD[2]) / xyz;
      if (zRatio > 0) {
        velocity = Math.min(velocity, limits.maxZVelocity / zRatio);
        accel = Math.min(accel, limits.maxZAccel / zRatio);
      }
    }
    const inv = this.moveD > 0 ? 1 / this.moveD : 0;
    this.axesR = [this.axesD[0] * inv, this.axesD[1] * inv, this.axesD[2] * inv, this.axesD[3] * inv];
    this.accel = accel;
    this.junctionDeviation =
      (limits.squareCornerVelocity ** 2 * (Math.SQRT2 - 1)) / limits.maxAccel;
    this.maxCruiseV2 = velocity * velocity;
    this.deltaV2 = 2 * this.moveD * accel;
  }

  // Klipper's Move.calc_junction (without the extruder's own limit)
  calcJunction(prev: Move): void {
    if (!this.isKinematic || !prev.isKinematic) return;
    let maxStartV2 = Math.min(
      this.maxCruiseV2,
      prev.maxCruiseV2,
      prev.maxStartV2 + prev.deltaV2,
    );
    const a = this.axesR;
    const p = prev.axesR;
    const cosTheta = -(a[0] * p[0] + a[1] * p[1] + a[2] * p[2]);
    const sinD2 = Math.sqrt(Math.max(0.5 * (1 - cosTheta), 0));
    const cosD2 = Math.sqrt(Math.max(0.5 * (1 + cosTheta), 0));
    const oneMinusSin = 1 - sinD2;
    if (oneMinusSin > 0 && cosD2 > 0) {
      const rJd = sinD2 / oneMinusSin;
      const moveJdV2 = rJd * this.junctionDeviation * this.accel;
      const pmoveJdV2 = rJd * prev.junctionDeviation * prev.accel;
      const quarterTan = (0.25 * sinD2) / cosD2;
      maxStartV2 = Math.min(
        maxStartV2,
        moveJdV2,
        pmoveJdV2,
        this.deltaV2 * quarterTan,
        prev.deltaV2 * quarterTan,
      );
    }
    this.maxStartV2 = maxStartV2;
  }

  setJunction(startV2: number, cruiseV2: number, endV2: number): void {
    const halfInvAccel = 0.5 / this.accel;
    const accelD = (cruiseV2 - startV2) * halfInvAccel;
    const decelD = (cruiseV2 - endV2) * halfInvAccel;
    const cruiseD = Math.max(this.moveD - accelD - decelD, 0);
    this.startV = Math.sqrt(startV2);
    this.cruiseV = Math.sqrt(cruiseV2);
    this.endV = Math.sqrt(endV2);
    this.accelT = accelD / ((this.startV + this.cruiseV) * 0.5 || 1);
    this.cruiseT = this.cruiseV > 0 ? cruiseD / this.cruiseV : 0;
    this.decelT = decelD / ((this.endV + this.cruiseV) * 0.5 || 1);
  }

  get duration(): number {
    return this.accelT + this.cruiseT + this.decelT;
  }

  get endTime(): number {
    return this.printTime + this.duration;
  }

  // Distance along the move and velocity at time t (relative to start)
  distanceAt(t: number): { d: number; v: number } {
    const a = this.accel;
    if (t <= 0) return { d: 0, v: this.startV };
    if (t < this.accelT) return { d: this.startV * t + 0.5 * a * t * t, v: this.startV + a * t };
    const accelD = this.startV * this.accelT + 0.5 * a * this.accelT * this.accelT;
    t -= this.accelT;
    if (t < this.cruiseT) return { d: accelD + this.cruiseV * t, v: this.cruiseV };
    const cruiseD = this.cruiseV * this.cruiseT;
    t -= this.cruiseT;
    if (t < this.decelT)
      return { d: accelD + cruiseD + this.cruiseV * t - 0.5 * a * t * t, v: this.cruiseV - a * t };
    return { d: this.moveD, v: this.endV };
  }

  positionAt(t: number): { pos: Vec4; v: number } {
    const { d, v } = this.distanceAt(t);
    const f = this.moveD > 0 ? Math.min(d / this.moveD, 1) : 1;
    const s = this.start;
    const ad = this.axesD;
    return {
      pos: [s[0] + ad[0] * f, s[1] + ad[1] * f, s[2] + ad[2] * f, s[3] + ad[3] * f],
      v,
    };
  }
}

// Lookahead queue plus the committed timeline
export class Planner {
  limits: Limits;
  private queue: Move[] = [];
  private committed: Move[] = []; // ordered by printTime, trimmed as time passes
  private lastEndTime = 0;
  private lastEndV2 = 0;
  // How much planned motion may be held back for lookahead (seconds)
  lookaheadTime = 2.0;
  onCommit?: (m: Move) => void;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  // The time the committed timeline reaches
  get committedUntil(): number {
    return this.lastEndTime;
  }

  get queuedTime(): number {
    let t = 0;
    for (const m of this.queue) t += m.moveD / Math.sqrt(m.maxCruiseV2 || 1);
    return t;
  }

  get pending(): number {
    return this.queue.length;
  }

  add(start: Vec4, end: Vec4, speed: number, tag?: unknown): Move | null {
    const m = new Move(start, end, speed, this.limits);
    if (m.moveD <= 0) return null;
    m.tag = tag;
    const prev = this.queue.length ? this.queue[this.queue.length - 1] : null;
    if (prev) m.calcJunction(prev);
    this.queue.push(m);
    if (this.queuedTime > this.lookaheadTime) this.flush(true);
    return m;
  }

  // Everything queued, ending at rest
  flushAll(): void {
    this.flush(false);
  }

  // Wait: nothing new starts before `time` (a dwell, a heater wait)
  delayUntil(time: number): void {
    this.flushAll();
    if (time > this.lastEndTime) this.lastEndTime = time;
  }

  private flush(lazy: boolean): void {
    const q = this.queue;
    if (!q.length) return;
    // Backward pass: the fastest each move may start so that the queue
    // can still stop at its end
    const n = q.length;
    const startV2 = new Array<number>(n);
    const endV2 = new Array<number>(n);
    let nextStartV2 = 0;
    for (let i = n - 1; i >= 0; i--) {
      const m = q[i];
      endV2[i] = nextStartV2;
      const reachable = nextStartV2 + m.deltaV2;
      startV2[i] = Math.min(m.maxStartV2, reachable);
      nextStartV2 = startV2[i];
    }
    // The first move starts where the committed timeline left off
    startV2[0] = Math.min(startV2[0], this.lastEndV2);
    if (!q[0].isKinematic) startV2[0] = 0;
    // Forward pass: what acceleration from the start allows
    for (let i = 0; i < n; i++) {
      const m = q[i];
      endV2[i] = Math.min(endV2[i], startV2[i] + m.deltaV2);
      if (i + 1 < n) startV2[i + 1] = Math.min(startV2[i + 1], endV2[i]);
    }
    // Lazy: keep the second half for lookahead (its speeds may still rise)
    const count = lazy ? Math.max(1, Math.floor(n / 2)) : n;
    for (let i = 0; i < count; i++) {
      const m = q[i];
      const peakV2 = (startV2[i] + endV2[i] + m.deltaV2) * 0.5;
      const cruiseV2 = Math.min(m.maxCruiseV2, peakV2);
      m.setJunction(startV2[i], cruiseV2, endV2[i]);
      m.printTime = this.lastEndTime;
      this.lastEndTime = m.endTime;
      this.lastEndV2 = endV2[i];
      this.committed.push(m);
      this.onCommit?.(m);
    }
    this.queue = q.slice(count);
    if (this.queue.length) this.queue[0].maxStartV2 = Math.min(this.queue[0].maxStartV2, this.lastEndV2);
    if (!lazy) this.lastEndV2 = 0;
  }

  // The move running at time t, or null when idle at t
  moveAt(t: number): Move | null {
    const c = this.committed;
    // drop moves that ended long ago (keep a little for lookback)
    while (c.length > 1 && c[0].endTime < t - 1) c.shift();
    let lo = 0;
    let hi = c.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const m = c[mid];
      if (t < m.printTime) hi = mid - 1;
      else if (t >= m.endTime) lo = mid + 1;
      else return m;
    }
    return null;
  }

  // The last committed position at or before t (when between moves)
  lastMoveBefore(t: number): Move | null {
    const c = this.committed;
    let best: Move | null = null;
    for (let i = c.length - 1; i >= 0; i--) {
      if (c[i].endTime <= t) {
        best = c[i];
        break;
      }
    }
    return best;
  }

  // Forget the moves not yet committed (cancel); committed ones still run
  dropQueued(): void {
    this.queue = [];
  }

  get busy(): boolean {
    return this.queue.length > 0;
  }

  reset(time: number): void {
    this.queue = [];
    this.committed = [];
    this.lastEndTime = time;
    this.lastEndV2 = 0;
  }
}
