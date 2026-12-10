#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# A klippy on the emulated chip's clock: copies a Klipper tree's klippy
# into build/klippy/ with chelper's get_monotonic() reading the
# page the kiln-c5-mainboard machine writes (KILN_VCLOCK=<file>; without
# it, the system clock as before).
# usage: [KLIPPER=<Klipper checkout>] qemu/klippy_tree.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KLIPPER=${KLIPPER:-$HOME/workspace/kiln-c5-integration3/firmware/builds/klipper-mainline}
T=$HERE/../build/klippy
rm -rf "$T"
# Copies, not links: Python puts the script's realpath() on sys.path and
# chelper builds next to its own realpath()
(cd "$KLIPPER" && git ls-files klippy) | while read -r f; do
    mkdir -p "$T/$(dirname "$f")"
    cp "$KLIPPER/$f" "$T/$f"
done
rm "$T/klippy/chelper/pyhelper.c"
python3 - "$KLIPPER/klippy/chelper/pyhelper.c" "$T/klippy/chelper/pyhelper.c" <<'PY'
import sys
s = open(sys.argv[1]).read()
old = """double __visible
get_monotonic(void)
{"""
new = r'''#include <fcntl.h> // open
#include <stdint.h> // int64_t
#include <stdlib.h> // getenv
#include <sys/mman.h> // mmap

// The kiln-c5-mainboard machine's clock page (KILN_VCLOCK)
struct kiln_vclock {
    uint32_t seq, pad;
    int64_t virt_ns, host_ns;
    double rate;
};
static volatile struct kiln_vclock *kiln_vclock;
static int kiln_vclock_tried;
static double kiln_last;

static double
host_raw(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC_RAW, &ts);
    return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}

// The emulated chip's time (seconds, from 1000): the last published
// value, run on at the recent rate for at most 200us
static double
kiln_monotonic(void)
{
    struct kiln_vclock c;
    uint32_t seq;
    do {
        seq = kiln_vclock->seq;
        __sync_synchronize();
        c.virt_ns = kiln_vclock->virt_ns;
        c.host_ns = kiln_vclock->host_ns;
        c.rate = kiln_vclock->rate;
        __sync_synchronize();
    } while ((seq & 1) || seq != kiln_vclock->seq);
    double ahead = (host_raw() - (double)c.host_ns) * c.rate;
    if (ahead < 0.)
        ahead = 0.;
    if (ahead > 200000.)
        ahead = 200000.;
    double t = 1000. + ((double)c.virt_ns + ahead) * 1e-9;
    if (t < kiln_last)
        t = kiln_last;
    kiln_last = t;
    return t;
}

double __visible
get_monotonic(void)
{
    if (!kiln_vclock_tried) {
        kiln_vclock_tried = 1;
        const char *path = getenv("KILN_VCLOCK");
        if (path) {
            int fd = open(path, O_RDONLY);
            if (fd >= 0) {
                void *p = mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd, 0);
                if (p != MAP_FAILED)
                    kiln_vclock = p;
                close(fd);
            }
        }
    }
    if (kiln_vclock)
        return kiln_monotonic();
'''
assert old in s
s = s.replace(old, new)
open(sys.argv[2], 'w').write(s)
PY
# Kiln OS's Creator 5 extras (the motor module, the restart check)
KILN=${KILN:-$HOME/workspace/kiln-c5-integration3}
cp "$KILN"/klipper/creator5/extras/*.py "$T/klippy/extras/"
echo "klippy on the emulated clock: $T/klippy/klippy.py (with KILN_VCLOCK=<file>)"
