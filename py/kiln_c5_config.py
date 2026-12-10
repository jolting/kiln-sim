# SPDX-License-Identifier: GPL-3.0-or-later
# The Creator 5 Pro's Kiln OS printer config for the simulator, from a
# Kiln OS tree: its klipper/creator5/*.cfg as they are, in config/kiln/,
# with only what the emulated printer needs changed, and config/c5-kiln.cfg
# including them as the printer's printer.cfg does (with the Pro's
# extras, no probe, and the tool changer's sections).
#
# Changed:
#  - creator5.cfg drives the main board through stock's firmware
#    ([creator5_mclib]); the simulator runs Kiln's main board firmware,
#    whose motor control is set up by [creator5_motor] (stageb-bench.cfg):
#    each [creator5_mclib stepper_*] becomes [creator5_motor stepper_*]
#    with the same motor constants and currents, mode open_loop;
#  - the steppers' pins: stock's virtual pins (PJ4-6 X, PJ0-2 Y, PJ8-10 Z,
#    enable active low) as Kiln firmware's (motor0-2_step/dir/enable,
#    enable active high: creator5_motor refuses an inverted one), as in
#    stageb-bench.cfg;
#  - [output_pin step_inhibit_1/2] (PH2, PH3) go: stock firmware's
#    step-inhibit flags, which Kiln's main board firmware doesn't have
#    (its pins are PA-PE and motor0-2_*);
#  - the boards' serial ports: the emulated boards' (c5-kiln.cfg).
#
# usage: python3 kiln_c5_config.py <Kiln OS tree> <out dir (config/)>
#
# Copyright (C) 2026  Hunter Laux

import os
import re
import sys

KILN, OUT = sys.argv[1], sys.argv[2]
SRC = os.path.join(KILN, 'klipper', 'creator5')
FILES = ('creator5.cfg', 'creator5-pro.cfg', 'toolchanger.cfg', 'unit.cfg',
         'z-no-probe.cfg', 'probe-stock.cfg')


def mclib_to_motor(text):
    # one [creator5_mclib stepper_*] section: its options up to the next
    # section or a blank line followed by a comment block
    def repl(m):
        stepper = m.group(1)
        body = m.group(2)
        opts = dict(re.findall(r'^(\w+):\s*(\S+)', body, re.M))
        keep = ('run_current', 'hold_current', 'phase_resistance',
                'phase_inductance', 'torque_constant')
        lines = ['[creator5_motor %s]' % (stepper,),
                 '# simulator: stock firmware\'s [creator5_mclib] as Kiln '
                 'firmware\'s [creator5_motor]',
                 'mode: open_loop']
        lines += ['%s: %s' % (k, opts[k]) for k in keep if k in opts]
        return '\n'.join(lines) + '\n'
    return re.sub(r'^\[creator5_mclib (stepper_\w+)\]\n((?:[^\[\n#].*\n)*)',
                  repl, text, flags=re.M)


PINS = {'PJ4': 'motor0_step', 'PJ5': 'motor0_dir', 'PJ6': 'motor0_enable',
        'PJ0': 'motor1_step', 'PJ1': 'motor1_dir', 'PJ2': 'motor1_enable',
        'PJ8': 'motor2_step', 'PJ9': 'motor2_dir', 'PJ10': 'motor2_enable'}


def drop_sections(text, names):
    for n in names:
        text = re.sub(r'^\[%s\]\n(?:[^\[\n#].*\n)*' % (re.escape(n),),
                      '# simulator: [%s] left out (stock firmware only)\n'
                      % (n,), text, flags=re.M)
    return text


def stock_pins_to_kiln(text):
    def repl(m):
        key, inv, pin = m.group(1), m.group(2), m.group(3)
        if pin not in PINS:
            return m.group(0)
        if key == 'enable_pin':
            inv = ''  # stock's enable is active low, Kiln's active high
        return '%s: %s%s' % (key, inv, PINS[pin])
    return re.sub(r'^(step_pin|dir_pin|enable_pin):\s*(!?)(PJ\d+)\s*$', repl,
                  text, flags=re.M)


os.makedirs(os.path.join(OUT, 'kiln'), exist_ok=True)
for f in FILES:
    text = open(os.path.join(SRC, f)).read()
    if f == 'creator5.cfg':
        text = stock_pins_to_kiln(mclib_to_motor(text))
        text = drop_sections(text, ('output_pin step_inhibit_1',
                                    'output_pin step_inhibit_2'))
        assert 'PH2' not in re.sub(r'#.*', '', text), 'step inhibit left'
        assert not re.search(r'^\w+_pin:\s*!?PJ\d', text, re.M), \
            'a stock motor pin left'
        assert not re.search(r'^\[creator5_mclib', text, re.M), \
            'a creator5_mclib section left'
    open(os.path.join(OUT, 'kiln', f), 'w').write(text)

open(os.path.join(OUT, 'c5-kiln.cfg'), 'w').write('''\
# The Creator 5 Pro on Kiln OS's printer config (py/kiln_c5_config.py
# made this and config/kiln/ from a Kiln OS tree): what printer.cfg
# includes on a Pro without a probe, and the tool changer's sections.
[include kiln/creator5.cfg]
[include kiln/creator5-pro.cfg]
[include kiln/z-no-probe.cfg]
[include kiln/toolchanger.cfg]
[include kiln/unit.cfg]

# Kiln's creator5.cfg sets max_velocity 230 for the cap at 1.8 A on a 24 V
# bus (238.9 mm/s); creator5_motor computes it on the board's 22.08 V:
# 219.5 mm/s, and refuses 230. Below that here until Kiln picks one.
[printer]
max_velocity: 215

# the emulated boards
[mcu]
serial: /dev/kiln

[mcu eboard]
serial: /dev/kiln-eboard

[mcu eheaterboard]
serial: /dev/kiln-heater
''')
print('config/c5-kiln.cfg and config/kiln/ from', SRC)
