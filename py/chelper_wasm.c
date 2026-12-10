// Klippy's C helper for Pyodide, in lockstep with the emulated board
//
// Pyodide has no threads and klippy's clock is the board's emulated
// clock, set by the host between steps. Klippy's chelper sources are
// compiled unmodified (py/build_chelper.sh); this file adds:
//  - serialqueue.c without its background thread: the host runs its
//    reactor one pass at a time (serialqueue_step) at the current time
//  - get_monotonic(): the time the host set (kiln_set_monotonic)
//  - serialqueue_pull_nowait(): a pull that never waits
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <pthread.h> // declared before the macros below
#define pthread_create(tid, attr, fn, data) (*(tid) = 0, 0)
#define pthread_join(tid, ret) 0
#include "serialqueue.c"
#undef pthread_create
#undef pthread_join
#include "pollreactor.c"

static double kiln_now = 1000.;

double
get_monotonic(void)
{
    return kiln_now;
}

void __visible
kiln_set_monotonic(double t)
{
    kiln_now = t;
}

// One go of the serialqueue's reactor at the current time: its file
// events (without waiting) and due timers, again while either did
// something. Returns when its next timer is due (PR_NEVER: none).
double __visible
serialqueue_step(struct serialqueue *sq)
{
    struct pollreactor *pr = sq->pr;
    int pass;
    for (pass = 0; pass < 16 && !pr->must_exit; pass++) {
        double eventtime = get_monotonic();
        int busy = 0;
        int ret = poll(pr->fds, pr->num_fds, 0);
        if (ret > 0) {
            int i;
            for (i = 0; i < pr->num_fds; i++)
                if (pr->fds[i].revents)
                    pr->fd_callbacks[i](pr->callback_data, eventtime);
            busy = 1;
        }
        if (eventtime >= pr->next_timer) {
            pollreactor_check_timers(pr, eventtime, 1);
            busy = 1;
        }
        if (!busy)
            break;
    }
    return pr->must_exit ? PR_NEVER : pr->next_timer;
}

// serialqueue_pull() when a message is waiting (returns 1), else 0
int __visible
serialqueue_pull_nowait(struct serialqueue *sq, struct pull_queue_message *pqm)
{
    if (list_empty(&sq->receiver.queue) && !pollreactor_is_exit(sq->pr))
        return 0;
    serialqueue_pull(sq, pqm);
    return 1;
}

// libc's free(), which klippy's cdef asks the library for (a shared
// library on Linux reaches libc; this side module doesn't re-export it)
void __visible
kiln_free(void *p)
{
    free(p);
}
