// The motor model: Kiln OS's motor control (the step glue, SimpleFOC, the
// hybrid stepper model; src/motor/wasm/, built by motor/build.sh) run on a
// stretch of the simulated printer's motion, for one CoreXY motor.
//
// The model starts at rest; the printer is usually moving. So the path
// gets a lead-in (constant acceleration from rest to the motor's speed at
// the start) and a lead-out (back to rest), shaded on the charts.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { SimPrinter } from '../sim/printer';

const HZ = 20000; // the model's reference rate (the control rate)
const REST = 0.05; // s at rest before and after
const WINDOW = 1.5; // s of the printer's motion
const COLOR_A = '#338ced';
const COLOR_B = '#e76624';

interface MotorModule {
  _mw_alloc(n: number): number;
  _mw_free(p: number): void;
  _mw_run(p: number, n: number, lead: number): number;
  _mw_result(p: number): void;
  HEAPF64: Float64Array;
  FS: { readFile(path: string, o: { encoding: 'utf8' }): string };
}

interface Run {
  t: Float64Array;
  err: Float64Array;
  ia: Float64Array;
  ib: Float64Array;
  realFrom: number; // s: the printer's motion between these
  realTo: number;
  rms: number;
  max: number;
  peak: number;
  sat: number;
  ms: number;
  fault: number;
  label: string;
}

let modulePromise: Promise<MotorModule> | null = null;
function loadModule(): Promise<MotorModule> {
  if (!modulePromise) {
    modulePromise = Promise.all([import('./wasm/motor.mjs'), import('./wasm/motor.wasm?url')]).then(
      ([m, wasm]) => m.default({ locateFile: () => wasm.default }) as Promise<MotorModule>,
    );
  }
  return modulePromise;
}

// Constant-acceleration ramp from rest at p0 to speed v (mm/s) at accel a
function ramp(p0: number, v: number, a: number): number[] {
  const T = Math.abs(v) / a;
  const out: number[] = [];
  const n = Math.round(T * HZ);
  const dir = Math.sign(v);
  for (let k = 0; k < n; k++) {
    const t = k / HZ;
    out.push(p0 + dir * 0.5 * a * t * t);
  }
  return out;
}

export class MotorLab {
  private root: HTMLElement;
  private printer: () => SimPrinter;
  private motor: 'A' | 'B' = 'A';
  private status!: HTMLElement;
  private stats!: HTMLElement;
  private errCanvas!: HTMLCanvasElement;
  private curCanvas!: HTMLCanvasElement;
  private tip!: HTMLElement;
  private run: Run | null = null;

  constructor(host: HTMLElement, printer: () => SimPrinter) {
    this.printer = printer;
    this.root = document.createElement('section');
    this.root.className = 'lab';
    this.root.setAttribute('aria-labelledby', 'lab-title');
    host.appendChild(this.root);
    this.build();
  }

  private build(): void {
    this.root.innerHTML = `
      <div class="lab-head">
        <h2 id="lab-title">Motor model</h2>
        <div class="lab-seg" role="radiogroup" aria-label="CoreXY motor">
          <button role="radio" aria-checked="true" data-m="A" class="on">Motor A</button>
          <button role="radio" aria-checked="false" data-m="B">Motor B</button>
        </div>
      </div>
      <p class="lab-what">Kiln's motor control (SimpleFOC, the step glue) on a model of the motor, compiled to WebAssembly from Kiln OS. Open loop at 1.2 A, the Creator 5 board's 22.08 V.</p>
      <div class="lab-actions">
        <button class="lab-btn primary" data-act="live">Run on the next ${WINDOW} s of motion</button>
        <button class="lab-btn" data-act="test">Run a test move</button>
      </div>
      <p class="lab-status" role="status"></p>
      <div class="lab-stats"></div>
      <figure class="lab-fig"><figcaption>Position error, µm</figcaption><canvas class="lab-err" height="120"></canvas></figure>
      <figure class="lab-fig"><figcaption>Winding currents, A <span class="lab-legend"><i style="background:${COLOR_A}"></i>phase A <i style="background:${COLOR_B}"></i>phase B</span></figcaption><canvas class="lab-cur" height="120"></canvas></figure>
      <div class="lab-tip" hidden></div>`;
    this.status = this.root.querySelector('.lab-status')!;
    this.stats = this.root.querySelector('.lab-stats')!;
    this.errCanvas = this.root.querySelector('.lab-err')!;
    this.curCanvas = this.root.querySelector('.lab-cur')!;
    this.tip = this.root.querySelector('.lab-tip')!;
    this.root.querySelectorAll<HTMLButtonElement>('.lab-seg button').forEach((b) =>
      b.addEventListener('click', () => {
        this.motor = b.dataset.m as 'A' | 'B';
        this.root.querySelectorAll<HTMLButtonElement>('.lab-seg button').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-checked', String(x === b));
        });
      }),
    );
    this.root.querySelector('[data-act="live"]')!.addEventListener('click', () => this.runLive());
    this.root.querySelector('[data-act="test"]')!.addEventListener('click', () => this.runTest());
    for (const c of [this.errCanvas, this.curCanvas]) {
      c.addEventListener('mousemove', (e) => this.hover(c, e));
      c.addEventListener('mouseleave', () => {
        this.tip.hidden = true;
        this.draw();
      });
    }
    new ResizeObserver(() => this.draw()).observe(this.root);
    this.status.textContent = 'Run it while the printer moves, or on the test move.';
  }

  // The motor's belt position: CoreXY A = X + Y, B = X - Y
  private belt(t: number): number {
    const p = this.printer().livePosition(t);
    return this.motor === 'A' ? p[0] + p[1] : p[0] - p[1];
  }

  private async runLive(): Promise<void> {
    const pr = this.printer();
    const t0 = pr.time;
    const t1 = Math.min(pr.planner.committedUntil, t0 + WINDOW);
    if (t1 - t0 < 0.2) {
      this.status.textContent = 'The printer isn’t moving now. Start a print or jog it, or run the test move.';
      return;
    }
    const a = pr.planner.limits.maxAccel;
    const real: number[] = [];
    for (let t = t0; t < t1; t += 1 / HZ) real.push(this.belt(t));
    const v0 = (real[1] - real[0]) * HZ;
    const n = real.length;
    const v1 = (real[n - 1] - real[n - 2]) * HZ;
    // lead-in: rest, then a ramp that ends at real[0] with speed v0
    const lead = ramp(0, v0, a);
    const leadEnd = lead.length ? lead[lead.length - 1] + v0 / HZ : 0;
    const shift = real[0] - leadEnd;
    const path: number[] = [];
    for (let k = 0; k < REST * HZ; k++) path.push(shift + 0);
    for (const p of lead) path.push(shift + p);
    const realFrom = path.length / HZ;
    for (const p of real) path.push(p);
    const realTo = path.length / HZ;
    // lead-out: decelerate from v1 to rest at the same acceleration
    const T = Math.abs(v1) / a;
    const pEnd = real[n - 1];
    for (let k = 1; k <= Math.round(T * HZ); k++) {
      const t = k / HZ;
      path.push(pEnd + v1 * t - Math.sign(v1) * 0.5 * a * t * t);
    }
    const last = path[path.length - 1];
    for (let k = 0; k < REST * HZ; k++) path.push(last);
    const base = path[0];
    await this.execute(path.map((p) => p - base), realFrom, realTo, `Motor ${this.motor}, ${(t1 - t0).toFixed(2)} s of the printer's motion from ${t0.toFixed(1)} s`);
  }

  private async runTest(): Promise<void> {
    // 50 mm at 150 mm/s, 5000 mm/s^2, out and back (the sim's "medium")
    const path: number[] = [];
    for (let k = 0; k < 0.1 * HZ; k++) path.push(0);
    const leg = (d: number) => {
      const v = 150;
      const a = 5000;
      const ta = v / a;
      const tc = (Math.abs(d) - a * ta * ta) / v;
      const s = Math.sign(d);
      const p0 = path[path.length - 1];
      const tot = 2 * ta + tc;
      for (let k = 1; k <= Math.round(tot * HZ); k++) {
        const t = k / HZ;
        let p: number;
        if (t < ta) p = 0.5 * a * t * t;
        else if (t < ta + tc) p = 0.5 * a * ta * ta + v * (t - ta);
        else {
          const u = t - ta - tc;
          p = 0.5 * a * ta * ta + v * tc + v * u - 0.5 * a * u * u;
        }
        path.push(p0 + s * p);
      }
      const e = path[path.length - 1];
      for (let k = 0; k < 0.05 * HZ; k++) path.push(e);
    };
    leg(50);
    leg(-50);
    await this.execute(path, 0.1, path.length / HZ, 'Test move: 50 mm at 150 mm/s and 5000 mm/s², out and back');
  }

  private async execute(path: number[], realFrom: number, realTo: number, label: string): Promise<void> {
    this.status.textContent = 'Running the motor model…';
    let M: MotorModule;
    try {
      M = await loadModule();
    } catch (e) {
      this.status.textContent = `The motor model didn’t load: ${(e as Error).message}`;
      return;
    }
    const p = M._mw_alloc(path.length);
    M.HEAPF64.set(path, p >> 3);
    const t0 = performance.now();
    const fault = M._mw_run(p, path.length, 75);
    const ms = performance.now() - t0;
    M._mw_free(p);
    const out = M._mw_alloc(8);
    M._mw_result(out);
    const r = Array.from(M.HEAPF64.subarray(out >> 3, (out >> 3) + 7));
    M._mw_free(out);
    const lines = M.FS.readFile('/run.csv', { encoding: 'utf8' }).trim().split('\n').slice(1);
    const n = lines.length;
    const run: Run = {
      t: new Float64Array(n),
      err: new Float64Array(n),
      ia: new Float64Array(n),
      ib: new Float64Array(n),
      realFrom,
      realTo,
      rms: r[0],
      max: r[1],
      peak: r[2],
      sat: r[3],
      ms,
      fault,
      label,
    };
    lines.forEach((l, i) => {
      const c = l.split(',');
      run.t[i] = Number(c[0]);
      run.err[i] = Number(c[3]);
      run.ia[i] = Number(c[7]);
      run.ib[i] = Number(c[8]);
    });
    this.run = run;
    const simTime = path.length / HZ;
    this.status.textContent = `${label}. ${simTime.toFixed(2)} s of motor time in ${ms.toFixed(0)} ms.`;
    this.stats.innerHTML = fault
      ? `<div class="lab-fault">The motor control stopped with fault ${fault}.</div>`
      : `<div><b>${r[0].toFixed(1)} µm</b><span>error, rms</span></div>
         <div><b>${r[1].toFixed(1)} µm</b><span>error, largest</span></div>
         <div><b>${r[2].toFixed(2)} A</b><span>peak current</span></div>
         <div><b>${r[3].toFixed(0)} %</b><span>voltage-limited</span></div>`;
    this.draw();
  }

  /****************************************************************
   * Charts
   ****************************************************************/

  private draw(hoverX?: number): void {
    const run = this.run;
    for (const c of [this.errCanvas, this.curCanvas]) {
      const w = c.clientWidth;
      const h = c.clientHeight || 120;
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      const g = c.getContext('2d')!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      if (!run) {
        g.fillStyle = '#9aa5b8';
        g.font = '13px Noto Sans, sans-serif';
        g.fillText('No run yet', 12, h / 2);
        continue;
      }
      const isErr = c === this.errCanvas;
      const series = isErr ? [{ d: run.err, color: COLOR_A, name: '' }] : [
        { d: run.ia, color: COLOR_A, name: 'A' },
        { d: run.ib, color: COLOR_B, name: 'B' },
      ];
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of series) for (const v of s.d) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (lo === hi) {
        lo -= 1;
        hi += 1;
      }
      const span = hi - lo;
      lo -= span * 0.08;
      hi += span * 0.08;
      const L = 44;
      const R = isErr ? 10 : 26;
      const T = 6;
      const B = 20;
      const tMax = run.t[run.t.length - 1];
      const X = (t: number) => L + (t / tMax) * (w - L - R);
      const Y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (h - T - B);
      // the lead-in and lead-out, shaded
      g.fillStyle = 'rgba(154,165,184,0.08)';
      g.fillRect(L, T, X(run.realFrom) - L, h - T - B);
      g.fillRect(X(run.realTo), T, w - R - X(run.realTo), h - T - B);
      // grid and axes
      g.strokeStyle = 'rgba(154,165,184,0.16)';
      g.lineWidth = 1;
      g.fillStyle = '#9aa5b8';
      g.font = '11px Noto Sans, sans-serif';
      g.textAlign = 'right';
      g.textBaseline = 'middle';
      for (const v of niceTicks(lo, hi, 4)) {
        const y = Math.round(Y(v)) + 0.5;
        g.beginPath();
        g.moveTo(L, y);
        g.lineTo(w - R, y);
        g.stroke();
        g.fillText(fmt(v), L - 6, y);
      }
      g.textAlign = 'center';
      g.textBaseline = 'top';
      for (const t of niceTicks(0, tMax, 6)) g.fillText(`${fmt(t)} s`, X(t), h - B + 5);
      if (lo < 0 && hi > 0) {
        g.strokeStyle = 'rgba(154,165,184,0.4)';
        g.beginPath();
        g.moveTo(L, Math.round(Y(0)) + 0.5);
        g.lineTo(w - R, Math.round(Y(0)) + 0.5);
        g.stroke();
      }
      // series: per pixel column min/max, so fast currents read as a band
      g.lineWidth = 1.5;
      g.lineJoin = 'round';
      for (const s of series) {
        g.strokeStyle = s.color;
        g.beginPath();
        const n = s.d.length;
        const cols = Math.max(1, Math.floor(w - L - R));
        for (let px = 0; px < cols; px++) {
          const i0 = Math.floor((px / cols) * n);
          const i1 = Math.max(i0 + 1, Math.floor(((px + 1) / cols) * n));
          let mn = Infinity;
          let mx = -Infinity;
          for (let i = i0; i < i1 && i < n; i++) {
            if (s.d[i] < mn) mn = s.d[i];
            if (s.d[i] > mx) mx = s.d[i];
          }
          const x = L + px + 0.5;
          if (px === 0) g.moveTo(x, Y(mn));
          else g.lineTo(x, Y(mn));
          g.lineTo(x, Y(mx));
        }
        g.stroke();
        if (s.name) {
          g.fillStyle = '#d8dee9';
          g.textAlign = 'left';
          g.textBaseline = 'middle';
          g.fillText(s.name, w - R + 6, Y(s.d[n - 1]));
        }
      }
      if (hoverX !== undefined && hoverX >= L && hoverX <= w - R) {
        g.strokeStyle = 'rgba(229,233,240,0.55)';
        g.beginPath();
        g.moveTo(Math.round(hoverX) + 0.5, T);
        g.lineTo(Math.round(hoverX) + 0.5, h - B);
        g.stroke();
      }
    }
  }

  private hover(c: HTMLCanvasElement, e: MouseEvent): void {
    const run = this.run;
    if (!run) return;
    const rect = c.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const L = 44;
    const R = c === this.errCanvas ? 10 : 26;
    const tMax = run.t[run.t.length - 1];
    const t = ((x - L) / (rect.width - L - R)) * tMax;
    if (t < 0 || t > tMax) {
      this.tip.hidden = true;
      this.draw();
      return;
    }
    const i = Math.min(run.t.length - 1, Math.max(0, Math.round((t / tMax) * (run.t.length - 1))));
    this.draw(x);
    const where = t < run.realFrom ? ' (lead-in)' : t > run.realTo ? ' (lead-out)' : '';
    this.tip.innerHTML = `<b>${run.t[i].toFixed(3)} s${where}</b><br>error ${run.err[i].toFixed(1)} µm<br><i style="background:${COLOR_A}"></i>phase A ${run.ia[i].toFixed(2)} A<br><i style="background:${COLOR_B}"></i>phase B ${run.ib[i].toFixed(2)} A`;
    this.tip.hidden = false;
    const host = this.root.getBoundingClientRect();
    const left = Math.min(e.clientX - host.left + 14, host.width - 170);
    this.tip.style.left = `${left}px`;
    this.tip.style.top = `${rect.top - host.top + 8}px`;
  }
}

function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const norm = step0 / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.abs(v) < step * 1e-6 ? 0 : v);
  return out;
}

function fmt(v: number): string {
  if (v === 0) return '0';
  const a = Math.abs(v);
  return a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(0) : a >= 1 ? v.toFixed(1) : v.toFixed(2);
}
