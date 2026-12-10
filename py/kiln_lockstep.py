# SPDX-License-Identifier: GPL-3.0-or-later
# Klippy under Pyodide in lockstep with the emulated board
#
# The board (QEMU's kiln-c5-mainboard in wasm) runs on its own threads
# and parks whenever it reaches the limit the host gave it (or soon after
# it sends bytes); while it is parked, the emulated clock stands still and
# klippy works. Klippy's monotonic clock IS the emulated clock: when the
# reactor would sleep, it lets the board run to its next timer instead
# and waits (JSPI) until the board parks. So the whole printer runs at
# whatever speed the host manages, deterministic, never late.
#
# The page provides (src/emu/klippyhost.js): js `kilnHost` (advance(t):
# run the board to t, a promise of the time it parked at; parkTime()),
# /dev/kiln (the board's UART) and /dev/kiln-gcode (G-code in, responses
# out).
#
# Copyright (C) 2026  Hunter Laux
# This file may be distributed under the terms of the GNU GPLv3 license.
import logging, os, sys, types

import js
from pyodide.ffi import run_sync

KLIPPY = '/klippy'
sys.path[:0] = [KLIPPY]
DEVICE = '/dev/kiln'

import chelper
chelper.check_build_c_library = lambda: os.path.join(KLIPPY, 'chelper',
                                                     chelper.DEST_LIB)
ffi_main, ffi_lib = chelper.get_ffi()
ffi_main.cdef("""
    void kiln_free(void *p);
    void kiln_set_monotonic(double t);
    double serialqueue_step(struct serialqueue *sq);
    int serialqueue_pull_nowait(struct serialqueue *sq
        , struct pull_queue_message *pqm);
""")

class _Lib:
    # klippy's lib, with libc's free() (the side module doesn't export it)
    def __init__(self, lib):
        self._lib = lib
    def __getattr__(self, name):
        return getattr(self._lib, 'kiln_free' if name == 'free' else name)
ffi_lib = chelper.FFI_lib = _Lib(ffi_lib)


######################################################################
# pyserial, the little serialhdl uses of it, on the board's UART device
######################################################################

class SerialException(OSError):
    pass

class Serial:
    def __init__(self, port=None, baudrate=9600, timeout=None, **kw):
        self.port = port
        self.baudrate = baudrate
        self.rts = True
        self.fd = None
    def open(self):
        self.fd = os.open(self.port, os.O_RDWR | os.O_NONBLOCK)
    def fileno(self):
        return self.fd
    def read(self, n=1):
        try:
            return os.read(self.fd, n)
        except BlockingIOError:
            return b''
    def write(self, data):
        return os.write(self.fd, data)
    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

sys.modules['serial'] = types.SimpleNamespace(
    Serial=Serial, SerialException=SerialException)

import util, reactor, serialhdl, klippy
util.clear_hupcl = lambda fd: None

# klippy's executor (virtual_sdcard's file reads) without its thread: its
# submit() runs the call inline when it isn't waiting for work
import extras.aio_executor as aio_executor
class InlineExecutor(aio_executor.Executor):
    def __init__(self, reactor, thread_name=""):
        self.reactor = reactor
        self._wait_for_work = False
    def join(self):
        pass
aio_executor.Executor = InlineExecutor


######################################################################
# The reactor: sleeping is letting the board run
######################################################################

class LockstepReactor(reactor.PollReactor):
    def __init__(self):
        reactor.PollReactor.__init__(self)
        self.serial_readers = []
        self._set_time(run_sync(js.kilnHost.parkTime()))
    def _set_time(self, t):
        ffi_lib.kiln_set_monotonic(t)
    def _pump(self):
        # the serialqueues at the current time, then their messages
        next_t = self.NEVER
        for sr in self.serial_readers:
            next_t = min(next_t, sr.kiln_pump())
        return next_t
    def _advance(self, waketime):
        t = run_sync(js.kilnHost.advance(waketime))
        self._set_time(t)
    def _check_fd_activity(self, timeout):
        sq_next = self._pump()
        res = reactor.PollReactor._check_fd_activity(self, 0.)
        if res or timeout <= 0.:
            return res
        now = self.monotonic()
        waketime = min(now + timeout, sq_next)
        if waketime > now:
            self._advance(waketime)
            self._pump()
        return reactor.PollReactor._check_fd_activity(self, 0.)
    def _sys_pause(self, waketime):
        while self.monotonic() < waketime:
            self._advance(waketime)
            self._pump()
        return self.monotonic()
    def finalize(self):
        # The reactor is dropped (a firmware restart makes a new one): its
        # greenlets are left suspended rather than each sent GreenletExit.
        # On JSPI a finished greenlet wakes its parent, often another of
        # these, not the one in finalize(), which would then wait forever.
        self._g_dispatch = None
        self._cached_dispatch_greenlets = []
        self._all_greenlets = []
        if self._pipe_fds is not None:
            os.close(self._pipe_fds[0])
            os.close(self._pipe_fds[1])
            self._pipe_fds = None


######################################################################
# serialhdl: the session without its background thread
######################################################################

def _start_session(self, serial_dev, serial_fd_type=b'u', client_id=0):
    self.serial_dev = serial_dev
    self.serialqueue = self.ffi_main.gc(
        self.ffi_lib.serialqueue_alloc(serial_dev.fileno(), serial_fd_type,
                                       client_id, self.sq_name),
        self.ffi_lib.serialqueue_free)
    self.kiln_response = self.ffi_main.new('struct pull_queue_message *')
    self.reactor.serial_readers.append(self)
    return _orig_start_session_rest(self, serial_fd_type)

def kiln_pump(self):
    # The background thread's loop, for the messages waiting now
    sq = self.serialqueue
    if sq is None:
        return self.reactor.NEVER
    next_t = ffi_lib.serialqueue_step(sq)
    response = self.kiln_response
    while ffi_lib.serialqueue_pull_nowait(sq, response):
        count = response.len
        if count < 0:
            break
        if response.notify_id:
            params = {'#sent_time': response.sent_time,
                      '#receive_time': response.receive_time}
            completion = self.pending_notifications.pop(response.notify_id)
            self.reactor.async_complete(completion, params)
            continue
        params = self.msgparser.parse(response.msg[0:count])
        params['#sent_time'] = response.sent_time
        params['#receive_time'] = response.receive_time
        hdl = (params['#name'], params.get('oid'))
        try:
            with self.lock:
                hdl = self.handlers.get(hdl, self.handle_default)
                hdl(params)
        except:
            logging.exception("%sException in serial callback",
                              self.warn_prefix)
    return next_t

def _orig_start_session_rest(self, serial_fd_type):
    # serialhdl.SerialReader._start_session after its thread start
    import msgproto
    completion = self.reactor.register_callback(self._get_identify_data)
    identify_data = completion.wait(self.reactor.monotonic() + 5.)
    if identify_data is None:
        logging.info("%sTimeout on connect", self.warn_prefix)
        self.disconnect()
        return False
    msgparser = msgproto.MessageParser(warn_prefix=self.warn_prefix)
    msgparser.process_identify(identify_data)
    self.msgparser = msgparser
    self.register_response(self.handle_unknown, '#unknown')
    if serial_fd_type == b'c':
        wire_freq = msgparser.get_constant_float('CANBUS_FREQUENCY', None)
    else:
        wire_freq = msgparser.get_constant_float('SERIAL_BAUD', None)
    if wire_freq is not None:
        self.ffi_lib.serialqueue_set_wire_frequency(self.serialqueue,
                                                    wire_freq)
    receive_window = msgparser.get_constant_int('RECEIVE_WINDOW', None)
    if receive_window is not None:
        self.ffi_lib.serialqueue_set_receive_window(self.serialqueue,
                                                    receive_window)
    return True

def _disconnect(self):
    if self.serialqueue is not None:
        if self in self.reactor.serial_readers:
            self.reactor.serial_readers.remove(self)
        self.ffi_lib.serialqueue_exit(self.serialqueue)
        self.serialqueue = None
    if self.serial_dev is not None:
        self.serial_dev.close()
        self.serial_dev = None
    # Abort any waiting commands and then restore ability to wait
    self.abort_wait_acks()
    self.pending_notifications.clear()
    self.can_wait_acks = True

serialhdl.SerialReader._start_session = _start_session
serialhdl.SerialReader.kiln_pump = kiln_pump
serialhdl.SerialReader.disconnect = _disconnect


######################################################################
# Start
######################################################################

# The objects the page shows (the panel's Moonraker-shaped status)
STATUS_OBJECTS = ('webhooks', 'toolhead', 'gcode_move', 'print_stats',
                  'virtual_sdcard', 'extruder', 'heater_bed', 'fan',
                  'motion_report', 'idle_timeout', 'temperature_sensor ',
                  'output_pin ', 'creator5_motor ')
STATUS_PERIOD = 0.25

def _publish_status(printer):
    import json
    def publish(eventtime):
        status = {}
        for name, obj in printer.lookup_objects():
            if (name.startswith(STATUS_OBJECTS)
                    and hasattr(obj, 'get_status')):
                try:
                    status[name] = obj.get_status(eventtime)
                except Exception:
                    logging.exception("status of %s", name)
        status['kiln'] = {'eventtime': eventtime}
        js.kilnHost.status(json.dumps(status, default=str))
        return eventtime + STATUS_PERIOD
    printer.get_reactor().register_timer(publish, printer.get_reactor().NOW)

def run(config_file):
    logging.basicConfig(level=logging.INFO, stream=sys.stdout,
                        format='%(message)s')
    # klippy's G-code terminal: the page's lines in, responses out
    gcode_fd = os.open('/dev/kiln-gcode', os.O_RDWR | os.O_NONBLOCK)
    start_args = {'config_file': config_file, 'start_reason': 'startup',
                  'gcode_fd': gcode_fd, 'software_version': 'kiln-sim',
                  'cpu_info': 'Pyodide', 'device': 'browser',
                  'linux_version': '?'}
    while True:
        r = LockstepReactor()
        printer = klippy.Printer(r, None, start_args)
        _publish_status(printer)
        res = printer.run()
        if res in ['exit', 'error_exit']:
            return res
        r.finalize()
        start_args['start_reason'] = res
