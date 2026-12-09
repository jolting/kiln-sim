// Klipper's MCU code in WebAssembly: a virtual clock and the interrupts.
//
// Event-driven: when nothing is due, the clock jumps to the next timer, so
// every timer runs on its scheduled tick. Code takes a little time too:
// reading the clock advances it (below), which also ends Klipper's busy
// waits. The
// clock never passes the limit the host granted (the host keeps it at
// wall time when a real klippy is connected); there the firmware yields
// to JavaScript until the host grants more.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <stdint.h>
#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "board/irq.h" // irq_disable
#include "board/misc.h" // timer_from_us
#include "board/timer_irq.h" // timer_dispatch_many
#include "command.h" // DECL_CONSTANT
#include "sched.h" // DECL_INIT
#include "wasm_board.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
// Wait for the host to grant time or deliver input
EM_ASYNC_JS(void, js_wait, (void), { await Module.wasmWait(); });
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
static void js_wait(void) {}
#define EXPORT
#endif

static uint64_t now64;          // the clock, 64 bit
static uint64_t limit64;        // the host's grant
static uint32_t next_wake_time; // the next timer

uint64_t
wasm_clock64(void)
{
    return now64;
}

EXPORT double
wasm_now(void)
{
    return (double)now64;
}

// Let the clock run up to `until` ticks (a double: 53 bits are plenty)
EXPORT void
wasm_grant(double until)
{
    uint64_t u = (uint64_t)until;
    if (u > limit64)
        limit64 = u;
}

// Reading the clock costs a sixteenth of a tick: enough that busy waits
// end, little enough that the clock keeps to the host's grant
static uint32_t read_frac;
uint32_t
timer_read_time(void)
{
    if (!(++read_frac & 15))
        now64++;
    return (uint32_t)now64;
}

void
timer_kick(void)
{
    next_wake_time = (uint32_t)now64;
}

void
timer_init(void)
{
    timer_kick();
}
DECL_INIT(timer_init);

void irq_disable(void) {}
void irq_enable(void) {}
irqstatus_t irq_save(void) { return 0; }
void irq_restore(irqstatus_t flag) { (void)flag; }

void
irq_poll(void)
{
    wasm_serial_poll();
    if (!timer_is_before((uint32_t)now64, next_wake_time))
        next_wake_time = timer_dispatch_many();
}

// Nothing to do until the next timer or new input
void
irq_wait(void)
{
    if (!wasm_serial_pending()) {
        int32_t until_next = (int32_t)(next_wake_time - (uint32_t)now64);
        uint64_t target = now64 + (until_next > 0 ? (uint32_t)until_next : 0);
        if (target <= limit64) {
            now64 = target;
        } else {
            now64 = limit64 > now64 ? limit64 : now64;
            js_wait();
        }
    }
    irq_poll();
}
