// The simulated printers. Dimensions, motion limits and heater PIDs follow
// Kiln OS's configs (klipper/creator5/creator5.cfg, klipper/ad5x/ad5x.cfg); the thermal
// models are rough figures for a plausible heat-up, not measurements.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { HeaterModel } from './heater';
import type { Limits } from './planner';

export interface PrinterProfile {
  id: string;
  name: string;
  kinematics: 'corexy';
  min: [number, number, number];
  max: [number, number, number];
  limits: Limits;
  homingSpeed: [number, number, number];
  // where each axis homes to (its endstop's position)
  endstop: [number, number, number];
  // Z moves the bed (both printers: the bed drops as the print grows)
  extruder: HeaterModel;
  bed: HeaterModel;
  // motors: CoreXY A/B (X+Y, X-Y) and Z
  rotationDistance: { ab: number; z: number };
  fullSteps: number;
  microsteps: number;
  // Open-loop speed cap of Kiln's motor control (docs/creator5/klipper.md); 0 = none
  speedCap: number;
  screen: { w: number; h: number };
}

const nozzle = (maxTemp: number, pid: HeaterModel['pid']): HeaterModel => ({
  name: 'extruder',
  ambient: 25,
  heatRate: 4.0, // C/s at full power when cold
  lossRate: 0.009,
  maxTemp,
  pid,
});

export const PROFILES: PrinterProfile[] = [
  {
    id: 'creator5pro',
    name: 'Flashforge Creator 5 Pro',
    kinematics: 'corexy',
    min: [-5, -5, -10],
    max: [310, 260, 270],
    // klipper/creator5/creator5.cfg
    limits: {
      maxVelocity: 230,
      maxAccel: 5000,
      squareCornerVelocity: 9,
      maxZVelocity: 20,
      maxZAccel: 300,
    },
    homingSpeed: [40, 40, 5],
    endstop: [0, 0, 0],
    extruder: nozzle(310, { kp: 24.142, ki: 4.299, kd: 33.895 }),
    bed: {
      name: 'heater_bed',
      ambient: 25,
      heatRate: 0.9,
      lossRate: 0.006,
      maxTemp: 130,
      pid: { kp: 32.79, ki: 4.97, kd: 54.118 },
    },
    rotationDistance: { ab: 40.318, z: 8 / 2.4 },
    fullSteps: 200,
    microsteps: 16,
    speedCap: 219.5,
    screen: { w: 800, h: 480 },
  },
  {
    id: 'ad5x',
    name: 'Flashforge AD5X',
    kinematics: 'corexy',
    min: [-20, -20, -10],
    max: [225, 232, 220],
    // klipper/ad5x/ad5x.cfg
    limits: {
      maxVelocity: 600,
      maxAccel: 20000,
      squareCornerVelocity: 25,
      maxZVelocity: 25,
      maxZAccel: 500,
    },
    homingSpeed: [50, 50, 20],
    endstop: [220, 220, 220],
    extruder: nozzle(350, { kp: 20.651, ki: 1.48, kd: 72.021 }),
    bed: {
      name: 'heater_bed',
      ambient: 25,
      heatRate: 1.1,
      lossRate: 0.007,
      maxTemp: 130,
      pid: { kp: 32.79, ki: 4.97, kd: 54.118 },
    },
    rotationDistance: { ab: 40, z: 8 },
    fullSteps: 200,
    microsteps: 16,
    speedCap: 0,
    screen: { w: 800, h: 480 },
  },
];
