/* SPDX-License-Identifier: GPL-3.0-or-later */
// prctl() for klippy's chelper under Emscripten: thread names only, and
// there are no threads (py/chelper_wasm.c)
#ifndef KILN_SYS_PRCTL_H
#define KILN_SYS_PRCTL_H
#define PR_SET_NAME 15
#define PR_SET_TIMERSLACK 29
static inline int prctl(int option, ...) { (void)option; return 0; }
#endif
