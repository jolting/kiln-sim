// The 3D view: a CoreXY printer with a bed that moves in Z, built from the
// profile's dimensions, following the simulated printer's live state.
//
// Coordinates: printer X -> three x, printer Y -> three -z, printer Z ->
// three y (up). The nozzle stays at a fixed height; the bed sits Z below
// it, carrying the printed part. The Creator 5 Pro has its own detailed
// model (creator5.ts); other printers get the generic one here.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Deposit, SimPrinter } from '../sim/printer';
import { Creator5Model } from './creator5';

const LINE_W = 0.45;
const LINE_H = 0.2;

const COLORS = {
  frame: 0x566079,
  rail: 0x9aa3b2,
  beam: 0x6b7385,
  carriage: 0x2e3440,
  accent: 0x88c0d0,
  bedPlate: 0x23262d,
  bedSurface: 0xb48a4a, // textured PEI
  belt: 0x15171c,
  motor: 0x1c1f25,
  filament: 0xe8743b,
};

export class PrinterScene {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  private root = new THREE.Group();
  private bed = new THREE.Group();
  private bedHeat!: THREE.MeshStandardMaterial;
  private part = new THREE.Group();
  private beam = new THREE.Group();
  private head = new THREE.Group();
  private nozzleTip!: THREE.MeshStandardMaterial;
  private fanBlades!: THREE.Group;
  private pulleys: THREE.Group[] = [];
  private belts!: THREE.LineSegments;
  private printer!: SimPrinter;
  private model: Creator5Model | null = null; // a printer-specific model
  private userMoved = false; // the camera was moved by the user
  private nozzleY = 0;
  // extruded lines
  private lines!: THREE.InstancedMesh;
  private capacity = 0;
  private count = 0;
  private drawn = 0; // deposits[0..drawn) are in the mesh, finished
  private active!: THREE.Mesh;
  private tmp = new THREE.Object3D();
  private color = new THREE.Color();
  filamentColor = COLORS.filament;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.scene.background = new THREE.Color(0x232831);
    this.camera = new THREE.PerspectiveCamera(40, 1, 1, 5000);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.addEventListener('start', () => (this.userMoved = true));
    this.scene.add(this.root);
    const hemi = new THREE.HemisphereLight(0xdfe6f0, 0x2a2f38, 1.1);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(300, 600, 500);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x88c0d0, 0.5);
    rim.position.set(-400, 200, -300);
    this.scene.add(rim);
  }

  setPrinter(printer: SimPrinter): void {
    this.printer = printer;
    this.root.clear();
    this.bed = new THREE.Group();
    this.part = new THREE.Group();
    this.beam = new THREE.Group();
    this.head = new THREE.Group();
    this.pulleys = [];
    this.model = null;
    this.userMoved = false;
    this.build();
    this.resetPart();
    this.frameCamera();
  }

  private mat(color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) {
    return new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2, ...extra });
  }

  private box(w: number, h: number, d: number, m: THREE.Material, x = 0, y = 0, z = 0) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    mesh.position.set(x, y, z);
    return mesh;
  }

  private build(): void {
    if (this.printer.profile.id === 'creator5pro') this.buildCreator5();
    else this.buildGeneric();
    // the extruded part
    this.active = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.mat(this.filamentColor, { roughness: 0.5 }));
    this.active.visible = false;
    this.part.add(this.active);
  }

  private buildCreator5(): void {
    const m = new Creator5Model(this.printer.profile);
    this.model = m;
    this.nozzleY = m.nozzleY;
    this.bed = m.bed;
    this.beam = m.beam;
    this.head = m.head;
    this.bedHeat = m.bedHeat;
    this.nozzleTip = m.nozzleTip;
    this.fanBlades = m.fanBlades;
    this.bed.add(this.part);
    this.root.add(m.root);
  }

  private buildGeneric(): void {
    const p = this.printer.profile;
    const [x0, y0] = [p.min[0], p.min[1]];
    const [x1, y1, zMax] = p.max;
    const margin = 30;
    const X0 = x0 - margin - 20;
    const X1 = x1 + margin + 20;
    const Z0 = -(y0 - margin - 40); // three z of the front
    const Z1 = -(y1 + margin + 40); // back
    this.nozzleY = zMax + 70;
    const top = this.nozzleY + 70;
    const bottom = 0;
    const frameM = this.mat(COLORS.frame, { metalness: 0.5, roughness: 0.45 });
    const t = 20; // extrusion size
    // uprights
    for (const x of [X0, X1]) for (const z of [Z0, Z1]) this.root.add(this.box(t, top - bottom, t, frameM, x, (top + bottom) / 2, z));
    // top and bottom rectangles
    for (const y of [top, bottom + t / 2]) {
      this.root.add(this.box(X1 - X0, t, t, frameM, (X0 + X1) / 2, y, Z0));
      this.root.add(this.box(X1 - X0, t, t, frameM, (X0 + X1) / 2, y, Z1));
      this.root.add(this.box(t, t, Z0 - Z1, frameM, X0, y, (Z0 + Z1) / 2));
      this.root.add(this.box(t, t, Z0 - Z1, frameM, X1, y, (Z0 + Z1) / 2));
    }
    // floor plate and glass panels (the enclosure)
    this.root.add(this.box(X1 - X0, 4, Z0 - Z1, this.mat(0x2b2f37), (X0 + X1) / 2, 0, (Z0 + Z1) / 2));
    const glass = new THREE.MeshStandardMaterial({ color: 0x9fb4c8, transparent: true, opacity: 0.07, roughness: 0.05, metalness: 0, depthWrite: false });
    const gh = top - bottom;
    this.root.add(this.box(X1 - X0, gh, 1, glass, (X0 + X1) / 2, gh / 2, Z1));
    this.root.add(this.box(1, gh, Z0 - Z1, glass, X0, gh / 2, (Z0 + Z1) / 2));
    this.root.add(this.box(1, gh, Z0 - Z1, glass, X1, gh / 2, (Z0 + Z1) / 2));
    // Y rails at the top sides
    const railY = this.nozzleY + 45;
    const railM = this.mat(COLORS.rail, { metalness: 0.8, roughness: 0.25 });
    for (const x of [X0 + 25, X1 - 25]) this.root.add(this.box(12, 10, Z0 - Z1 - 20, railM, x, railY, (Z0 + Z1) / 2));
    // Z lead screws
    const screwM = this.mat(0x8c939f, { metalness: 0.9, roughness: 0.3 });
    for (const [x, z] of [[X0 + 30, -((y0 + y1) / 2)], [X1 - 30, -((y0 + y1) / 2)]]) {
      const s = new THREE.Mesh(new THREE.CylinderGeometry(4, 4, top - 30, 12), screwM);
      s.position.set(x, (top - 30) / 2 + 10, z);
      this.root.add(s);
    }
    // the bed: plate and build surface
    const bw = x1 - x0 + 20;
    const bd = y1 - y0 + 20;
    const cx = (x0 + x1) / 2;
    const cz = -(y0 + y1) / 2;
    const plateM = this.mat(COLORS.bedPlate, { metalness: 0.6 });
    this.bed.add(this.box(bw + 40, 12, bd + 20, plateM, cx, -9, cz));
    this.bedHeat = this.mat(COLORS.bedSurface, { roughness: 0.85, metalness: 0.1, emissive: new THREE.Color(0xff3300), emissiveIntensity: 0 });
    this.bed.add(this.box(bw, 2, bd, this.bedHeat, cx, -1, cz));
    // bed arms to the screws
    for (const x of [X0 + 30, X1 - 30]) {
      const edge = x > cx ? cx + bw / 2 + 20 : cx - bw / 2 - 20;
      this.bed.add(this.box(Math.abs(x - edge) + 10, 8, 40, plateM, (x + edge) / 2, -9, cz));
    }
    this.bed.add(this.part);
    this.root.add(this.bed);
    // X beam (moves in Y) and the toolhead (moves in X on it)
    const beamM = this.mat(COLORS.beam, { metalness: 0.6, roughness: 0.35 });
    this.beam.add(this.box(X1 - X0 - 50, 18, 22, beamM, (X0 + X1) / 2, railY - 6, 0));
    for (const x of [X0 + 25, X1 - 25]) this.beam.add(this.box(30, 16, 40, this.mat(COLORS.carriage), x, railY, 0));
    this.root.add(this.beam);
    this.buildHead(railY);
    this.root.add(this.head);
    // CoreXY motors at the back corners, pulleys turning with A and B
    const motorM = this.mat(COLORS.motor, { metalness: 0.4 });
    for (const x of [X0 + 25, X1 - 25]) {
      const m = this.box(42, 42, 42, motorM, x, railY + 32, Z1 + 30);
      this.root.add(m);
      const pulley = new THREE.Group();
      const drum = new THREE.Mesh(new THREE.CylinderGeometry(7, 7, 10, 20), this.mat(0xc0c6d0, { metalness: 0.9, roughness: 0.2 }));
      pulley.add(drum);
      const mark = this.box(2, 11, 7, this.mat(COLORS.accent, { emissive: new THREE.Color(COLORS.accent), emissiveIntensity: 0.6 }), 0, 0, 4);
      pulley.add(mark);
      pulley.position.set(x, railY + 6, Z1 + 30);
      this.root.add(pulley);
      this.pulleys.push(pulley);
    }
    const beltGeom = new THREE.BufferGeometry();
    beltGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(8 * 2 * 3), 3));
    this.belts = new THREE.LineSegments(beltGeom, new THREE.LineBasicMaterial({ color: 0x0b0c0f }));
    this.root.add(this.belts);
  }

  private buildHead(railY: number): void {
    const body = this.mat(COLORS.carriage, { roughness: 0.5 });
    const accent = this.mat(COLORS.accent, { roughness: 0.4, metalness: 0.3 });
    const h = this.nozzleY;
    // carriage block on the beam, hot end below it
    this.head.add(this.box(46, 52, 46, body, 0, railY - 10 - h, 0));
    this.head.add(this.box(48, 4, 48, accent, 0, railY - 36 - h, 0));
    this.head.add(this.box(36, 30, 36, body, 0, 22, 0));
    // heater block and nozzle
    this.head.add(this.box(16, 10, 20, this.mat(0xc9ccd2, { metalness: 0.8, roughness: 0.3 }), 0, 9, 0));
    this.nozzleTip = this.mat(0xb5892f, { metalness: 0.9, roughness: 0.25, emissive: new THREE.Color(0xff4500), emissiveIntensity: 0 });
    const cone = new THREE.Mesh(new THREE.ConeGeometry(3.5, 5, 16), this.nozzleTip);
    cone.rotation.x = Math.PI;
    cone.position.y = 2.5;
    this.head.add(cone);
    // part-cooling fan on the front
    const fan = new THREE.Group();
    fan.add(new THREE.Mesh(new THREE.CylinderGeometry(14, 14, 4, 24), this.mat(0x232730)));
    this.fanBlades = new THREE.Group();
    for (let i = 0; i < 7; i++) {
      const b = this.box(2, 1, 11, this.mat(0x5e6676), 0, 2.6, 6);
      const g = new THREE.Group();
      g.add(b);
      g.rotation.y = (i / 7) * Math.PI * 2;
      b.rotation.z = 0.4;
      this.fanBlades.add(g);
    }
    fan.add(this.fanBlades);
    fan.rotation.x = Math.PI / 2;
    fan.position.set(0, 26, 20);
    this.head.add(fan);
  }

  // From the front right (the spools are on the left), a little above, far enough out that the whole
  // printer (its bounding sphere) fits the view
  private frameCamera(): void {
    this.root.updateMatrixWorld(true);
    const sphere = new THREE.Box3().setFromObject(this.root).getBoundingSphere(new THREE.Sphere());
    const vfov = THREE.MathUtils.degToRad(this.camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    const dist = (sphere.radius / Math.sin(Math.min(vfov, hfov) / 2)) * 0.9;
    const dir = new THREE.Vector3(0.5, 0.45, 1).normalize();
    this.controls.target.copy(sphere.center);
    this.camera.position.copy(sphere.center).addScaledVector(dir, dist);
    this.camera.far = Math.max(5000, dist * 4);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  resetPart(): void {
    if (this.lines) {
      this.part.remove(this.lines);
      this.lines.dispose();
    }
    this.capacity = 0;
    this.count = 0;
    this.drawn = 0;
    this.grow(8192);
  }

  setFilamentColor(c: number): void {
    this.filamentColor = c;
    (this.active.material as THREE.MeshStandardMaterial).color.setHex(c);
  }

  private grow(capacity: number): void {
    const mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.05 }),
      capacity,
    );
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (this.lines) {
      for (let i = 0; i < this.count; i++) {
        this.lines.getMatrixAt(i, this.tmp.matrix);
        mesh.setMatrixAt(i, this.tmp.matrix);
        this.lines.getColorAt(i, this.color);
        mesh.setColorAt(i, this.color);
      }
      this.part.remove(this.lines);
      this.lines.dispose();
    }
    mesh.count = this.count;
    mesh.frustumCulled = false;
    this.lines = mesh;
    this.capacity = capacity;
    this.part.add(mesh);
  }

  // A line from a to b (printer coordinates) as a box in the bed's frame
  private place(o: THREE.Object3D, a: number[], b: number[]): void {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) + LINE_W * 0.6;
    o.position.set((a[0] + b[0]) / 2, (a[2] + b[2]) / 2 - LINE_H / 2, -(a[1] + b[1]) / 2);
    o.rotation.set(0, Math.atan2(dy, dx), 0);
    o.scale.set(len, LINE_H, LINE_W);
    o.updateMatrix();
  }

  private addLine(d: Deposit): void {
    if (this.count >= this.capacity) this.grow(this.capacity * 2);
    this.place(this.tmp, d.from, d.to);
    this.lines.setMatrixAt(this.count, this.tmp.matrix);
    // slightly darker every other layer, so layers read
    const layer = Math.round(d.from[2] / LINE_H);
    this.color.setHex(this.filamentColor).multiplyScalar(layer % 2 ? 0.86 : 1);
    this.lines.setColorAt(this.count, this.color);
    this.count++;
  }

  update(dt: number): void {
    const pr = this.printer;
    const t = pr.time;
    const pos = pr.livePosition(t);
    // part: finished lines in, the running one partly
    const deps = pr.deposits;
    let changed = false;
    while (this.drawn < deps.length && deps[this.drawn].move.endTime > 0 && deps[this.drawn].move.endTime <= t && deps[this.drawn].move.printTime > 0) {
      this.addLine(deps[this.drawn++]);
      changed = true;
    }
    if (changed) {
      this.lines.count = this.count;
      this.lines.instanceMatrix.needsUpdate = true;
      if (this.lines.instanceColor) this.lines.instanceColor.needsUpdate = true;
    }
    const cur = deps[this.drawn];
    if (cur && cur.move.printTime > 0 && cur.move.printTime <= t && t < cur.move.endTime) {
      const p = cur.move.positionAt(t - cur.move.printTime).pos;
      this.place(this.active, cur.from, [p[0], p[1], p[2]]);
      this.active.visible = true;
    } else this.active.visible = false;
    // moving parts
    this.bed.position.y = this.nozzleY - pos[2];
    if (this.model) this.model.update(pos, dt, pr);
    else {
      this.beam.position.z = -pos[1];
      this.head.position.set(pos[0], this.nozzleY, -pos[1]);
    }
    // heat glow
    const bedHot = Math.max(0, Math.min(1, (pr.bed.temperature - 35) / 70));
    this.bedHeat.emissiveIntensity = bedHot * 0.35;
    const nozHot = Math.max(0, Math.min(1, (pr.extruder.temperature - 60) / 180));
    this.nozzleTip.emissiveIntensity = nozHot * 1.2;
    // fan and pulleys (A = X + Y, B = X - Y, turns over the rotation distance)
    this.fanBlades.rotation.y += dt * (pr.fanSpeed ?? 0) * 40;
    const rd = pr.profile.rotationDistance.ab;
    const a = ((pos[0] + pos[1]) / rd) * Math.PI * 2;
    const b = ((pos[0] - pos[1]) / rd) * Math.PI * 2;
    if (!this.model && this.pulleys.length === 2) {
      this.pulleys[0].rotation.y = a;
      this.pulleys[1].rotation.y = b;
    }
    if (!this.model) this.updateBelts(pos[0], pos[1]);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  // Two belt loops: each motor at the back, around the beam end, to the head
  private updateBelts(x: number, y: number): void {
    if (!this.pulleys.length) return;
    const pa = this.pulleys[0].position;
    const pb = this.pulleys[1].position;
    const yy = pa.y;
    const zb = -y;
    const arr = this.belts.geometry.getAttribute('position') as THREE.BufferAttribute;
    const segs: number[][] = [
      // A: left motor -> left beam end -> head; front idler back to the right side
      [pa.x, yy, pa.z, pa.x, yy, zb],
      [pa.x, yy, zb, x - 24, yy, zb],
      [pb.x, yy + 3, pb.z, pb.x, yy + 3, zb],
      [pb.x, yy + 3, zb, x + 24, yy + 3, zb],
      // the returns along the frame to the front idlers
      [pa.x - 8, yy, pa.z, pa.x - 8, yy, zb + 0.01],
      [pb.x + 8, yy + 3, pb.z, pb.x + 8, yy + 3, zb + 0.01],
      [pa.x - 8, yy, zb, pa.x, yy, zb],
      [pb.x + 8, yy + 3, zb, pb.x, yy + 3, zb],
    ];
    segs.forEach((s, i) => {
      arr.setXYZ(i * 2, s[0], s[1], s[2]);
      arr.setXYZ(i * 2 + 1, s[3], s[4], s[5]);
    });
    arr.needsUpdate = true;
  }

  resize(w: number, h: number): void {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.printer && !this.userMoved) this.frameCamera();
  }
}
