// The Flashforge Creator 5 Pro, built procedurally: a gray enclosure with a
// glass door and a smoked hood, a CoreXY gantry whose beam runs left to
// right and moves in Y, a bed lifted by three lead screws (two at the front,
// one at the back), and four tool heads: one on the carriage, the others
// parked in the docks along the back wall.
//
// Printer coordinates (X right, Y back, Z up) map to three as x = X,
// y = height, z = -Y. The nozzle sits at a fixed height (nozzleY); the bed
// drops by Z below it, as on the real machine.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { PrinterProfile } from '../sim/profiles';

const C = {
  body: 0x60656d,
  bodyDark: 0x2c2f35,
  black: 0x17191d,
  rail: 0xaab1bc,
  beam: 0x1d2025,
  bedPlate: 0x3a3e45,
  bedSurface: 0xb8924f, // textured PEI
  belt: 0x0e0f12,
  brass: 0xc9a14a,
  silver: 0xc4c8ce,
  screw: 0x9aa1ab,
  tube: 0x121417,
  ptfe: 0xe8eaec,
  headShell: 0xb4b8be, // the tool heads' light gray covers
  bedFrame: 0x9a9ea6, // the plastic protector around the bed
  magnet: 0x4a3a34,
  accent: 0x88c0d0,
};

const SPOOLS = [0xd2702e, 0x5d7a55, 0x8f84d6, 0xc3c5c8];

// Merges static geometry per material into one mesh each
class Batch {
  private parts = new Map<THREE.Material, THREE.BufferGeometry[]>();

  add(geom: THREE.BufferGeometry, mat: THREE.Material, matrix?: THREE.Matrix4): void {
    if (matrix) geom.applyMatrix4(matrix);
    const list = this.parts.get(mat) ?? [];
    list.push(geom);
    this.parts.set(mat, list);
  }

  // An axis-aligned box from printer-coordinate extents
  box(mat: THREE.Material, x0: number, x1: number, y0: number, y1: number, h0: number, h1: number): void {
    const g = new THREE.BoxGeometry(Math.abs(x1 - x0), Math.abs(h1 - h0), Math.abs(y1 - y0));
    g.translate((x0 + x1) / 2, (h0 + h1) / 2, -(y0 + y1) / 2);
    this.add(g, mat);
  }

  // A vertical cylinder at printer X, Y from height h0 to h1
  cyl(mat: THREE.Material, r: number, X: number, Y: number, h0: number, h1: number, seg = 12): void {
    const g = new THREE.CylinderGeometry(r, r, h1 - h0, seg);
    g.translate(X, (h0 + h1) / 2, -Y);
    this.add(g, mat);
  }

  // A geometry placed at a three-space position with a rotation
  place(geom: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): void {
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
      new THREE.Vector3(1, 1, 1),
    );
    this.add(geom, mat, m);
  }

  into(group: THREE.Object3D, renderOrder = 0): void {
    for (const [mat, list] of this.parts) {
      const geoms = list.map((g) => (g.index ? g.toNonIndexed() : g));
      for (const g of geoms) for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
      const merged = mergeGeometries(geoms, false);
      if (!merged) continue;
      const mesh = new THREE.Mesh(merged, mat);
      mesh.renderOrder = renderOrder;
      group.add(mesh);
    }
    this.parts.clear();
  }
}

function mat(color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });
}

function glass(color: number, opacity: number) {
  return new THREE.MeshStandardMaterial({
    color,
    transparent: true,
    opacity,
    roughness: 0.08,
    metalness: 0.1,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

// A fan: a frame ring and blades turning about the local y axis
function makeFan(radius: number, frameM: THREE.Material, bladeM: THREE.Material, blades = 7): { fan: THREE.Group; rotor: THREE.Group } {
  const fan = new THREE.Group();
  const b = new Batch();
  b.add(new THREE.TorusGeometry(radius, radius * 0.1, 6, 24).rotateX(Math.PI / 2), frameM);
  b.add(new THREE.CylinderGeometry(radius * 0.3, radius * 0.3, radius * 0.22, 14), frameM);
  // two cross struts
  b.add(new THREE.BoxGeometry(radius * 2, radius * 0.06, radius * 0.08).translate(0, -radius * 0.14, 0), frameM);
  b.add(new THREE.BoxGeometry(radius * 0.08, radius * 0.06, radius * 2).translate(0, -radius * 0.14, 0), frameM);
  b.into(fan);
  const rotor = new THREE.Group();
  const bb = new Batch();
  for (let i = 0; i < blades; i++) {
    const g = new THREE.BoxGeometry(radius * 0.32, radius * 0.05, radius * 0.66);
    g.rotateZ(0.45);
    g.translate(0, 0, radius * 0.55);
    g.rotateY((i / blades) * Math.PI * 2);
    bb.add(g, bladeM);
  }
  bb.into(rotor);
  fan.add(rotor);
  return { fan, rotor };
}

export class Creator5Model {
  root = new THREE.Group();
  bed = new THREE.Group();
  beam = new THREE.Group();
  head = new THREE.Group();
  bedHeat: THREE.MeshStandardMaterial;
  nozzleTip: THREE.MeshStandardMaterial;
  fanBlades!: THREE.Group;
  nozzleY: number;

  private profile: PrinterProfile;
  private docked: THREE.Group[] = [];
  private dockTubes: THREE.Mesh[] = [];
  private chamberFans: THREE.Group[] = [];
  private pulleys: THREE.Group[] = [];
  private belts: THREE.Mesh[] = [];
  private activeTube!: THREE.Mesh;
  private tubeAt = new THREE.Vector3(NaN, NaN, NaN);
  private activeTop = new THREE.Vector3(0, 82, 0); // the held tool's coupler
  private activeTool = new THREE.Group(); // the tool on the carriage
  private tubeM = mat(C.tube, { roughness: 0.7, metalness: 0 });
  private M = {
    body: mat(C.body, { metalness: 0.35, roughness: 0.5 }),
    bodyDark: mat(C.bodyDark, { metalness: 0.3, roughness: 0.5 }),
    black: mat(C.black, { roughness: 0.55, metalness: 0.15 }),
    rail: mat(C.rail, { metalness: 0.85, roughness: 0.25 }),
    beam: mat(C.beam, { metalness: 0.5, roughness: 0.4 }),
    brass: mat(C.brass, { metalness: 0.9, roughness: 0.3 }),
    silver: mat(C.silver, { metalness: 0.85, roughness: 0.3 }),
    screw: mat(C.screw, { metalness: 0.9, roughness: 0.3 }),
    ptfe: mat(C.ptfe, { roughness: 0.4, metalness: 0 }),
    shell: mat(C.headShell, { roughness: 0.45, metalness: 0.05 }),
    fanBlade: mat(0x4a505a, { roughness: 0.5 }),
  };

  // layout (printer coordinates, mm)
  private X0: number; // inner chamber walls
  private X1: number;
  private Yf: number;
  private Yb: number;
  private readonly BASE = 60; // top of the base cabinet
  private LOW: number; // top of the lower body, where the hood sits
  private TOP: number; // top of the hood
  private railY: number; // height of the XY rails and the beam
  private readonly BEAM_DY = 44; // beam center behind the nozzle, in Y
  private dockX: number[];
  private dockY: number; // docked heads' center
  private hA: number; // belt planes
  private hB: number;
  private motorY: number;
  private idlerY: number;
  private beltXL: number;
  private beltXR: number;

  constructor(profile: PrinterProfile) {
    this.profile = profile;
    const [x0, y0] = profile.min;
    const [x1, y1, zMax] = profile.max;
    this.X0 = x0 - 45;
    this.X1 = x1 + 50;
    this.Yf = y0 - 55;
    this.Yb = y1 + 140; // room for the docks at the back
    this.nozzleY = this.BASE + 35 + zMax;
    this.LOW = this.nozzleY + 10;
    this.railY = this.nozzleY + 108;
    this.TOP = this.LOW + 225;
    const span = x1 - x0;
    this.dockX = [0, 1, 2, 3].map((i) => x0 + 45 + (i * (span - 90)) / 3);
    this.dockY = y1 + 90;
    this.hA = this.railY + 18;
    this.hB = this.railY + 28;
    this.motorY = this.Yb - 22;
    this.idlerY = this.Yf + 20;
    this.beltXL = this.X0 + 20;
    this.beltXR = this.X1 - 20;
    this.bedHeat = mat(C.bedSurface, { roughness: 0.85, metalness: 0.15, emissive: new THREE.Color(0xff3300), emissiveIntensity: 0 });
    this.nozzleTip = mat(C.brass, { metalness: 0.9, roughness: 0.25, emissive: new THREE.Color(0xff4500), emissiveIntensity: 0 });

    this.buildEnclosure();
    this.buildChamber();
    this.buildBed();
    this.buildGantry();
    this.buildHeads();
    this.buildSpools();
    this.root.add(this.bed, this.beam, this.head);
  }

  private buildEnclosure(): void {
    const { X0, X1, Yf, Yb, BASE, LOW, TOP, M } = this;
    const b = new Batch();
    const t = 22; // corner post size
    const OX0 = X0 - t;
    const OX1 = X1 + t;
    const OYf = Yf - 4;
    const OYb = Yb + 4;
    const band = 46; // the gray band over the door
    // base cabinet and feet
    b.box(M.body, OX0, OX1, OYf, OYb, 10, BASE);
    b.box(M.bodyDark, OX0 + 6, OX1 - 6, OYf - 1, OYf + 2, 16, BASE - 8);
    for (const x of [OX0 + 30, OX1 - 30]) for (const y of [OYf + 30, OYb - 30]) b.cyl(M.black, 14, x, y, 0, 10, 12);
    // corner posts of the lower body
    for (const x of [OX0 + t / 2, OX1 - t / 2]) for (const y of [OYf + t / 2, OYb - t / 2]) b.box(M.body, x - t / 2, x + t / 2, y - t / 2, y + t / 2, BASE, LOW);
    // Klipper's axes against the cabinet (Flashforge's drawings): the door
    // and the screen face +X, with the docks (+Y) to the door's right; the
    // -Y face is a closed panel with the chamber exhaust fan; the spools,
    // filament inlets and power socket are on +Y
    // top rim of the lower body; the band over the door on +X
    b.box(M.body, OX0, OX1, OYf, OYf + t, LOW - 16, LOW);
    b.box(M.body, OX0, OX1, OYb - t, OYb, LOW - 16, LOW);
    b.box(M.body, OX0, X0, OYf, OYb, LOW - 16, LOW);
    b.box(M.body, OX1 - 30, OX1, OYf, OYb, LOW - band, LOW);
    // the closed panels: -Y and +Y (the back wall); -X is plexiglass
    b.box(M.body, X0, X1, OYf, Yf, BASE, LOW - 16);
    b.box(M.body, X0, X1, Yb, OYb, BASE, LOW - 16);
    // the -Y panel's exterior intake (the duct inside, buildChamber)
    for (let h = BASE + 50; h < BASE + 130; h += 12) b.box(M.black, X0 + 50, X0 + 160, OYf - 2, OYf, h, h + 6);
    // +X: stiles around the door, the one under the screen (+Y) wider
    b.box(M.body, OX1 - 4, OX1, OYf, Yf + 6, BASE, LOW - band);
    b.box(M.body, OX1 - 4, OX1, Yb - 30, OYb, BASE, LOW - band);
    b.box(M.body, OX1 - 4, OX1, OYf, OYb, BASE, BASE + 18);
    // door: dark frame, glass, hinges at -Y, handle at +Y
    const dy0 = Yf + 6;
    const dy1 = Yb - 30;
    const dh0 = BASE + 18;
    const dh1 = LOW - band;
    const dx = OX1;
    b.box(M.bodyDark, dx, dx + 4, dy0, dy1, dh1 - 10, dh1);
    b.box(M.bodyDark, dx, dx + 4, dy0, dy1, dh0, dh0 + 10);
    b.box(M.bodyDark, dx, dx + 4, dy0, dy0 + 10, dh0, dh1);
    b.box(M.bodyDark, dx, dx + 4, dy1 - 10, dy1, dh0, dh1);
    b.box(M.silver, dx + 4, dx + 14, dy1 - 30, dy1 - 20, (dh0 + dh1) / 2 - 45, (dh0 + dh1) / 2 + 45);
    for (const h of [dh0 + 40, dh1 - 60]) b.box(M.black, dx - 4, dx + 3, dy0 - 6, dy0 + 4, h, h + 30);
    // back wall (+Y): power socket, filament inlets
    b.box(M.black, X1 - 70, X1 - 30, OYb, OYb + 3, BASE + 20, BASE + 50);
    for (const x of this.dockX) {
      const inlet = new THREE.TorusGeometry(6, 2, 6, 14);
      b.place(inlet, M.silver, x, LOW - 40, -(OYb + 1));
    }
    // the screen: on the band over the door, at its +Y end, tilted back
    const sy = Yb - 60;
    const sh = LOW - band / 2;
    b.place(new THREE.BoxGeometry(10, 54, 92), M.black, OX1 + 6, sh, -sy, 0, 0, 0.25);
    const face = mat(0x1d3550, { emissive: new THREE.Color(0x2b6aa0), emissiveIntensity: 0.25 });
    b.place(new THREE.BoxGeometry(1, 44, 80), face, OX1 + 11.2, sh - 1.2, -sy, 0, 0, 0.25);
    // hood: thin dark edges
    const e = 6;
    for (const x of [OX0, OX1 - e]) for (const y of [OYf, OYb - e]) b.box(M.bodyDark, x, x + e, y, y + e, LOW, TOP);
    for (const h of [LOW, TOP - e]) {
      b.box(M.bodyDark, OX0, OX1, OYf, OYf + e, h, h + e);
      b.box(M.bodyDark, OX0, OX1, OYb - e, OYb, h, h + e);
      b.box(M.bodyDark, OX0, OX0 + e, OYf, OYb, h, h + e);
      b.box(M.bodyDark, OX1 - e, OX1, OYf, OYb, h, h + e);
    }
    b.into(this.root);

    // glass: door, lower sides, hood (drawn after the opaque parts)
    const g = new Batch();
    const door = glass(0x7d8e9e, 0.12);
    const hood = glass(0x2a2e35, 0.26);
    g.box(door, dx + 1, dx + 3, dy0 + 10, dy1 - 10, dh0 + 10, dh1 - 10);
    g.box(glass(0x343a42, 0.32), OX0, OX0 + 2, OYf + t, OYb - t, BASE, LOW - 16);
    g.box(hood, OX0 + e, OX1 - e, OYf, OYf + 2, LOW + e, TOP - e);
    g.box(hood, OX0 + e, OX1 - e, OYb - 2, OYb, LOW + e, TOP - e);
    g.box(hood, OX0, OX0 + 2, OYf + e, OYb - e, LOW + e, TOP - e);
    g.box(hood, OX1 - 2, OX1, OYf + e, OYb - e, LOW + e, TOP - e);
    g.box(hood, OX0 + e, OX1 - e, OYf + e, OYb - e, TOP - 2, TOP);
    g.into(this.root, 10);
  }

  // Inside the chamber: light, the -Y panel's duct and fan, floor
  private buildChamber(): void {
    const { X0, X1, Yf, Yb, BASE, LOW, M } = this;
    const b = new Batch();
    b.box(M.bodyDark, X0, X1, Yf, Yb, BASE, BASE + 2); // chamber floor
    // chamber light: a bar along the top of the door side
    const light = mat(0xffffff, { emissive: new THREE.Color(0xeaf2ff), emissiveIntensity: 1.2 });
    b.box(light, X1 - 8, X1 - 2, Yf + 30, Yb - 50, LOW - 54, LOW - 48);
    // ductwork on the closed -Y panel, between the lead screws: a fan
    // draws from the interior intake (door end, filtered) and the exterior
    // intake (toward -X)
    // and blows out of a slot across the chamber at the bed's top level
    const [px0] = this.profile.min;
    const [px1] = this.profile.max;
    const dx0 = px0 + 50;
    const dx1 = px1 - 50;
    const top = this.nozzleY + 10;
    b.box(M.bodyDark, dx0, dx1, Yf, Yf + 22, BASE + 30, top);
    b.box(M.black, dx0 + 20, dx1 - 20, Yf + 22, Yf + 24, top - 26, top - 12); // outlet
    // the interior intake at the door's end (+X), behind a filter pad
    for (let h = BASE + 45; h < BASE + 125; h += 10) {
      b.box(M.black, dx1 - 130, dx1 - 10, Yf + 22, Yf + 24, h, h + 5);
    }
    b.box(mat(0xd9d4c4, { roughness: 0.95, metalness: 0 }), dx1 - 126, dx1 - 14, Yf + 24, Yf + 30, BASE + 41, BASE + 129);
    b.into(this.root);
    const lamp = new THREE.PointLight(0xf2f6ff, 0.55, 0, 0);
    lamp.position.set(X1 - 40, LOW - 70, -(Yf + Yb) / 2);
    this.root.add(lamp);
    // the duct's fan, inside it behind the interior intake (+X end)
    const [qx1] = this.profile.max;
    const ex = makeFan(38, M.black, M.fanBlade);
    ex.fan.rotation.x = Math.PI / 2;
    ex.fan.position.set(qx1 - 50 - 70, BASE + 85, -(Yf + 12));
    this.root.add(ex.fan);
    this.chamberFans.push(ex.rotor);
  }

  // The three lead screws (Flashforge's top view): two against the closed
  // -Y panel at its ends, one by the docks in the middle
  private screws(): [number, number][] {
    const [x0] = this.profile.min;
    const [x1, y1] = this.profile.max;
    return [
      [x0 + 20, this.Yf + 24],
      [x1 - 20, this.Yf + 24],
      [(x0 + x1) / 2, y1 + 38],
    ];
  }

  private buildBed(): void {
    const p = this.profile;
    const [x0, y0] = p.min;
    const [x1, y1] = p.max;
    const { M } = this;
    const b = new Batch();
    const plateM = mat(C.bedPlate, { metalness: 0.6, roughness: 0.4 });
    const frameM = mat(C.bedFrame, { roughness: 0.55, metalness: 0.05 });
    const bx0 = x0 - 8;
    const bx1 = x1 + 8;
    const by0 = y0 - 8;
    const by1 = y1 + 8;
    // magnet sheet and heater plate, inside the plastic protector
    b.box(mat(C.magnet, { roughness: 0.8 }), bx0, bx1 + 8, by0, by1, -3, -1);
    b.box(plateM, bx0, bx1 + 8, by0, by1, -12, -3);
    b.box(frameM, bx0 - 14, bx1 + 22, by0 - 14, by1 + 12, -26, -10);
    b.box(frameM, bx0 - 14, bx0, by0 - 14, by1 + 12, -10, -2);
    b.box(frameM, bx1 + 8, bx1 + 22, by0 - 14, by1 + 12, -10, -2);
    b.box(frameM, bx0, bx1 + 8, by0 - 14, by0, -10, -2);
    b.box(M.black, bx0 + 30, bx1 - 30, by0 + 30, by1 - 30, -34, -26); // cover plate
    // carriage: arms out to the three screw nuts
    const s = this.screws();
    for (const [X, Y] of s) {
      b.box(M.black, X - 15, X + 15, Y - 15, Y + 15, -40, -12);
      if (Y > y1) b.box(M.bodyDark, X - 20, X + 20, by1 + 10, Y, -30, -16);
      else b.box(M.bodyDark, X - 20, X + 20, Y, by0 - 14, -30, -16);
    }
    b.into(this.bed);
    const surf = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0 + 16, 1.5, y1 - y0 + 16), this.bedHeat);
    surf.position.set((x0 + x1) / 2, -0.75, -(y0 + y1) / 2);
    this.bed.add(surf);
  }

  private buildGantry(): void {
    const { X0, X1, Yf, Yb, BASE, railY, M } = this;
    const b = new Batch();
    // lead screws, guide shafts, top bearing blocks, Z motor at the back
    const ztop = this.nozzleY - 14;
    for (const [X, Y] of this.screws()) {
      b.cyl(M.screw, 4, X, Y, BASE, ztop, 10);
      const along = [1, 0]; // the guide shafts beside each screw, along its wall
      for (const s of [-22, 22]) b.cyl(M.rail, 4, X + s * along[0], Y + s * along[1], BASE, ztop, 10);
      b.box(M.black, X - 16 - 14 * along[0], X + 16 + 14 * along[0], Y - 16 - 14 * along[1], Y + 16 + 14 * along[1], ztop, ztop + 12);
      b.box(M.black, X - 14, X + 14, Y - 14, Y + 14, BASE, BASE + 14);
    }
    // XY rails along Y on both sides, on dark mounts
    for (const X of [X0 + 22, X1 - 22]) {
      b.box(M.bodyDark, X - 14, X + 14, Yf + 4, Yb - 4, railY - 34, railY - 22);
      b.box(M.rail, X - 6, X + 6, Yf + 14, Yb - 46, railY - 22, railY - 14);
    }
    // XY motors at the back corners (left: A, right: B); idlers at the front
    for (const X of [this.beltXL, this.beltXR]) {
      b.box(M.black, X - 21, X + 21, this.motorY - 21, this.motorY + 21, railY - 34, railY + 8);
      b.cyl(M.silver, 6, X, this.idlerY, this.hA - 6, this.hB + 6, 16);
      b.cyl(M.silver, 6, X + (X > 0 && X > (X0 + X1) / 2 ? -7 : 7), this.idlerY, this.hA - 6, this.hB + 6, 16);
    }
    b.into(this.root);
    for (const [X, h] of [[this.beltXL, this.hA], [this.beltXR, this.hB]] as const) {
      const pulley = new THREE.Group();
      pulley.add(new THREE.Mesh(new THREE.CylinderGeometry(7, 7, 12, 16), M.silver));
      const mark = new THREE.Mesh(new THREE.BoxGeometry(2, 13, 6), mat(C.accent, { emissive: new THREE.Color(C.accent), emissiveIntensity: 0.6 }));
      mark.position.z = 4;
      pulley.add(mark);
      pulley.position.set(X, h, -this.motorY);
      this.root.add(pulley);
      this.pulleys.push(pulley);
    }
    // the beam (moves in Y): black extrusion along X, end blocks on the rails
    const bb = new Batch();
    bb.box(M.beam, X0 + 12, X1 - 12, -14, 14, railY - 12, railY + 14);
    for (const X of [X0 + 22, X1 - 22]) {
      bb.box(M.shell, X - 18, X + 18, -20, 20, railY - 14, railY + 4);
      bb.cyl(M.silver, 5, X + (X < 0 ? 2 : -2), 0, railY + 14, this.hB + 6, 14);
    }
    bb.into(this.beam);
    // belts: thin boxes positioned every frame
    const beltM = mat(C.belt, { roughness: 0.8, metalness: 0 });
    const geom = new THREE.BoxGeometry(1, 1, 1);
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(geom, beltM);
      this.belts.push(m);
      this.root.add(m);
    }
  }

  // An exchangeable tool, origin at the nozzle tip: only its extruder gears
  // (a compact housing with the drive gears on its side) and the hot end
  // under them, the brass filament coupler on top for its tube
  private makeTool(tip: THREE.Material): { tool: THREE.Group; top: THREE.Vector3 } {
    const { M } = this;
    const tool = new THREE.Group();
    const b = new Batch();
    b.box(M.shell, -15, 15, -13, 13, 34, 70); // gear housing
    b.box(M.bodyDark, -15, 15, 13, 16, 40, 66); // its back: the coupling the carriage drives
    for (const [z, r] of [[52, 8], [52, 5.5]]) b.cyl(r === 8 ? M.silver : M.brass, r, -15.5, 0, z - 4, z + 4, 18); // drive gears, seen through the side
    b.cyl(M.brass, 6, 0, 0, 70, 78, 12); // filament coupler
    b.cyl(M.ptfe, 3.2, 0, 0, 78, 82, 10);
    b.cyl(M.silver, 3, 0, 0, 14, 34, 10); // heat break
    b.box(M.silver, -8, 8, -8, 8, 5, 14); // heater block
    b.into(tool);
    const cone = new THREE.Mesh(new THREE.ConeGeometry(3.5, 5, 14), tip);
    cone.rotation.x = Math.PI;
    cone.position.y = 2.5;
    tool.add(cone);
    return { tool, top: new THREE.Vector3(0, 82, 0) };
  }

  // The carriage on the beam, origin at the held tool's nozzle tip: a
  // frame open at the front for the tool, the extruder motor on top (one
  // motor for whichever tool it holds), the part cooling fan on the front
  // with a blower duct to each side of the nozzle, the probe pin, and the
  // mount plate with its pins at the back
  private makeCarriage(): { carriage: THREE.Group; rotor: THREE.Group } {
    const { M } = this;
    const carriage = new THREE.Group();
    const b = new Batch();
    b.box(M.black, -26, 26, 16, 22, 18, 124); // mount plate the tool docks against
    for (const [x, h] of [[-12, 100], [12, 100], [0, 46]]) b.cyl(M.silver, 2.5, x, 15, h - 3, h + 3, 8);
    for (const sx of [-1, 1]) b.box(M.shell, sx * 26 - (sx > 0 ? 6 : 0), sx * 26 + (sx < 0 ? 6 : 0), -18, 16, 18, 96); // side cheeks
    b.box(M.shell, -26, 26, -18, 22, 96, 124); // top housing
    b.box(M.bodyDark, -14, 14, -4, 22, 102, 128); // extruder motor
    b.cyl(M.silver, 4, 0, 6, 70, 102, 10); // its shaft down to the tool's coupling
    b.box(M.shell, -26, 26, -30, -18, 18, 62); // front: the part cooling fan's housing
    for (const sx of [-1, 1]) b.box(M.bodyDark, sx * 17 - 6, sx * 17 + 6, -26, -8, 6, 18); // blower ducts by the nozzle
    b.box(M.black, -22, -16, 8, 14, 0, 18); // probe pin (the toolhead board's leveling sensor)
    b.box(M.bodyDark, -26, 26, 22, this.BEAM_DY - 14, 60, 122); // carriage block on the beam
    b.into(carriage);
    const { fan, rotor } = makeFan(14, M.black, M.fanBlade);
    fan.rotation.x = Math.PI / 2;
    fan.position.set(0, 40, 30.5);
    carriage.add(fan);
    return { carriage, rotor };
  }

  // The tube from a head's coupler: up into the hood, over and down the back
  // to its inlet
  private tubePath(top: THREE.Vector3, inletX: number): THREE.Vector3[] {
    const back = -(this.Yb + 6);
    return [
      top,
      top.clone().add(new THREE.Vector3(0, 50, 0)),
      new THREE.Vector3((top.x + inletX) / 2, this.TOP - 30, (top.z + back) / 2 + 10),
      new THREE.Vector3(inletX, this.LOW + 50, back + 6),
      new THREE.Vector3(inletX, this.LOW - 40, back),
    ];
  }

  private buildHeads(): void {
    const { M, nozzleY } = this;
    const carriage = this.makeCarriage();
    this.head.add(carriage.carriage);
    this.fanBlades = carriage.rotor;
    const active = this.makeTool(this.nozzleTip);
    this.head.add(active.tool);
    this.activeTool = active.tool;
    this.activeTop = active.top;
    // the dock rail along the back wall and four cradles hanging from it
    const b = new Batch();
    const Y = this.dockY;
    const dh = nozzleY + 18; // docked nozzles sit a little higher
    b.box(M.bodyDark, this.X0, this.X1, this.Yb - 20, this.Yb - 6, dh + 30, dh + 100);
    const parkedTip = mat(C.brass, { metalness: 0.9, roughness: 0.3 });
    for (let i = 0; i < 4; i++) {
      const X = this.dockX[i];
      b.box(M.shell, X - 24, X + 24, Y + 16, this.Yb - 20, dh + 34, dh + 80); // cradle
      // arms around the tool's gear housing
      for (const s of [-1, 1]) b.box(M.shell, X + s * 19 - 3, X + s * 19 + 3, Y - 14, this.Yb - 20, dh + 56, dh + 64);
      const parked = this.makeTool(parkedTip);
      parked.tool.position.set(X, dh, -Y);
      this.root.add(parked.tool);
      this.docked.push(parked.tool);
      const tube = this.tube(this.tubePath(parked.tool.position.clone().add(parked.top), X));
      this.dockTubes.push(tube);
      this.root.add(tube);
    }
    b.into(this.root);
    this.activeTube = new THREE.Mesh(new THREE.BufferGeometry(), this.tubeM);
    this.root.add(this.activeTube);
  }

  private tube(points: THREE.Vector3[], existing?: THREE.Mesh): THREE.Mesh {
    const geom = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 32, 3.5, 6, false);
    if (existing) {
      existing.geometry.dispose();
      existing.geometry = geom;
      return existing;
    }
    return new THREE.Mesh(geom, this.tubeM);
  }

  // Four spools on the back panel, two by two, on pegs pointing straight
  // back; each pair hangs past its side of the body (600 mm wide with
  // spools, Flashforge's rear view). Seen from the front: orange over
  // purple on the right, green over gray on the left
  private buildSpools(): void {
    const { M } = this;
    const b = new Batch();
    const t = 22; // the corner posts (buildShell)
    const back = this.Yb + 4; // the back panel's outside (OYb)
    const height = this.LOW - 10;
    const hs = [10 + Math.max(110, 0.26 * height), 10 + 0.74 * height];
    const xs = [this.X1 + t - 10, this.X0 - t + 10]; // right, left
    const colors = [[SPOOLS[2], SPOOLS[0]], [SPOOLS[3], SPOOLS[1]]]; // [x][h]
    const flange = mat(0x1a1c20, { roughness: 0.6 });
    const rot = (g: THREE.BufferGeometry) => g.rotateX(Math.PI / 2);
    xs.forEach((x, i) => hs.forEach((h, j) => {
      const fil = mat(colors[i][j], { roughness: 0.7, metalness: 0 });
      const cy = back + 52;
      b.place(rot(new THREE.CylinderGeometry(9, 9, 100, 12)), M.bodyDark, x, h, -(back + 50));
      b.place(rot(new THREE.CylinderGeometry(98, 98, 4, 36)), flange, x, h, -(cy - 32));
      b.place(rot(new THREE.CylinderGeometry(98, 98, 4, 36)), flange, x, h, -(cy + 32));
      b.place(rot(new THREE.CylinderGeometry(86, 86, 60, 36)), fil, x, h, -cy);
      b.place(rot(new THREE.CylinderGeometry(30, 30, 66, 20)), M.silver, x, h, -cy);
    }));
    b.into(this.root);
  }

  // Positions belt run i between two points at height h, along X or Y
  private seg(i: number, ax: number, ay: number, bx: number, by: number, h: number): void {
    const m = this.belts[i];
    m.position.set((ax + bx) / 2, h, -(ay + by) / 2);
    m.scale.set(Math.max(Math.abs(bx - ax), 1.5), 6, Math.max(Math.abs(by - ay), 1.5));
  }

  update(pos: ArrayLike<number>, dt: number, printer: { profile: PrinterProfile; printState?: string; activeTool?: unknown }): void {
    const x = pos[0];
    const y = pos[1];
    this.head.position.set(x, this.nozzleY, -y);
    const by = y + this.BEAM_DY;
    this.beam.position.z = -by;
    // CoreXY: A = X + Y, B = X - Y
    const rd = printer.profile.rotationDistance.ab;
    this.pulleys[0].rotation.y = ((x + y) / rd) * Math.PI * 2;
    this.pulleys[1].rotation.y = ((x - y) / rd) * Math.PI * 2;
    // belt A from the left motor, belt B from the right, each around the
    // beam to the carriage and back via the front idlers
    const { hA, hB, motorY: ym, idlerY: yi, beltXL: xl, beltXR: xr } = this;
    this.seg(0, xl, ym, xl, by, hA);
    this.seg(1, xl, by, x - 26, by, hA);
    this.seg(2, x + 26, by, xr - 7, by, hA);
    this.seg(3, xr - 7, by, xr - 7, yi, hA);
    this.seg(4, xr - 7, yi, xl + 7, yi, hA);
    this.seg(5, xl + 7, yi, xl + 7, ym, hA);
    this.seg(6, xr, ym, xr, by, hB);
    this.seg(7, xr, by, x + 26, by, hB);
    this.seg(8, x - 26, by, xl + 7, by, hB);
    this.seg(9, xl + 7, by, xl + 7, yi, hB);
    this.seg(10, xl + 7, yi, xr - 7, yi, hB);
    this.seg(11, xr - 7, yi, xr - 7, ym, hB);
    // the active tool's dock stands empty
    // (-1: no tool on the carriage, all four docked; no tool changer: T0)
    const t = typeof printer.activeTool === 'number' ? Math.max(-1, Math.min(3, printer.activeTool)) : 0;
    this.docked.forEach((d, i) => (d.visible = i !== t));
    this.dockTubes.forEach((d, i) => (d.visible = i !== t));
    this.activeTool.visible = t >= 0;
    this.activeTube.visible = t >= 0;
    // the active head's tube follows it (rebuilt when it moved)
    if (Math.abs(this.tubeAt.x - x) + Math.abs(this.tubeAt.y - y) + Math.abs(this.tubeAt.z - t) > 1.5) {
      this.tubeAt.set(x, y, t);
      if (t >= 0) this.tube(this.tubePath(new THREE.Vector3(x, this.nozzleY + this.activeTop.y, -y), this.dockX[t]), this.activeTube);
    }
    // chamber fans: full speed while printing, idling otherwise
    const spin = printer.printState === 'printing' ? 1 : 0.15;
    for (const r of this.chamberFans) r.rotation.y += dt * spin * 30;
  }
}
