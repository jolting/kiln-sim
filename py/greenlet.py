# greenlet for Pyodide, on JSPI stack switching: each greenlet runs on its
# own suspendable stack (PyProxy.callPromising); switch() wakes the target
# and suspends the caller (run_sync) until something switches back. The
# part of greenlet's API Klipper's reactor uses.
#
# Copyright (C) 2026  Hunter Laux
# This file may be distributed under the terms of the GNU GPLv3 license.
import js
from pyodide.ffi import create_proxy, run_sync

js.eval("globalThis.kilnGreenletStart = (f) => queueMicrotask(() => f.callPromising().finally(() => f.destroy()))")


class GreenletExit(BaseException):
    pass


class error(Exception):
    pass


_current = None


def getcurrent():
    global _current
    if _current is None:
        g = greenlet.__new__(greenlet)
        g.run = None
        g.parent = None
        g._started = True
        g._dead = False
        g._resume = None
        g._inbox = None
        g._early = None
        _current = g
    return _current


def _pack(args, kwargs):
    if kwargs:
        return (args, kwargs)
    if len(args) == 1:
        return args[0]
    return args if args else None


class greenlet:
    def __init__(self, run=None, parent=None):
        if run is not None:
            self.run = run
        self.parent = parent if parent is not None else getcurrent()
        self._started = False
        self._dead = False
        self._resume = None
        self._inbox = None
        # a wake that came while its first turn was still queued
        self._early = None

    @property
    def dead(self):
        return self._dead

    def __bool__(self):
        return self._started and not self._dead

    def _wake(self, value, start_args=None):
        global _current
        _current = self
        if not self._started:
            self._started = True
            args, kwargs = start_args
            js.kilnGreenletStart(create_proxy(lambda: self._bootstrap(args, kwargs)))
        elif self._resume is None:
            # started, but its first turn hasn't run yet (queued): it takes
            # the value when it does (klippy's reactor finalize() throws
            # into every greenlet it made, such a one included)
            self._early = value
        else:
            self._inbox = value
            r, self._resume = self._resume, None
            r()

    def _suspend(self):
        def executor(resolve, reject):
            self._resume = resolve
        run_sync(js.Promise.new(create_proxy(executor)))
        global _current
        _current = self
        v, self._inbox = self._inbox, None
        if isinstance(v, _Throw):
            raise v.exc
        return v

    def switch(self, *args, **kwargs):
        cur = getcurrent()
        target = self
        while target._dead:
            target = target.parent
        if target is cur:
            return _pack(args, kwargs)
        target._wake(_pack(args, kwargs), (args, kwargs))
        return cur._suspend()

    def throw(self, typ=GreenletExit, val=None, tb=None):
        exc = typ(val) if val is not None or isinstance(typ, type) else typ
        cur = getcurrent()
        if not self._started:
            self._dead = True
            return self.parent.switch()
        self._wake(_Throw(exc))
        return cur._suspend()

    def _bootstrap(self, args, kwargs):
        early, self._early = self._early, None
        try:
            if isinstance(early, _Throw):
                raise early.exc
            result = self.run(*args, **kwargs)
        except GreenletExit as e:
            result = e
        self._dead = True
        parent = self.parent
        while parent._dead:
            parent = parent.parent
        parent._wake(result)


class _Throw:
    def __init__(self, exc):
        self.exc = exc
