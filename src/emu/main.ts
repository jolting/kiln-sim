export {};
// The Creator 5 Pro mainboard firmware on QEMU (kiln-c5-mainboard) compiled
// to wasm. QEMU runs on its own threads; this page reads the machine's
// shared-memory bridge (see qemu/hw/arm/kiln_c5_mainboard.c, KilnBridge).

const QEMU_JS = '/qemu/qemu-system-arm.js';

// KilnBridge offsets
const FLAGS = 68, FREE_RUN = 1;
const CLK_SEQ = 8, CLK_VIRT = 16, TX_HEAD = 40, TX_TAIL = 44, EV_HEAD = 56, EV_TAIL = 60, EV_LOST = 64;
const TX = 72, TX_SIZE = 64 * 1024, RX_SIZE = 16 * 1024;
const EV = TX + TX_SIZE + RX_SIZE, EV_COUNT = 65536, REC = 16;

const $ = (id: string) => document.getElementById(id)!;
const status = (s: string) => { $('status').textContent = s; };

type Bridge = { mem: WebAssembly.Memory; base: number };

function readClock(b: Bridge): number {
  const d = new DataView(b.mem.buffer, b.base);
  for (;;) {
    const s0 = Atomics.load(new Uint32Array(b.mem.buffer, b.base + CLK_SEQ, 1), 0);
    if (s0 & 1) continue;
    const v = Number(d.getBigInt64(CLK_VIRT, true));
    const s1 = Atomics.load(new Uint32Array(b.mem.buffer, b.base + CLK_SEQ, 1), 0);
    if (s0 === s1) return v / 1e9;
  }
}

const PORTS = 'ABCDEFGHIJK';
function describe(type: number, unit: number, index: number, value: number): string {
  switch (type) {
    case 1: return `P${PORTS[unit]}${index} = ${value}`;
    case 2: return `P${PORTS[unit]}${index} mode ${value}`;
    case 3: return `TIMER${unit} reg 0x${index.toString(16)} = ${value}`;
    case 4: return `reset (flags 0x${(value >>> 0).toString(16)})`;
    case 5: return `motor ${unit} angle ${((value | 0) * 1e-5).toFixed(5)} rad`;
    case 6: return `motor ${unit} current ${index ? 'B' : 'A'} ${((value | 0) / 1000).toFixed(3)} A`;
    default: return `type ${type} unit ${unit} index ${index} value ${value}`;
  }
}

async function boot(image: string) {
  ($('boot') as HTMLButtonElement).disabled = true;
  if (!crossOriginIsolated) {
    status('This page needs cross-origin isolation (COOP/COEP headers) for shared memory.');
    return;
  }
  status('Loading the emulator (about 50 MB)…');
  const fw = new Uint8Array(await (await fetch(image)).arrayBuffer());
  let memory: WebAssembly.Memory | undefined;
  const factory = (await import(/* @vite-ignore */ new URL(QEMU_JS, location.href).href)).default;
  const t0 = performance.now();
  const M = await factory({
    arguments: ['-M', 'kiln-c5-mainboard', '-kernel', '/fw.bin', '-display', 'none',
                '-icount', 'shift=0,sleep=off', '-d', 'guest_errors',
                '-monitor', 'none', '-serial', 'null'],
    locateFile: (p: string) => new URL(p, new URL(QEMU_JS, location.href)).href,
    instantiateWasm(imports: any, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
      memory = imports.env?.memory ?? imports.a?.memory;
      WebAssembly.instantiateStreaming(fetch(new URL('qemu-system-arm.wasm', new URL(QEMU_JS, location.href))), imports)
        .then((r) => done(r.instance, r.module));
      return {};
    },
    preRun: [(m: any) => m.FS.writeFile('/fw.bin', fw)],
    print: (s: string) => console.log('[qemu]', s),
    printErr: (s: string) => { if (s && !s.includes('unsupported syscall')) console.log('[qemu]', s); },
  });
  if (!memory) { status('Could not reach the emulator memory.'); return; }
  const b: Bridge = { mem: memory, base: Number(M._kiln_bridge()) };
  status('Running');
  const flags = new Uint32Array(b.mem.buffer, b.base + FLAGS, 1);
  const setFree = (on: boolean) => on ? Atomics.or(flags, 0, FREE_RUN) : Atomics.and(flags, 0, ~FREE_RUN);
  const free = $('freerun') as HTMLInputElement;
  setFree(free.checked);
  free.addEventListener('change', () => setFree(free.checked));
  let lastVirt = readClock(b), lastWall = performance.now();

  const txText: string[] = [];
  const log: string[] = [];
  let events = 0;
  setInterval(() => {
    const u32 = new Uint32Array(b.mem.buffer, b.base, 18);
    const u8 = new Uint8Array(b.mem.buffer, b.base);
    const d = new DataView(b.mem.buffer, b.base);
    // USART0 bytes
    let tail = u32[TX_TAIL / 4];
    const head = Atomics.load(u32, TX_HEAD / 4);
    for (; tail !== head; tail = (tail + 1) >>> 0)
      txText.push(u8[TX + (tail % TX_SIZE)].toString(16).padStart(2, '0'));
    Atomics.store(u32, TX_TAIL / 4, tail);
    if (txText.length > 4096) txText.splice(0, txText.length - 4096);
    // events
    let et = u32[EV_TAIL / 4];
    const eh = Atomics.load(u32, EV_HEAD / 4);
    for (; et !== eh; et = (et + 1) >>> 0) {
      const o = EV + (et % EV_COUNT) * REC;
      const t = Number(d.getBigUint64(o, true)) / 1e9;
      log.push(`${t.toFixed(6)}  ${describe(u8[o + 8], u8[o + 9], d.getUint16(o + 10, true), d.getUint32(o + 12, true))}`);
      events++;
    }
    Atomics.store(u32, EV_TAIL / 4, et);
    if (log.length > 200) log.splice(0, log.length - 200);

    const virt = readClock(b), nowMs = performance.now(), wall = (nowMs - t0) / 1000;
    $('virt').textContent = `${virt.toFixed(3)} s`;
    $('wall').textContent = `${wall.toFixed(1)} s`;
    if (nowMs - lastWall >= 1000) {
      $('speed').textContent = `${((virt - lastVirt) / ((nowMs - lastWall) / 1000)).toPrecision(3)}× real time`;
      lastVirt = virt; lastWall = nowMs;
    }
    $('events').textContent = `${events} (lost ${u32[EV_LOST / 4]})`;
    if (Math.floor(nowMs / 500) !== Math.floor((nowMs - 100) / 500)) {
      $('tx').textContent = txText.join(' ');
      $('log').textContent = log.slice(-40).join('\n');
    }
  }, 100);
}

$('boot').addEventListener('click', () => boot(($('image') as HTMLSelectElement).value));
