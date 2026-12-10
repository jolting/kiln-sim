/* SPDX-License-Identifier: GPL-3.0-or-later */
// Klippy's chelper under Pyodide has no threads (py/chelper_wasm.c):
// thread creation and joining do nothing; the work runs inline.
#ifndef KILN_NOTHREADS_H
#define KILN_NOTHREADS_H
#include <pthread.h>
#define pthread_create(tid, attr, fn, data) (*(tid) = 0, 0)
#define pthread_join(tid, ret) 0
#endif
