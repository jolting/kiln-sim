#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""The host side of the kiln-c5-mainboard machine's channel.

usage: kiln_board.py SOCKET [--set PB0=1 ...] [--log FILE] [--seconds N]

QEMU runs with -chardev socket,id=kiln,path=SOCKET,server=on,wait=off.
Records, 16 bytes little endian: u64 time (ns of the emulated clock),
u8 type, u8 unit, u16 index, u32 value. From the machine: 1 GPIO level
(unit port 0=A, index pin), 2 GPIO mode (0 in, 1 out, 2 alternate,
3 analog), 3 timer register write (unit timer, index offset), 4 reset
(value: RCU_RSTSCK's flags), 5 motor angle (unit motor, value int32 in
10 urad), 6 motor current (unit motor, index phase, value int32 mA). To
it: 0x81 an input pin's level, 0x82 a pin's analog level (0-65535).
This prints them as text lines (or to --log), one per record.
"""
import argparse
import socket
import struct
import sys
import time

REC = struct.Struct('<QBBHI')
TIMER_REGS = {0x00: 'CTL0', 0x18: 'CHCTL0', 0x1c: 'CHCTL1', 0x20: 'CHCTL2', 0x28: 'PSC',
              0x2c: 'CAR', 0x30: 'CREP0', 0x34: 'CHCV0', 0x38: 'CHCV1', 0x3c: 'CHCV2',
              0x40: 'CHCV3', 0x44: 'CCHP'}


def pin_name(port, pin):
    return 'P%s%d' % (chr(65 + port), pin)


def describe(t, typ, unit, index, value):
    ts = '%12.6f' % (t / 1e9)
    if typ == 1:
        return '%s level %s %d' % (ts, pin_name(unit, index), value)
    if typ == 2:
        return '%s mode %s %s' % (ts, pin_name(unit, index), ('in', 'out', 'alt', 'analog')[value & 3])
    if typ == 3:
        return '%s timer TIMER%d %s 0x%x' % (ts, unit, TIMER_REGS.get(index, hex(index)), value)
    if typ == 4:
        return '%s reset flags 0x%08x' % (ts, value)
    sv = value - (1 << 32) if value & 0x80000000 else value
    if typ == 5:
        return '%s motor %d angle %.5f rad' % (ts, unit, sv * 1e-5)
    if typ == 6:
        return '%s motor %d current %s %.3f A' % (ts, unit, 'AB'[index & 1], sv * 1e-3)
    return '%s ? type %d unit %d index %d value %d' % (ts, typ, unit, index, value)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('socket')
    ap.add_argument('--set', nargs='*', default=[])
    ap.add_argument('--log')
    ap.add_argument('--seconds', type=float, default=0)
    a = ap.parse_args()
    s = socket.socket(socket.AF_UNIX)
    for _ in range(50):
        try:
            s.connect(a.socket)
            break
        except OSError:
            time.sleep(0.1)
    for spec in a.set:
        name, val = spec.split('=')
        s.sendall(REC.pack(0, 0x81, ord(name[1].upper()) - 65, int(name[2:]), int(val)))
    out = open(a.log, 'w', buffering=1) if a.log else sys.stdout
    end = time.time() + a.seconds if a.seconds else None
    buf = b''
    s.settimeout(0.2)
    while end is None or time.time() < end:
        try:
            data = s.recv(65536)
        except socket.timeout:
            continue
        if not data:
            break
        buf += data
        while len(buf) >= REC.size:
            out.write(describe(*REC.unpack_from(buf)) + '\n')
            buf = buf[REC.size:]


if __name__ == '__main__':
    main()
