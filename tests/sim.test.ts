import { describe, expect, it } from 'vitest';
import { parseLine } from '../src/sim/gcode';
import { Heater } from '../src/sim/heater';
import { Move, Planner } from '../src/sim/planner';
import { SimPrinter } from '../src/sim/printer';
import { PROFILES } from '../src/sim/profiles';
import { calibrationCube } from '../src/sim/samples';

const limits = { maxVelocity: 200, maxAccel: 1000, squareCornerVelocity: 5, maxZVelocity: 10, maxZAccel: 100 };

function run(p: SimPrinter, seconds: number, dt = 0.05) {
  for (let t = 0; t < seconds; t += dt) p.tick(dt);
}

describe('gcode', () => {
  it('parses classic and extended commands', () => {
    expect(parseLine('G1 X10.5 Y-2 E0.1 F1200 ; move')).toEqual({
      cmd: 'G1',
      params: { X: '10.5', Y: '-2', E: '0.1', F: '1200' },
      raw: 'G1 X10.5 Y-2 E0.1 F1200 ; move',
    });
    expect(parseLine('G1X5Y6')?.params).toEqual({ X: '5', Y: '6' });
    expect(parseLine('set_fan_speed SPEED=0.5')?.params).toEqual({ SPEED: '0.5' });
    expect(parseLine('; only a comment')).toBeNull();
    expect(parseLine('N10 G28*55')?.cmd).toBe('G28');
  });
});

describe('planner', () => {
  it('times a lone move as a trapezoid', () => {
    const m = new Move([0, 0, 0, 0], [100, 0, 0, 0], 100, limits);
    m.setJunction(0, 100 * 100, 0);
    // accel 0->100 at 1000: 0.1 s and 5 mm, same down, 90 mm at 100 mm/s
    expect(m.accelT).toBeCloseTo(0.1, 6);
    expect(m.decelT).toBeCloseTo(0.1, 6);
    expect(m.cruiseT).toBeCloseTo(0.9, 6);
    expect(m.positionAt(m.duration).pos[0]).toBeCloseTo(100, 6);
    expect(m.positionAt(0.1).pos[0]).toBeCloseTo(5, 6);
  });

  it('keeps speed through a straight junction and slows at a right angle', () => {
    const p = new Planner(limits);
    p.add([0, 0, 0, 0], [50, 0, 0, 0], 100);
    const straight = p.add([50, 0, 0, 0], [100, 0, 0, 0], 100)!;
    const corner = p.add([100, 0, 0, 0], [100, 50, 0, 0], 100)!;
    p.flushAll();
    expect(straight.startV).toBeCloseTo(100, 3);
    // 90 degrees at scv 5: about 5 mm/s (Klipper's junction deviation)
    expect(corner.startV).toBeGreaterThan(4);
    expect(corner.startV).toBeLessThan(6);
    expect(corner.endV).toBe(0);
  });

  it('commits a continuous timeline', () => {
    const p = new Planner(limits);
    const moves = [];
    for (let i = 0; i < 200; i++) moves.push(p.add([i, 0, 0, 0], [i + 1, 0, 0, 0], 50)!);
    p.flushAll();
    for (let i = 1; i < moves.length; i++) {
      expect(moves[i].printTime).toBeCloseTo(moves[i - 1].endTime, 9);
      expect(moves[i].startV).toBeCloseTo(moves[i - 1].endV, 6);
    }
    expect(moves[moves.length - 1].endV).toBe(0);
    for (const m of moves) expect(m.cruiseV).toBeLessThanOrEqual(50 + 1e-9);
  });
});

describe('heater', () => {
  it('reaches a target and holds it', () => {
    const h = new Heater(PROFILES[0].extruder);
    h.setTarget(220);
    let reached = -1;
    let peak = 0;
    for (let t = 0; t < 600; t += 0.1) {
      h.step(0.1);
      peak = Math.max(peak, h.temperature);
      if (reached < 0 && h.atTarget()) reached = t;
    }
    expect(reached).toBeGreaterThan(20);
    expect(reached).toBeLessThan(180);
    expect(h.temperature).toBeGreaterThan(217);
    expect(h.temperature).toBeLessThan(223);
    expect(peak).toBeLessThan(235);
  });
  it('refuses a target above max_temp', () => {
    const h = new Heater(PROFILES[0].extruder);
    expect(() => h.setTarget(400)).toThrow(/out of range/);
  });
});

describe('printer', () => {
  it('refuses moves before homing and out of range', () => {
    const p = new SimPrinter(PROFILES[0]);
    p.runScript('G1 X10');
    run(p, 0.2);
    expect(p.console.some((l) => /Must home axis first/.test(l.message))).toBe(true);
    p.runScript('G28\nG1 X400');
    run(p, 60); // Z homes at 5 mm/s on the Creator 5
    expect(p.console.some((l) => /Move out of range/.test(l.message))).toBe(true);
  });

  it('homes and moves to where it was told', () => {
    const p = new SimPrinter(PROFILES[0]);
    p.runScript('G28\nG1 X100 Y80 Z10 F6000');
    run(p, 60);
    const pos = p.livePosition();
    expect(pos[0]).toBeCloseTo(100, 6);
    expect(pos[1]).toBeCloseTo(80, 6);
    expect(pos[2]).toBeCloseTo(10, 6);
  });

  it('prints a cube to completion, heating first', () => {
    const prof = PROFILES[1];
    const p = new SimPrinter(prof);
    p.addFile('cube.gcode', calibrationCube(110, 110, 10, 1));
    p.startPrint('cube.gcode');
    let waited = false;
    for (let t = 0; t < 60 && !waited; t += 0.1) {
      p.tick(0.1);
      waited = p.waiting !== null;
    }
    expect(p.printState).toBe('printing');
    expect(waited).toBe(true);
    run(p, 900, 0.1);
    if (p.printState !== 'complete') console.log(p.time, p.printState, JSON.stringify(p.console.slice(-6)));
    expect(p.printState).toBe('complete');
    expect(p.deposits.length).toBeGreaterThan(20);
    expect(p.filamentUsed).toBeGreaterThan(10);
    expect(p.extruder.target).toBe(0);
  });

  it('shuts down on M112 and comes back on FIRMWARE_RESTART', () => {
    const p = new SimPrinter(PROFILES[0]);
    p.runScript('M104 S200\nM112');
    run(p, 0.2);
    expect(p.state).toBe('shutdown');
    expect(p.extruder.target).toBe(0);
    p.runScript('G28');
    run(p, 0.2);
    expect(p.console.some((l) => /Printer is shutdown/.test(l.message))).toBe(true);
    p.runScript('FIRMWARE_RESTART');
    run(p, 0.2);
    expect(p.state).toBe('ready');
  });
});

describe('arcs', () => {
  it('runs a G3 half circle as short moves ending at its end point', () => {
    const p = new SimPrinter(PROFILES[0]);
    p.addFile('arc.gcode', 'G90\nG1 X100 Y100 F6000\nG3 X120 Y100 I10 J0 E1\n');
    run(p, 0.2);
    p.startPrint('arc.gcode'); // homes first (Z at 5 mm/s: up to a minute)
    for (let i = 0; i < 1200 && p.printState === 'printing'; i++) p.tick(0.1);
    expect(p.printState).toBe('complete');
    const pos = p.livePosition();
    expect(pos[0]).toBeCloseTo(120, 3);
    expect(pos[1]).toBeCloseTo(100, 3);
    // the half circle went through y = 90 (counter-clockwise from x = 100)
    expect(Math.min(...p.deposits.map((d) => d.from[1]))).toBeLessThan(91);
  });
});
