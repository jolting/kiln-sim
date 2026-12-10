// Kiln printer simulator: the page. A simulated printer, its 3D view and
// its touchscreen, on one clock.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import './style.css';
import './panel/panel.css';
import { Panel } from './panel/panel';
import { SimMoonraker } from './sim/moonraker';
import { SimPrinter } from './sim/printer';
import { PROFILES, PrinterProfile } from './sim/profiles';
import { calibrationCube, spiralVase } from './sim/samples';
import { MotorLab } from './motor/motorlab';
import { PrinterScene } from './view/scene';
import type { Transport } from './sim/moonraker';
import { EmulatedPrinter, KlippyTransport } from './emu/emuprinter';
import { startSession, type Session } from './emu/session';

const SPEEDS = [1, 5, 20, 100];

function makePrinter(profile: PrinterProfile): SimPrinter {
  const p = new SimPrinter(profile);
  const cx = (Math.max(0, profile.min[0]) + profile.max[0]) / 2;
  const cy = (Math.max(0, profile.min[1]) + profile.max[1]) / 2;
  p.addFile('calibration_cube_20mm.gcode', calibrationCube(cx, cy, 20, 20));
  p.addFile('spiral_vase.gcode', spiralVase(cx, cy, 25, 60));
  p.addFile('quick_cube_10mm.gcode', calibrationCube(cx, cy, 10, 3));
  return p;
}

const params = new URLSearchParams(location.search);
// ?engine=emulated: the Creator 5 Pro's real firmware (stage B, motor
// control) on the emulated board, with klippy in lockstep (src/emu/)
const emulated = params.get('engine') === 'emulated';
let profile = emulated
  ? PROFILES.find((p) => p.id === 'creator5pro')!
  : PROFILES.find((p) => p.id === params.get('printer')) ?? PROFILES[0];
let speed = Number(params.get('speed')) || (emulated ? 1 : 5);
let printer = makePrinter(profile);
const moon = new SimMoonraker(printer);
const emu = emulated ? new EmulatedPrinter(profile) : null;
const klippy = emulated ? new KlippyTransport() : null;
const transport: Transport = klippy ?? moon;
let session: Session | null = null;
let emuStage = '';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const scene = new PrinterScene(canvas);
scene.setPrinter(emu ? (emu as unknown as SimPrinter) : printer);
printer.onReset = () => scene.resetPart();

const screenHost = document.getElementById('screen') as HTMLElement;
const panel = new Panel(screenHost, transport, {
  profiles: (emulated ? [profile] : PROFILES).map((p) => ({ id: p.id, name: p.name })),
  profileId: profile.id,
  speeds: SPEEDS,
  speed,
  onProfile(id) {
    if (emulated) return;
    profile = PROFILES.find((p) => p.id === id) ?? profile;
    printer = makePrinter(profile);
    printer.onReset = () => scene.resetPart();
    moon.attach(printer);
    scene.setPrinter(printer);
    panel.printerChanged();
    updateTitle();
  },
  onSpeed(s) {
    speed = s;
    session?.setRealTime(s === 1);
  },
  onFilamentColor(c) {
    scene.setFilamentColor(parseInt(c.slice(1), 16));
  },
});

new MotorLab(document.querySelector('.screen-col') as HTMLElement, () => printer);

const title = document.getElementById('printer-name') as HTMLElement;
function updateTitle(): void {
  title.textContent = emulated ? `${profile.name}: emulated firmware` : profile.name;
}
updateTitle();

// Readout over the 3D view: speed, the CoreXY motors, the clock
const readout = document.getElementById('readout') as HTMLElement;
function updateReadout(): void {
  if (emu) return updateEmuReadout(emu);
  const vel = printer.liveVelocity();
  const v = vel.v;
  const vx = v * vel.dir[0];
  const vy = v * vel.dir[1];
  const rd = profile.rotationDistance.ab;
  const stepsPerRev = profile.fullSteps * profile.microsteps;
  const a = (vx + vy) / rd; // rev/s
  const b = (vx - vy) / rd;
  const cap = profile.speedCap;
  const motorMax = Math.max(Math.abs(a), Math.abs(b)) * rd; // belt speed of the faster motor
  const over = cap > 0 && motorMax > cap;
  readout.innerHTML = `
    <div><span>Toolhead</span><b>${v.toFixed(0)} mm/s</b></div>
    <div><span>Motor A</span><b>${a.toFixed(2)} rev/s</b><small>${((Math.abs(a) * stepsPerRev) / 1000).toFixed(1)} kHz</small></div>
    <div><span>Motor B</span><b>${b.toFixed(2)} rev/s</b><small>${((Math.abs(b) * stepsPerRev) / 1000).toFixed(1)} kHz</small></div>
    ${cap > 0 ? `<div class="${over ? 'over' : ''}"><span>Belt, fastest motor</span><b>${motorMax.toFixed(0)} mm/s</b><small>open-loop cap ${cap}</small></div>` : ''}
    <div><span>Printer time</span><b>${printer.time.toFixed(1)} s</b><small>${speed}× real time</small></div>`;
}

// The emulated printer's readout: the motors as the emulated chip drives
// them, the printer's clock
function updateEmuReadout(e: EmulatedPrinter): void {
  const st = (klippy as KlippyTransport).statusOf('webhooks');
  const state = emuStage || String(st?.state ?? 'starting');
  const turns = e.angles.map((a) => a / (Math.PI * 2));
  readout.innerHTML = `
    <div><span>Firmware</span><b>3 MCUs, emulated</b><small>${state}</small></div>
    <div><span>Motor A</span><b>${turns[0].toFixed(3)} rev</b></div>
    <div><span>Motor B</span><b>${turns[1].toFixed(3)} rev</b></div>
    <div><span>Motor Z</span><b>${turns[2].toFixed(3)} rev</b></div>
    <div><span>Printer time</span><b>${e.time.toFixed(1)} s</b><small>${speed === 1 ? 'real time' : 'as fast as it goes'}</small></div>`;
}

// Drop G-code anywhere on the page. dragleave also fires when the pointer
// crosses into a child element: count enters and leaves, so the highlight
// stays on while a file is anywhere over the page
let dragDepth = 0;
const isFileDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  document.body.classList.add('dropping');
});
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dropping');
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  const files = Array.from(e.dataTransfer?.files || []);
  const gcode = files.filter((f) => /\.(gcode|gco|g)$/i.test(f.name));
  if (gcode.length < files.length) panel.notify('Only G-code files (.gcode, .gco, .g) can be added');
  for (const f of gcode) await panel.upload(f);
  if (gcode.length) panel.show('print');
});

// Sizes: the canvas fills its box; the screen scales to its column
const stage = document.getElementById('stage') as HTMLElement;
const device = document.getElementById('device') as HTMLElement;
function layout(): void {
  const r = canvas.parentElement!.getBoundingClientRect();
  scene.resize(Math.max(1, r.width), Math.max(1, r.height));
  const col = device.parentElement!;
  const scale = Math.min(1, (col.clientWidth - 32) / 832);
  device.style.setProperty('--scale', String(scale));
  device.style.height = `${(480 + 32) * scale}px`;
}
new ResizeObserver(layout).observe(stage);
layout();

// One clock: the printer, the transport, the view
let last = performance.now();
let publishAt = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  let simDt = emu ? 0 : dt * speed;
  if (emu && session) {
    emu.ingest(session.board.readEvents());
    // the toolhead board's events come from the world (onWorld below)
    session.boards['kiln-c5-heaterboard']?.readEvents(); // drained (klippy reports the temperatures)
  }
  while (simDt > 0) {
    const h = Math.min(0.05, simDt);
    printer.tick(h);
    simDt -= h;
  }
  if (now >= publishAt) {
    if (!emulated) moon.publish();
    updateReadout();
    publishAt = now + 100;
  }
  scene.update(dt);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// for the console and tests
Object.assign(window as unknown as Record<string, unknown>, { sim: { get printer() { return printer; }, moon, scene, panel, emu, klippy } });

// The emulated printer: boot the board and klippy
if (emulated && emu && klippy) {
  const log = (s: string) => console.log('[klippy]', s);
  startSession({
    image: '/fw/mainboard-stageb.bin',
    boards: [
      { machine: 'kiln-c5-heaterboard', image: '/fw/heaterboard.bin', path: '/dev/kiln-heater' },
      { machine: 'kiln-c5-eboard', image: '/fw/eboard.bin', path: '/dev/kiln-eboard' },
    ],
    // ?config=kiln: Kiln OS's own Creator 5 config, the tool changer on
    // (home with G28 X Y; Z can't home without a probe on Kiln's firmware)
    config: params.get('config') === 'kiln' ? '/config/c5-kiln-toolchange-live.cfg' : '/config/c5-stage-b.cfg',
    realTime: speed === 1,
    onStage: (s) => { emuStage = s; if (s) klippy.console(s, 'response'); },
    onLog: log,
    onResponse: (s) => klippy.console(s, s.startsWith('!!') ? 'error' : 'response'),
    onStatus: (st) => { emuStage = ''; klippy.push(st); emu.applyStatus(st); },
    onExit: (r) => { emuStage = `klippy exited (${String(r)})`; },
    onWorld: (w) => {
      emu.ingestEboard(w.events);
      emu.activeTool = w.tool;
      for (const l of w.log) klippy.console(`world: ${l}`, 'response');
    },
  }).then((s) => {
    session = s;
    klippy.time = s.time;
    klippy.connect(s.gcode, s.addFile);
  }, (e) => { emuStage = `could not start: ${e}`; });
}
