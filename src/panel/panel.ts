// The printer's touchscreen, 800x480, modeled on HelixScreen's layout
// (a navigation rail with an emergency stop, Nord colors). It talks only
// to a Transport, the Moonraker-shaped interface.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

import type { ConsoleLine } from '../sim/printer';
import type { FileInfo, Status, Transport } from '../sim/moonraker';

type Screen = 'home' | 'print' | 'controls' | 'temps' | 'console' | 'settings';

const ICONS: Record<Screen | 'stop', string> = {
  home: '<path d="M4 11 12 4l8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z"/>',
  print: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4" fill="none"/><path d="M9 12h6M9 16h6" fill="none"/>',
  controls: '<circle cx="12" cy="12" r="8" fill="none"/><path d="M12 6v4M12 14v4M6 12h4M14 12h4" fill="none"/>',
  temps: '<path d="M10 4a2 2 0 0 1 4 0v9.5a4 4 0 1 1-4 0z" fill="none"/><circle cx="12" cy="17" r="1.6"/><path d="M12 9v7" fill="none"/>',
  console: '<rect x="3" y="5" width="18" height="14" rx="2" fill="none"/><path d="m7 10 3 2-3 2M12 15h5" fill="none"/>',
  settings: '<circle cx="12" cy="12" r="3" fill="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" fill="none"/>',
  stop: '<path d="M8 3h8l5 5v8l-5 5H8l-5-5V8z"/>',
};

const LABELS: Record<Screen, string> = {
  home: 'Home',
  print: 'Print',
  controls: 'Move',
  temps: 'Heat',
  console: 'Console',
  settings: 'Settings',
};

function icon(name: keyof typeof ICONS): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

function fmtTime(s: number): string {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(sec).padStart(2, '0')}s`;
}

export interface PanelSettings {
  profiles: { id: string; name: string }[];
  profileId: string;
  speeds: number[];
  speed: number;
  onProfile(id: string): void;
  onSpeed(s: number): void;
  onFilamentColor(c: string): void;
}

export class Panel {
  root: HTMLElement;
  private t: Transport;
  private s: Status = {};
  private screens = new Map<Screen, HTMLElement>();
  private navButtons = new Map<Screen, HTMLButtonElement>();
  private refs: Record<string, HTMLElement> = {};
  private jogStep = 10;
  private files: FileInfo[] = [];
  private consoleList!: HTMLElement;
  private settings: PanelSettings;
  private confirmBox!: HTMLElement;

  constructor(host: HTMLElement, transport: Transport, settings: PanelSettings) {
    this.t = transport;
    this.settings = settings;
    this.root = el('div', 'hx');
    this.root.setAttribute('role', 'application');
    this.root.setAttribute('aria-label', 'Printer touchscreen');
    host.appendChild(this.root);
    this.build();
    transport.subscribe((st) => this.apply(st));
    transport.onConsole((l) => this.addConsole(l));
    this.show('home');
  }

  // Another printer behind the same transport (a profile change)
  printerChanged(): void {
    this.s = {};
    this.lastActions = '';
    this.consoleList.innerHTML = '';
    this.refreshFiles();
  }

  private gcode(script: string): void {
    this.t.call('printer.gcode.script', { script }).catch((e) => this.toast(String(e.message || e)));
  }

  private call(method: string, params?: Record<string, unknown>): void {
    this.t.call(method, params).catch((e) => this.toast(String(e.message || e)));
  }

  /****************************************************************
   * Layout
   ****************************************************************/

  private build(): void {
    const nav = el('nav', 'hx-nav');
    nav.setAttribute('aria-label', 'Screens');
    for (const sc of Object.keys(LABELS) as Screen[]) {
      const b = el('button', 'hx-nav-btn', `${icon(sc)}<span>${LABELS[sc]}</span>`);
      b.addEventListener('click', () => this.show(sc));
      nav.appendChild(b);
      this.navButtons.set(sc, b);
    }
    const stop = el('button', 'hx-estop', `${icon('stop')}<span>Stop</span>`);
    stop.title = 'Emergency stop (M112)';
    stop.addEventListener('click', () => this.call('printer.emergency_stop'));
    nav.appendChild(stop);
    this.root.appendChild(nav);

    const main = el('div', 'hx-main');
    const bar = el('header', 'hx-bar');
    this.refs.state = el('span', 'hx-state');
    this.refs.barTemps = el('span', 'hx-bar-temps');
    bar.append(el('span', 'hx-name', 'Kiln OS'), this.refs.state, this.refs.barTemps);
    main.appendChild(bar);
    const body = el('div', 'hx-body');
    main.appendChild(body);
    this.root.appendChild(main);

    body.append(
      this.buildHome(),
      this.buildPrint(),
      this.buildControls(),
      this.buildTemps(),
      this.buildConsole(),
      this.buildSettings(),
    );
    this.confirmBox = el('div', 'hx-modal');
    this.confirmBox.hidden = true;
    this.root.appendChild(this.confirmBox);
    this.refs.toast = el('div', 'hx-toast');
    this.refs.toast.setAttribute('role', 'status');
    this.root.appendChild(this.refs.toast);
    this.refs.shutdown = el('div', 'hx-shutdown');
    this.refs.shutdown.hidden = true;
    this.root.appendChild(this.refs.shutdown);
  }

  private screenEl(name: Screen): HTMLElement {
    const s = el('section', 'hx-screen');
    s.setAttribute('aria-label', LABELS[name]);
    this.screens.set(name, s);
    return s;
  }

  show(name: Screen): void {
    for (const [k, s] of this.screens) s.hidden = k !== name;
    for (const [k, b] of this.navButtons) b.classList.toggle('on', k === name);
    if (name === 'print') this.refreshFiles();
    if (name === 'console') this.consoleList.scrollTop = this.consoleList.scrollHeight;
  }

  private buildHome(): HTMLElement {
    const s = this.screenEl('home');
    const grid = el('div', 'hx-home');
    // print card
    const job = el('div', 'hx-card hx-job');
    job.innerHTML = `
      <div class="hx-ring"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="52" class="track"/><circle cx="60" cy="60" r="52" class="bar"/></svg><div class="hx-ring-label"></div></div>
      <div class="hx-job-text"><div class="hx-job-title"></div><div class="hx-job-sub"></div><div class="hx-job-actions"></div></div>`;
    this.refs.ring = job.querySelector('.bar') as HTMLElement;
    this.refs.ringLabel = job.querySelector('.hx-ring-label') as HTMLElement;
    this.refs.jobTitle = job.querySelector('.hx-job-title') as HTMLElement;
    this.refs.jobSub = job.querySelector('.hx-job-sub') as HTMLElement;
    this.refs.jobActions = job.querySelector('.hx-job-actions') as HTMLElement;
    grid.appendChild(job);
    // temperatures
    for (const [key, label] of [['extruder', 'Nozzle'], ['heater_bed', 'Bed']] as const) {
      const c = el('button', 'hx-card hx-temp');
      c.innerHTML = `<span class="hx-temp-label">${label}</span><span class="hx-temp-now"></span><span class="hx-temp-target"></span><span class="hx-temp-power"><i></i></span>`;
      c.addEventListener('click', () => this.show('temps'));
      this.refs[`${key}Now`] = c.querySelector('.hx-temp-now') as HTMLElement;
      this.refs[`${key}Target`] = c.querySelector('.hx-temp-target') as HTMLElement;
      this.refs[`${key}Power`] = c.querySelector('.hx-temp-power i') as HTMLElement;
      grid.appendChild(c);
    }
    // position and fan
    const pos = el('div', 'hx-card hx-pos');
    pos.innerHTML = `<div class="hx-pos-row"><span>X</span><b data-a="0"></b><span>Y</span><b data-a="1"></b><span>Z</span><b data-a="2"></b></div><div class="hx-pos-sub"><span class="hx-homed"></span><span class="hx-speed"></span><span class="hx-fan"></span></div>`;
    this.refs.pos = pos;
    grid.appendChild(pos);
    s.appendChild(grid);
    return s;
  }

  private buildPrint(): HTMLElement {
    const s = this.screenEl('print');
    const head = el('div', 'hx-row hx-between');
    head.append(el('h2', '', 'Files'));
    const upload = el('label', 'hx-btn', 'Add G-code');
    const input = el('input');
    input.type = 'file';
    input.accept = '.gcode,.gco,.g';
    input.hidden = true;
    input.addEventListener('change', async () => {
      for (const f of Array.from(input.files || [])) await this.upload(f);
      input.value = '';
    });
    upload.appendChild(input);
    head.append(upload);
    s.appendChild(head);
    this.refs.files = el('ul', 'hx-files');
    s.appendChild(this.refs.files);
    return s;
  }

  async upload(f: File): Promise<void> {
    try {
      const text = await f.text();
      const r = await this.t.call('server.files.upload', { filename: f.name, text });
      // a transport may say more than "ok" (what it changed in the file)
      this.toast(typeof r === 'string' && r !== 'ok' ? r : `Added ${f.name}`);
    } catch (e) {
      this.toast(`Couldn't add ${f.name}: ${(e as Error).message}`);
      return;
    }
    this.refreshFiles();
  }

  /** A short message on the screen */
  notify(text: string): void {
    this.toast(text);
  }

  private async refreshFiles(): Promise<void> {
    this.files = (await this.t.call('server.files.list')) as FileInfo[];
    const ul = this.refs.files;
    if (!ul) return;
    ul.innerHTML = '';
    for (const f of this.files) {
      const li = el('li');
      const b = el('button', 'hx-file', `<span class="hx-file-name"></span><span class="hx-file-size">${(f.size / 1024).toFixed(0)} KB</span>`);
      (b.querySelector('.hx-file-name') as HTMLElement).textContent = f.path;
      b.addEventListener('click', () =>
        this.confirm(`Print ${f.path}?`, 'The printer heats up and homes first.', 'Print', () =>
          this.call('printer.print.start', { filename: f.path }),
        ),
      );
      li.appendChild(b);
      ul.appendChild(li);
    }
  }

  private buildControls(): HTMLElement {
    const s = this.screenEl('controls');
    const wrap = el('div', 'hx-controls');
    // jog pad
    const pad = el('div', 'hx-card hx-pad');
    const mk = (label: string, gc: () => string, cls = '') => {
      const b = el('button', `hx-key ${cls}`, label);
      b.addEventListener('click', () => this.gcode(gc()));
      return b;
    };
    const rel = (axis: string, dir: number) => () => `G91\nG1 ${axis}${dir * this.jogStep} F${axis === 'Z' ? 600 : 6000}\nG90`;
    pad.append(
      el('span'),
      mk('Y+', rel('Y', 1)),
      el('span'),
      mk('Z+', rel('Z', 1), 'z'),
      mk('X−', rel('X', -1)),
      mk('Home XY', () => 'G28 X Y', 'home'),
      mk('X+', rel('X', 1)),
      mk('Home Z', () => 'G28 Z', 'z'),
      el('span'),
      mk('Y−', rel('Y', -1)),
      el('span'),
      mk('Z−', rel('Z', -1), 'z'),
    );
    wrap.appendChild(pad);
    const side = el('div', 'hx-col');
    const steps = el('div', 'hx-seg');
    steps.setAttribute('role', 'radiogroup');
    steps.setAttribute('aria-label', 'Jog distance');
    for (const v of [0.1, 1, 10, 50]) {
      const b = el('button', v === this.jogStep ? 'on' : '', `${v} mm`);
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(v === this.jogStep));
      b.addEventListener('click', () => {
        this.jogStep = v;
        steps.querySelectorAll('button').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-checked', String(x === b));
        });
      });
      steps.appendChild(b);
    }
    side.appendChild(steps);
    const row = el('div', 'hx-row');
    const btn = (label: string, gc: string, cls = '') => {
      const b = el('button', `hx-btn ${cls}`, label);
      b.addEventListener('click', () => this.gcode(gc));
      return b;
    };
    row.append(btn('Home all', 'G28', 'primary'), btn('Motors off', 'M84'));
    side.appendChild(row);
    const ext = el('div', 'hx-row');
    ext.append(btn('Extrude 10', 'M83\nG1 E10 F300\nM82'), btn('Retract 10', 'M83\nG1 E-10 F1800\nM82'));
    side.appendChild(ext);
    const fan = el('label', 'hx-slider');
    fan.innerHTML = `<span>Part fan</span><input type="range" min="0" max="100" step="5" value="0" aria-label="Part fan speed"><b>0%</b>`;
    const range = fan.querySelector('input') as HTMLInputElement;
    range.addEventListener('change', () => this.gcode(`M106 S${Math.round((Number(range.value) / 100) * 255)}`));
    range.addEventListener('input', () => ((fan.querySelector('b') as HTMLElement).textContent = `${range.value}%`));
    this.refs.fanRange = range;
    side.appendChild(fan);
    wrap.appendChild(side);
    s.appendChild(wrap);
    return s;
  }

  private buildTemps(): HTMLElement {
    const s = this.screenEl('temps');
    const wrap = el('div', 'hx-temps');
    for (const [key, label, cmd, max] of [
      ['extruder', 'Nozzle', 'M104', 300],
      ['heater_bed', 'Bed', 'M140', 120],
    ] as const) {
      const c = el('div', 'hx-card hx-heat');
      c.innerHTML = `<div class="hx-heat-head"><span>${label}</span><b class="now"></b></div><div class="hx-heat-target"><button aria-label="${label} target down">−</button><output aria-live="polite"></output><button aria-label="${label} target up">+</button></div>`;
      const out = c.querySelector('output') as HTMLOutputElement;
      const [down, up] = c.querySelectorAll('button');
      const set = (d: number) => {
        const cur = Number((this.s[key]?.target as number) ?? 0);
        const v = Math.max(0, Math.min(max, cur + d));
        this.gcode(`${cmd} S${v}`);
      };
      down.addEventListener('click', () => set(-5));
      up.addEventListener('click', () => set(5));
      this.refs[`${key}HeatNow`] = c.querySelector('.now') as HTMLElement;
      this.refs[`${key}HeatTarget`] = out;
      const off = el('button', 'hx-btn', 'Off');
      off.addEventListener('click', () => this.gcode(`${cmd} S0`));
      c.appendChild(off);
      wrap.appendChild(c);
    }
    const presets = el('div', 'hx-card hx-presets');
    presets.appendChild(el('span', 'hx-presets-label', 'Material'));
    for (const [name, n, b] of [
      ['PLA', 215, 60],
      ['PETG', 240, 85],
      ['ABS', 250, 100],
      ['TPU', 225, 50],
    ] as const) {
      const btn = el('button', 'hx-btn', `<b>${name}</b><small>${n}° / ${b}°</small>`);
      btn.addEventListener('click', () => this.gcode(`M104 S${n}\nM140 S${b}`));
      presets.appendChild(btn);
    }
    const cool = el('button', 'hx-btn', '<b>Cool down</b><small>all off</small>');
    cool.addEventListener('click', () => this.gcode('TURN_OFF_HEATERS'));
    presets.appendChild(cool);
    wrap.appendChild(presets);
    s.appendChild(wrap);
    return s;
  }

  private buildConsole(): HTMLElement {
    const s = this.screenEl('console');
    this.consoleList = el('ol', 'hx-console');
    this.consoleList.setAttribute('aria-live', 'polite');
    s.appendChild(this.consoleList);
    const form = el('form', 'hx-console-input');
    const input = el('input');
    input.placeholder = 'G-code, e.g. G28 or HELP';
    input.setAttribute('aria-label', 'G-code command');
    input.autocomplete = 'off';
    const send = el('button', 'hx-btn primary', 'Send');
    form.append(input, send);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (input.value.trim()) this.gcode(input.value.trim());
      input.value = '';
    });
    s.appendChild(form);
    return s;
  }

  private addConsole(l: ConsoleLine): void {
    const li = el('li', `hx-c-${l.type}`);
    li.textContent = l.message;
    this.consoleList.appendChild(li);
    while (this.consoleList.children.length > 300) this.consoleList.firstChild?.remove();
    this.consoleList.scrollTop = this.consoleList.scrollHeight;
  }

  private buildSettings(): HTMLElement {
    const s = this.screenEl('settings');
    const set = this.settings;
    const card = el('div', 'hx-card hx-settings');
    const prof = el('label', 'hx-field', '<span>Printer</span>');
    const sel = el('select');
    for (const p of set.profiles) {
      const o = el('option');
      o.value = p.id;
      o.textContent = p.name;
      o.selected = p.id === set.profileId;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => set.onProfile(sel.value));
    prof.appendChild(sel);
    card.appendChild(prof);
    const speed = el('div', 'hx-field', '<span>Simulation speed</span>');
    const seg = el('div', 'hx-seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Simulation speed');
    for (const v of set.speeds) {
      const b = el('button', v === set.speed ? 'on' : '', `${v}×`);
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(v === set.speed));
      b.addEventListener('click', () => {
        set.onSpeed(v);
        seg.querySelectorAll('button').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-checked', String(x === b));
        });
      });
      seg.appendChild(b);
    }
    speed.appendChild(seg);
    card.appendChild(speed);
    const color = el('label', 'hx-field', '<span>Filament color</span>');
    const ci = el('input');
    ci.type = 'color';
    ci.value = '#e8743b';
    ci.addEventListener('input', () => set.onFilamentColor(ci.value));
    color.appendChild(ci);
    card.appendChild(color);
    const restart = el('button', 'hx-btn', 'Firmware restart');
    restart.addEventListener('click', () => this.call('printer.firmware_restart'));
    card.appendChild(restart);
    s.appendChild(card);
    return s;
  }

  /****************************************************************
   * State
   ****************************************************************/

  private apply(diff: Status): void {
    for (const [k, v] of Object.entries(diff)) this.s[k] = { ...(this.s[k] || {}), ...v };
    const s = this.s;
    const wh = s.webhooks || {};
    const ps = s.print_stats || {};
    const st = String(ps.state || 'standby');
    const ready = wh.state === 'ready';
    const waiting = ps.waiting_for as string | null;
    const stateText = !ready
      ? 'Shutdown'
      : st === 'printing'
        ? waiting
          ? `Heating ${waiting === 'heater_bed' || waiting === 'bed' ? 'bed' : waiting === 'extruder' ? 'nozzle' : ''}`.trim()
          : 'Printing'
        : st[0].toUpperCase() + st.slice(1).replace('standby', 'Ready');
    this.refs.state.textContent = stateText === 'Standby' ? 'Ready' : stateText;
    this.refs.state.dataset.state = ready ? st : 'shutdown';
    const ex = s.extruder || {};
    const bed = s.heater_bed || {};
    // a heater the printer doesn't report (none configured): a dash, not 0°
    const temp = (h: Record<string, unknown>, d: number) =>
      h.temperature === undefined || h.temperature === null ? '–' : `${Number(h.temperature).toFixed(d)}°`;
    this.refs.barTemps.textContent = `Nozzle ${temp(ex, 0)}  Bed ${temp(bed, 0)}`;
    for (const [key, h] of [['extruder', ex], ['heater_bed', bed]] as const) {
      this.refs[`${key}Now`].textContent = temp(h, 1);
      const target = Number(h.target ?? 0);
      this.refs[`${key}Target`].textContent = target > 0 ? `→ ${target.toFixed(0)}°` : 'off';
      this.refs[`${key}Power`].style.width = `${Math.round(Number(h.power ?? 0) * 100)}%`;
      this.refs[`${key}HeatNow`].textContent = temp(h, 1);
      this.refs[`${key}HeatTarget`].textContent = target > 0 ? `${target.toFixed(0)}°` : 'Off';
    }
    // job
    const vs = s.virtual_sdcard || {};
    const progress = Number(vs.progress ?? 0);
    const active = st === 'printing' || st === 'paused';
    const ring = this.refs.ring as unknown as SVGCircleElement;
    const circ = 2 * Math.PI * 52;
    ring.style.strokeDasharray = `${circ}`;
    ring.style.strokeDashoffset = `${circ * (1 - (active || st === 'complete' ? progress : 0))}`;
    this.refs.ringLabel.textContent = active || st === 'complete' ? `${Math.floor(progress * 100)}%` : '—';
    const dur = Number(ps.print_duration ?? 0);
    const left = progress > 0.01 ? (dur / progress) * (1 - progress) : 0;
    this.refs.jobTitle.textContent = active || st === 'complete' || st === 'cancelled' || st === 'error' ? String(ps.filename || '') : 'Nothing printing';
    this.refs.jobSub.textContent = active
      ? `${fmtTime(dur)} elapsed${left ? `, about ${fmtTime(left)} left` : ''}${waiting ? ', waiting for heat' : ''}`
      : st === 'complete'
        ? `Done in ${fmtTime(dur)}, ${(Number(ps.filament_used ?? 0) / 1000).toFixed(2)} m of filament`
        : st === 'error'
          ? String(ps.message || 'Stopped by an error')
          : st === 'cancelled'
            ? 'Cancelled'
            : 'Pick a file to start';
    this.renderJobActions(st);
    // position
    const pos = (s.motion_report?.live_position as number[]) || [0, 0, 0];
    this.refs.pos.querySelectorAll('b[data-a]').forEach((b) => {
      const i = Number((b as HTMLElement).dataset.a);
      b.textContent = pos[i].toFixed(2);
    });
    const homed = String(s.toolhead?.homed_axes ?? '');
    (this.refs.pos.querySelector('.hx-homed') as HTMLElement).textContent = homed ? `Homed ${homed.toUpperCase()}` : 'Not homed';
    (this.refs.pos.querySelector('.hx-speed') as HTMLElement).textContent = `${Number(s.motion_report?.live_velocity ?? 0).toFixed(0)} mm/s`;
    const fan = Number(s.fan?.speed ?? 0);
    (this.refs.pos.querySelector('.hx-fan') as HTMLElement).textContent = `Fan ${Math.round(fan * 100)}%`;
    if (document.activeElement !== this.refs.fanRange) {
      (this.refs.fanRange as HTMLInputElement).value = String(Math.round(fan * 100));
      ((this.refs.fanRange.parentElement as HTMLElement).querySelector('b') as HTMLElement).textContent = `${Math.round(fan * 100)}%`;
    }
    // shutdown overlay
    const sh = this.refs.shutdown;
    sh.hidden = ready;
    if (!ready) {
      sh.innerHTML = `<div class="hx-card"><h2>Printer stopped</h2><p></p><button class="hx-btn primary">Firmware restart</button></div>`;
      (sh.querySelector('p') as HTMLElement).textContent = String(wh.state_message || '');
      (sh.querySelector('button') as HTMLElement).addEventListener('click', () => this.call('printer.firmware_restart'));
    }
  }

  private lastActions = '';
  private renderJobActions(st: string): void {
    if (st === this.lastActions) return;
    this.lastActions = st;
    const box = this.refs.jobActions;
    box.innerHTML = '';
    const add = (label: string, cls: string, fn: () => void) => {
      const b = el('button', `hx-btn ${cls}`, label);
      b.addEventListener('click', fn);
      box.appendChild(b);
    };
    if (st === 'printing') {
      add('Pause', '', () => this.call('printer.print.pause'));
      add('Cancel', 'danger', () => this.confirm('Cancel the print?', 'The heaters turn off.', 'Cancel print', () => this.call('printer.print.cancel')));
    } else if (st === 'paused') {
      add('Resume', 'primary', () => this.call('printer.print.resume'));
      add('Cancel', 'danger', () => this.confirm('Cancel the print?', 'The heaters turn off.', 'Cancel print', () => this.call('printer.print.cancel')));
    } else {
      add('Print a file', 'primary', () => this.show('print'));
    }
  }

  private confirm(title: string, text: string, action: string, fn: () => void): void {
    const m = this.confirmBox;
    m.innerHTML = `<div class="hx-card hx-dialog" role="dialog" aria-modal="true"><h2></h2><p></p><div class="hx-row"><button class="hx-btn">Back</button><button class="hx-btn primary"></button></div></div>`;
    (m.querySelector('h2') as HTMLElement).textContent = title;
    (m.querySelector('p') as HTMLElement).textContent = text;
    const [back, ok] = m.querySelectorAll('button');
    ok.textContent = action;
    back.addEventListener('click', () => (m.hidden = true));
    ok.addEventListener('click', () => {
      m.hidden = true;
      fn();
    });
    m.hidden = false;
    (ok as HTMLButtonElement).focus();
  }

  private toastTimer = 0;
  toast(msg: string): void {
    const t = this.refs.toast;
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => t.classList.remove('on'), 2600);
  }
}
