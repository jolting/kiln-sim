// Klipper's MCU code in WebAssembly: entry point.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include "sched.h" // sched_main

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
// Runs for good; it yields to JavaScript in irq_wait() (Asyncify)
EMSCRIPTEN_KEEPALIVE void
wasm_main(void)
{
    sched_main();
}
#else
// The native build only generates Klipper's tables (compile_time_request.c)
int
main(void)
{
    sched_main();
    return 0;
}
#endif
