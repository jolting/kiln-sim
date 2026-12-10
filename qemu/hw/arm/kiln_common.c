/*
 * Kiln simulator: what every Kiln board machine shares (kiln_common.h).
 *
 * Copyright (C) 2026  Hunter Laux
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/timer.h"
#include "qemu/main-loop.h"
#include "qemu/error-report.h"
#include "qapi/error.h"
#include "qemu/log.h"
#include "chardev/char-fe.h"
#include "chardev/char.h"
#include "target/arm/cpu.h"
#include "system/runstate.h"
#include <sys/mman.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
#include "kiln_common.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
static KilnBridge kiln_bridge_mem = { .magic = 0x4e4c494b, .version = 2 };
EMSCRIPTEN_KEEPALIVE void *kiln_bridge(void)
{
    return &kiln_bridge_mem;
}
KilnBridge *kiln_kb = &kiln_bridge_mem;
#else
KilnBridge *kiln_kb;
#endif

/****************************************************************
 * The host channel: events out, inputs in
 ****************************************************************/

static CharFrontend kiln_chr;
static bool kiln_chr_on;
static uint8_t kiln_in[sizeof(KilnRecord)];
static int kiln_in_len;
static const KilnHostHooks *hooks;

void kiln_event(uint8_t type, uint8_t unit, uint16_t index, uint32_t value)
{
    KilnRecord r = {
        .t_ns = cpu_to_le64(qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)),
        .type = type, .unit = unit,
        .index = cpu_to_le16(index), .value = cpu_to_le32(value),
    };
    if (KB) {
        uint32_t head = qatomic_read(&KB->ev_head), tail = qatomic_load_acquire(&KB->ev_tail);
        if (head - tail < KB_EV_COUNT) {
            KB->ev[head % KB_EV_COUNT] = r;
            qatomic_store_release(&KB->ev_head, head + 1);
        } else {
            KB->ev_lost++;
        }
    }
    if (!kiln_chr_on) {
        return;
    }
    qemu_chr_fe_write_all(&kiln_chr, (const uint8_t *)&r, sizeof(r));
}

/* A host input record: a pin's level, or an analog input's level */
static void kiln_apply_input(const KilnRecord *r)
{
    if (r->type == IN_GPIO_LEVEL && hooks && hooks->level) {
        hooks->level(r->unit, le16_to_cpu(r->index), le32_to_cpu(r->value));
    } else if (r->type == 0x82 && le16_to_cpu(r->index) < 16 && hooks && hooks->analog) {
        hooks->analog(r->unit, le16_to_cpu(r->index), le32_to_cpu(r->value));
    } else if (r->type == IN_RESET) {
        /* the board's reset line, as a brown-out or a reset button */
        qemu_system_reset_request(SHUTDOWN_CAUSE_HOST_UI);
    }
}

void kiln_publish_angle(int motor, double rad)
{
    if (KB && motor >= 0 && motor < 4) {
        KB->motor_angle[motor] = rad;
    }
}

/* The bridge's input records (the page's, in order) */
static void bridge_input_poll(void)
{
    uint32_t tail = qatomic_read(&KB->in_tail);
    uint32_t head = qatomic_load_acquire(&KB->in_head);
    for (; tail != head; tail++) {
        kiln_apply_input(&KB->in[tail % KB_IN_COUNT]);
    }
    qatomic_store_release(&KB->in_tail, tail);
}

static int kiln_can_receive(void *opaque)
{
    return sizeof(KilnRecord) - kiln_in_len;
}

static void kiln_receive(void *opaque, const uint8_t *buf, int size)
{
    while (size > 0) {
        int n = MIN(size, (int)sizeof(KilnRecord) - kiln_in_len);
        memcpy(kiln_in + kiln_in_len, buf, n);
        kiln_in_len += n;
        buf += n;
        size -= n;
        if (kiln_in_len == sizeof(KilnRecord)) {
            kiln_apply_input((KilnRecord *)kiln_in);
            kiln_in_len = 0;
        }
    }
}


/****************************************************************
 * The board's serial link over the bridge
 ****************************************************************/

static int (*serial_can_receive)(void);
static void (*serial_receive)(uint8_t ch);
static QEMUTimer *bridge_rx_timer;

static void lockstep_tx(void);

bool kiln_serial_tx(uint8_t ch)
{
    if (!KB) {
        return false;
    }
    uint32_t head = qatomic_read(&KB->tx_head);
    if (head - qatomic_load_acquire(&KB->tx_tail) < KB_TX_SIZE) {
        KB->tx[head % KB_TX_SIZE] = ch;
        qatomic_store_release(&KB->tx_head, head + 1);
    }
    lockstep_tx();
    return true;
}

/* The page's bytes in (browser): one at a time, as the receiver takes them */
static int64_t serial_byte_ns = 43403; /* 230400 baud until attached */

static void bridge_rx_poll(void *opaque)
{
    if (KB) {
        bridge_input_poll();
    }
    if (KB && serial_can_receive && serial_can_receive()) {
        uint32_t tail = qatomic_read(&KB->rx_tail);
        if (tail != qatomic_load_acquire(&KB->rx_head)) {
            uint8_t ch = KB->rx[tail % KB_RX_SIZE];
            qatomic_store_release(&KB->rx_tail, tail + 1);
            serial_receive(ch);
        }
    }
    /*
     * While bytes wait, one per byte time on the wire (10 bits at the
     * board's baud rate), as the real UART gets them; every millisecond
     * when none do (each poll costs the core a trip out of its translated
     * code). Lockstep's resume polls at once.
     */
    bool waiting = qatomic_read(&KB->rx_tail) != qatomic_load_acquire(&KB->rx_head);
    timer_mod(bridge_rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
              (waiting ? serial_byte_ns : 1000000));
}

void kiln_serial_attach(int (*can_receive)(void), void (*receive)(uint8_t ch),
                        uint32_t baud)
{
    serial_can_receive = can_receive;
    serial_receive = receive;
    serial_byte_ns = 10 * NANOSECONDS_PER_SECOND / baud;
    if (KB && !bridge_rx_timer) {
        bridge_rx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, bridge_rx_poll, NULL);
        timer_mod(bridge_rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 20000);
    }
}

/****************************************************************
 * The emulated clock for the host (KILN_VCLOCK=<file>): a page that
 * klippy's patched get_monotonic() reads, so the whole printer runs on
 * this chip's time
 ****************************************************************/

typedef struct {
    uint32_t seq;        /* odd while being written */
    uint32_t pad;
    int64_t virt_ns;     /* the emulated clock ... */
    int64_t host_ns;     /* ... at this host CLOCK_MONOTONIC_RAW time */
    double rate;         /* emulated ns per host ns, lately */
} KilnVClock;
static KilnVClock *vclock;
static QEMUTimer *vclock_timer;
static int64_t vclock_prev_virt, vclock_prev_host;
static int64_t vclock_virt0, vclock_host0; /* for the real-time cap */
/*
 * The clock page's period (a host on wall time, native klippy,
 * interpolates between updates: kept short), the shortest sleep worth
 * taking at an idle jump, and the lead allowed to code that never idles.
 */
#define VCLOCK_PERIOD_NS 20000      /* a host on the page (native klippy) */
#define VCLOCK_PERIOD_BRIDGE_NS 1000000 /* the browser: the page reads it now and then */
#define VCLOCK_MIN_SLEEP_NS 2000
#define VCLOCK_BUSY_LEAD_NS 2000000

static int64_t host_raw_ns(void)
{
    struct timespec ts;
    /* Emscripten has no CLOCK_MONOTONIC_RAW (the call fails) */
    if (clock_gettime(CLOCK_MONOTONIC_RAW, &ts) != 0) {
        clock_gettime(CLOCK_MONOTONIC, &ts);
    }
    return ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

/* KILN_FREE_RUN=1: no real-time cap, for a host that also runs on this
 * clock (klippy in the page) or no host at all */
static bool vclock_free_run;

/*
 * Free-running or not (the page can switch it any time). Back from
 * free-running, wall time starts again from here: the clock doesn't wait
 * for wall time to catch up with the lead it took. vCPU thread only.
 */
static bool vclock_is_free_run(void)
{
    static bool was_free;
    bool free = vclock_free_run || (KB && (qatomic_read(&KB->flags) & KB_FREE_RUN));
    if (was_free && !free) {
        vclock_virt0 = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        vclock_host0 = host_raw_ns();
    }
    was_free = free;
    return free;
}

static void vclock_sleep_ns(int64_t ns)
{
#ifdef __EMSCRIPTEN__
    /* Emscripten's nanosleep spins; a futex wait blocks the thread */
    static uint32_t never;
    emscripten_futex_wait(&never, 0, ns / 1e6);
#else
    struct timespec ts = { ns / 1000000000, ns % 1000000000 };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
#endif
}

/*
 * Lockstep with a host on this clock (klippy in the page): the board runs
 * to the host's limit, then parks until the host has worked and set a new
 * one. The parking happens at an idle point (helper_kiln_idle, no lock
 * held); a timer at the limit ends the icount slice there, so the idle
 * jump never passes it. A byte sent pulls the limit in to
 * LOCKSTEP_TX_LATENCY_NS later (the serial line's latency), so the host
 * reads the board's messages promptly. vCPU thread only.
 */
#define LOCKSTEP_TX_LATENCY_NS 50000
static QEMUTimer *lockstep_timer;
static int64_t lockstep_attn_at = INT64_MAX;

static bool lockstep_on(void)
{
    return KB && (qatomic_read(&KB->flags) & KB_LOCKSTEP);
}

static int64_t lockstep_limit(void)
{
    return MIN(qatomic_read(&KB->run_until_ns), lockstep_attn_at);
}

static void lockstep_arm(void)
{
    if (lockstep_timer) {
        timer_mod(lockstep_timer, lockstep_limit());
    }
}

static void lockstep_timer_cb(void *opaque)
{
    /* only ends the icount slice at the limit: the board parks at its
     * next idle point */
}

static void lockstep_tx(void)
{
    if (!lockstep_on() || lockstep_attn_at != INT64_MAX) {
        return;
    }
    lockstep_attn_at = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + LOCKSTEP_TX_LATENCY_NS;
    lockstep_arm();
}

static void lockstep_park(int64_t now)
{
    uint32_t seen = qatomic_read(&KB->run_seq);
    qatomic_and(&KB->flags, ~KB_ATTENTION);
    KB->park_virt_ns = now;
    qatomic_store_release(&KB->park_seq, KB->park_seq + 1);
#ifdef __EMSCRIPTEN__
    emscripten_futex_wake(&KB->park_seq, INT_MAX);
#endif
    while (qatomic_load_acquire(&KB->run_seq) == seen && lockstep_on()) {
#ifdef __EMSCRIPTEN__
        emscripten_futex_wait(&KB->run_seq, seen, 100);
#else
        g_usleep(50);
#endif
    }
    lockstep_attn_at = INT64_MAX;
    lockstep_arm();
    if (bridge_rx_timer) {
        timer_mod(bridge_rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL));
    }
}

/*
 * Never ahead of wall time: klippy runs on this clock but sleeps in real
 * time, so it may only ever wake early. The core skips idle time straight
 * to the next event (helper_kiln_idle), the jump that leads: it calls
 * this first, without the big lock (the main loop moves the host's
 * serial bytes meanwhile), and this sleeps until wall time gets there.
 */
static void vclock_pace(int64_t until_ns)
{
    if (lockstep_on()) {
        int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        if (now >= lockstep_limit() || until_ns > lockstep_limit()
            || (qatomic_read(&KB->flags) & KB_ATTENTION)) {
            lockstep_park(now);
        }
        return;
    }
    if (!vclock || vclock_is_free_run()) {
        return;
    }
    int64_t lead = (until_ns - vclock_virt0) - (host_raw_ns() - vclock_host0);
    if (lead > VCLOCK_MIN_SLEEP_NS) {
        vclock_sleep_ns(lead);
    }
}

static void vclock_update(void *opaque)
{
    int64_t v = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    int64_t h = host_raw_ns();
    double rate = vclock->rate;
    if (KB) {
        qatomic_set(&KB->clk_seq, KB->clk_seq + 1);
        smp_wmb();
        KB->clk_virt_ns = v;
        KB->clk_host_ns = h;
        KB->clk_rate = rate;
        smp_wmb();
        qatomic_set(&KB->clk_seq, KB->clk_seq + 1);
    }
    if (h - vclock_prev_host >= 10000000) { /* over 10 ms or more */
        rate = (double)(v - vclock_prev_virt) / (double)(h - vclock_prev_host);
        vclock_prev_virt = v;
        vclock_prev_host = h;
    }
    qatomic_set(&vclock->seq, vclock->seq + 1);
    smp_wmb();
    vclock->virt_ns = v;
    vclock->host_ns = h;
    vclock->rate = rate;
    smp_wmb();
    qatomic_set(&vclock->seq, vclock->seq + 1);
    /*
     * Code that never idles can also run ahead: then sleep here, keeping
     * the big lock (dropping it in a timer callback deadlocks the
     * clock's disabling at shutdown, qemu_clock_enable)
     */
    int64_t lead = (v - vclock_virt0) - (h - vclock_host0);
    if (lead > VCLOCK_BUSY_LEAD_NS && !vclock_is_free_run() && !lockstep_on()) {
        vclock_sleep_ns(lead);
    }
    timer_mod(vclock_timer, v + (KB ? VCLOCK_PERIOD_BRIDGE_NS : VCLOCK_PERIOD_NS));
}

static void vclock_init(void)
{
#ifdef __linux__
    /* sleeps of tens of microseconds, not the default 50 us of slack */
    prctl(PR_SET_TIMERSLACK, 1);
#endif
    const char *fr = getenv("KILN_FREE_RUN");
    vclock_free_run = fr && *fr == '1';
    const char *path = getenv("KILN_VCLOCK");
    if (!path) {
        if (!KB) {
            return;
        }
        /* a browser: the clock lives in the bridge (and a private page) */
        static KilnVClock private_clock;
        vclock = &private_clock;
        vclock->rate = 1.0;
        vclock_prev_virt = vclock_virt0 = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        vclock_prev_host = vclock_host0 = host_raw_ns();
        vclock_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, vclock_update, NULL);
        arm_kiln_idle_pace = vclock_pace;
        vclock_update(NULL);
        return;
    }
    int fd = open(path, O_RDWR | O_CREAT, 0644);
    if (fd < 0 || ftruncate(fd, 4096) < 0) {
        error_report("kiln: KILN_VCLOCK %s: %s", path, strerror(errno));
        exit(1);
    }
    vclock = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (vclock == MAP_FAILED) {
        error_report("kiln: KILN_VCLOCK mmap failed");
        exit(1);
    }
    memset(vclock, 0, sizeof(*vclock));
    vclock->rate = 1.0;
    vclock_prev_virt = vclock_virt0 = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    vclock_prev_host = vclock_host0 = host_raw_ns();
    vclock_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, vclock_update, NULL);
    arm_kiln_idle_pace = vclock_pace;
    vclock_update(NULL);
}


/*
 * A profile of the firmware (KB_PROFILE, or KILN_PROFILE natively): the
 * core's PC at pseudo-random points of the emulated clock (mean 100 us;
 * random so it doesn't lock to the firmware's periodic work)
 */
static QEMUTimer *profile_timer;
static uint32_t profile_rng = 0x12345678;

static void profile_cb(void *opaque)
{
    if (KB && !(qatomic_read(&KB->flags) & KB_PROFILE)) {
        /* off: look again in 10 ms */
        timer_mod(profile_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 10000000);
        return;
    }
    CPUARMState *env = &ARM_CPU(first_cpu)->env;
    kiln_event(EV_PC, 0, env->v7m.exception, env->regs[15]);
    profile_rng = profile_rng * 1664525u + 1013904223u;
    timer_mod(profile_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
              50000 + (profile_rng >> 16) * 100000 / 65536);
}

void kiln_common_init(const KilnHostHooks *h)
{
    hooks = h;
    Chardev *kchr = qemu_chr_find("kiln");
    if (kchr) {
        qemu_chr_fe_init(&kiln_chr, kchr, &error_fatal);
        qemu_chr_fe_set_handlers(&kiln_chr, kiln_can_receive, kiln_receive,
                                 NULL, NULL, NULL, NULL, true);
        kiln_chr_on = true;
    }
    vclock_init();
    if (KB || getenv("KILN_PROFILE")) {
        profile_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, profile_cb, NULL);
        timer_mod(profile_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 100000);
    }
    if (KB) {
        lockstep_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, lockstep_timer_cb, NULL);
        lockstep_arm();
    }
}
