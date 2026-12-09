// G-code line parsing, the way Klipper's gcode.py reads a line: a command
// word (letter + number, or an extended command like SET_FAN_SPEED) and
// its parameters; comments after ';' dropped.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

export interface GCommand {
  cmd: string; // "G1", "M104", "SET_FAN_SPEED", ...
  params: Record<string, string>; // upper-case keys
  raw: string;
}

export function parseLine(line: string): GCommand | null {
  let s = line;
  const semi = s.indexOf(';');
  if (semi >= 0) s = s.slice(0, semi);
  s = s.trim();
  if (!s) return null;
  // Line numbers (N123 ... *checksum) are dropped
  if (/^N\d+/i.test(s)) s = s.replace(/^N\d+\s*/i, '').replace(/\*\d+$/, '');
  const m = /^([A-Za-z])\s*(-?\d+(?:\.\d+)?)/.exec(s);
  if (m && /^[GMT]$/i.test(m[1])) {
    // Classic: G1 X10 Y5.5 E0.2 (letters followed by numbers, spaces optional)
    const cmd = m[1].toUpperCase() + String(Number(m[2]));
    const rest = s.slice(m[0].length);
    const params: Record<string, string> = {};
    const re = /([A-Za-z])\s*([^A-Za-z\s]*)/g;
    let p: RegExpExecArray | null;
    while ((p = re.exec(rest))) params[p[1].toUpperCase()] = p[2];
    return { cmd, params, raw: line };
  }
  // Extended: NAME KEY=value KEY2=value
  const parts = s.split(/\s+/);
  const cmd = parts[0].toUpperCase();
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  }
  return { cmd, params, raw: line };
}

export function num(params: Record<string, string>, key: string, def?: number): number {
  const v = params[key];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Error on '${key}': missing ${key}`);
    return def;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Error on '${key}': unable to parse '${v}'`);
  return n;
}
