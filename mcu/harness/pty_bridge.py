#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# A pseudo-terminal in front of run_mcu.mjs, for a real klippy:
#   pty_bridge.py /tmp/kiln-sim-mcu     then klippy's [mcu] serial: /tmp/kiln-sim-mcu
import os, select, signal, subprocess, sys, tty

link = sys.argv[1] if len(sys.argv) > 1 else '/tmp/kiln-sim-mcu'
master, slave = os.openpty()
tty.setraw(slave)
if os.path.lexists(link):
    os.unlink(link)
os.symlink(os.ttyname(slave), link)
here = os.path.dirname(os.path.abspath(__file__))
node = subprocess.Popen(['node', os.path.join(here, 'run_mcu.mjs')],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
def stop(*a):
    node.send_signal(signal.SIGTERM)
    node.wait()
    os.unlink(link)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
out = node.stdout.fileno()
while True:
    r, _, _ = select.select([master, out], [], [])
    if master in r:
        data = os.read(master, 4096)
        node.stdin.write(data)
        node.stdin.flush()
    if out in r:
        data = os.read(out, 4096)
        if not data:
            stop()
        os.write(master, data)
