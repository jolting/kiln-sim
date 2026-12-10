/*
 * Kiln printer simulator: the GD32H757 (Cortex-M7) of the Flashforge
 * Creator 5's main board, running the exact firmware image Kiln OS
 * flashes (machine "kiln-c5-mainboard", the image with -kernel).
 *
 * Modeled so far:
 *  - the core: QEMU's Cortex-M7 (NVIC, SysTick, MPU, FPU) at 600 MHz;
 *  - memory: flash at 0x08000000 (3840 KiB) holding the image, ITCM,
 *    DTCM, the AXI SRAM;
 *  - DWT's cycle counter (Klipper's clock), from QEMU's virtual clock;
 *  - RCU and PMU: what they report, so that clock setup completes (the
 *    stable bits follow their enables, the clock switch status its
 *    selection, the core voltage is ready);
 *  - USART0 (the link to the SoC, Klipper's serial port), on -serial;
 *  - GPIO ports A-K: modes, outputs, inputs the host sets;
 *  - TIMER0-7: counters on the emulated clock, update interrupts, and
 *    their compare/period/mode/enable registers reported (PWM);
 *  - the free watchdog (FWDGT): a reset when it isn't fed, with the
 *    reset flag in RCU_RSTSCK; RAM keeps its contents over a reset;
 *  - with KILN_VCLOCK=<file>: the emulated clock in a shared page, for
 *    klippy's get_monotonic() (qemu/klippy_tree.sh), so that the whole
 *    printer runs on the chip's time;
 *  - in a browser (Emscripten): USART0, the events and the clock on a
 *    shared-memory bridge the page reads (kiln_bridge());
 *  - with -chardev ...,id=kiln: pin and timer events out, input levels
 *    in (16 byte records, kiln_board.py has the format);
 *  - every other peripheral register: a store that reads back what was
 *    written, logging the first access to each 1 KiB block (-d unimp),
 *    which shows what to model next.
 * Register layouts from Kiln OS's GD32H7 header (Klipper's gd32h7.h).
 *
 * Copyright (C) 2026  Hunter Laux
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include <math.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
#include "qemu/units.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/log.h"
#include "qemu/timer.h"
#include "qemu/main-loop.h"
#include "hw/core/boards.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/clock.h"
#include "hw/core/irq.h"
#include "hw/arm/armv7m.h"
#include "hw/arm/boot.h"
#include "hw/arm/machines-qom.h"
#include "target/arm/cpu.h"
#include "exec/icount.h"
#include "system/address-spaces.h"
#include "system/system.h"
#include "chardev/char-fe.h"
#include "chardev/char.h"
#include "system/reset.h"
#include "system/runstate.h"

#define CPU_HZ          600000000ULL
#define FLASH_BASE      0x08000000
#define FLASH_SIZE      (3840 * KiB)
#define ITCM_BASE       0x00000000
#define ITCM_SIZE       (64 * KiB)
#define DTCM_BASE       0x20000000
#define DTCM_SIZE       (128 * KiB)
#define AXI_BASE        0x24000000
#define AXI_SIZE        (512 * KiB)
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define RCU_BASE        0x58024400
#define PMU_BASE        0x58005800
#define USART0_BASE     0x40011000
#define USART0_IRQ      37
#define DWT_BASE        0xe0001000
#define NUM_IRQ         224
#define FWDGT_BASE      0x58004800
#define GPIO_BASE       0x58020000
#define NPORTS          11
#define TIMER_HZ        300000000ULL

static ARMv7MState armv7m;
static MemoryRegion flash, itcm, dtcm, axi;

/* A record, little endian: time (ns of the emulated clock), type, unit,
 * index, value */
typedef struct QEMU_PACKED {
    uint64_t t_ns;
    uint8_t type;
    uint8_t unit;
    uint16_t index;
    uint32_t value;
} KilnRecord;

/*
 * In a browser (Emscripten): no sockets or pseudo-terminals. The page and
 * the machine share these rings in wasm memory (QEMU's wasm build runs on
 * threads over shared memory): USART0's bytes out, the page's bytes in,
 * the event records out, and the emulated clock. Each ring has one
 * writer and one reader; head and tail are only ever advanced with
 * atomics. kiln_bridge() gives the page their address.
 */
#define KB_TX_SIZE  (64 * 1024)
#define KB_RX_SIZE  (16 * 1024)
#define KB_EV_COUNT 65536
#define KB_FREE_RUN 1u   /* no real-time cap */
#define KB_LOCKSTEP 2u   /* the host drives the clock */
#define KB_ATTENTION 4u  /* lockstep: the host has work, park now */
typedef struct {
    uint32_t magic;               /* 'KILN' */
    uint32_t version;
    /* the emulated clock (as KILN_VCLOCK's page): seq odd while written */
    uint32_t clk_seq, clk_pad;
    int64_t clk_virt_ns, clk_host_ns;
    double clk_rate;
    uint32_t tx_head, tx_tail;    /* machine writes head, page tail */
    uint32_t rx_head, rx_tail;    /* page writes head, machine tail */
    uint32_t ev_head, ev_tail;    /* machine writes head, page tail */
    uint32_t ev_lost;
    uint32_t flags;               /* page sets: KB_FREE_RUN, KB_LOCKSTEP */
    /*
     * Lockstep (KB_LOCKSTEP): the host runs on this clock. The board
     * parks at an idle point once it reaches run_until (or soon after it
     * sends bytes), writes the time in park_virt_ns, bumps park_seq and
     * waits for run_seq to change; the host writes run_until only while
     * the board is parked, then bumps run_seq.
     */
    int64_t run_until_ns;
    int64_t park_virt_ns;
    uint32_t run_seq, park_seq;
    uint8_t tx[KB_TX_SIZE];
    uint8_t rx[KB_RX_SIZE];
    KilnRecord ev[KB_EV_COUNT];
} KilnBridge;
#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
static KilnBridge kiln_bridge_mem = { .magic = 0x4e4c494b, .version = 1 };
EMSCRIPTEN_KEEPALIVE void *kiln_bridge(void)
{
    return &kiln_bridge_mem;
}
#define KB (&kiln_bridge_mem)
#else
#define KB ((KilnBridge *)NULL)
#endif


/****************************************************************
 * Peripheral registers without a model: a sparse store
 ****************************************************************/

static GHashTable *regs;      /* address -> value */
static GHashTable *touched;   /* 1 KiB blocks already logged */
static MemoryRegion periph_mr;

static uint32_t store_get(hwaddr a)
{
    return GPOINTER_TO_UINT(g_hash_table_lookup(regs, GUINT_TO_POINTER(a)));
}

static void store_set(hwaddr a, uint32_t v)
{
    g_hash_table_insert(regs, GUINT_TO_POINTER(a), GUINT_TO_POINTER(v));
}

static void log_block(hwaddr a, bool write)
{
    hwaddr blk = a & ~0x3ffULL;
    if (!g_hash_table_contains(touched, GUINT_TO_POINTER(blk))) {
        g_hash_table_add(touched, GUINT_TO_POINTER(blk));
        qemu_log_mask(LOG_UNIMP, "kiln-c5: first %s in peripheral block "
                      "0x%08" HWADDR_PRIx " (at 0x%08" HWADDR_PRIx ")\n",
                      write ? "write" : "read", blk, a);
    }
}

static uint64_t periph_read(void *opaque, hwaddr off, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, false);
    uint32_t v = store_get(a & ~3ULL);
    return (v >> ((a & 3) * 8)) & ((size == 4) ? 0xffffffffu : ((1u << (size * 8)) - 1));
}

static void periph_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, true);
    hwaddr w = a & ~3ULL;
    unsigned sh = (a & 3) * 8;
    uint32_t mask = (size == 4) ? 0xffffffffu : (((1u << (size * 8)) - 1) << sh);
    store_set(w, (store_get(w) & ~mask) | (((uint32_t)val << sh) & mask));
}

static const MemoryRegionOps periph_ops = {
    .read = periph_read,
    .write = periph_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * RCU and PMU: the ready bits clock setup waits for
 ****************************************************************/

#define RCU_CTL         0x00
#define RCU_CFG0        0x08
#define RCU_RSTSCK      0x74
static uint32_t rst_flags = (1u << 27) | (1u << 26); /* PORRSTF, EPRSTF: power-on */
static MemoryRegion rcu_mr, pmu_mr;

static uint64_t rcu_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = store_get(RCU_BASE + off);
    switch (off) {
    case RCU_CTL:
        /* xxxSTB follows xxxEN: HXTAL 16/17, PLL0 24/25, PLL1 26/27,
         * PLL2 28/29, IRC64M 30/31 */
        v |= (v & ((1u << 16) | (1u << 24) | (1u << 26) | (1u << 28) | (1u << 30))) << 1;
        break;
    case RCU_CFG0:
        /* SCSS (3:2) reports SCS (1:0) */
        v = (v & ~0xcu) | ((v & 3u) << 2);
        break;
    case RCU_RSTSCK:
        /* IRC32KSTB (1) follows IRC32KEN (0); the reset flags (31:25) */
        v |= (v & 1u) << 1;
        v = (v & 0x00ffffffu) | rst_flags;
        break;
    }
    return v;
}

static void rcu_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == RCU_RSTSCK && (val & (1u << 24))) {
        rst_flags = 0; /* RSTFC */
    }
    store_set(RCU_BASE + off, off == RCU_RSTSCK ? (val & 0x00ffffffu) : val);
}

static const MemoryRegionOps rcu_ops = {
    .read = rcu_read,
    .write = rcu_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

#define PMU_CTL3        0x14
static uint64_t pmu_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = store_get(PMU_BASE + off);
    if (off == PMU_CTL3) {
        v |= 1u << 16; /* VOVRF: the core voltage is ready */
    }
    return v;
}

static void pmu_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set(PMU_BASE + off, val);
}

static const MemoryRegionOps pmu_ops = {
    .read = pmu_read,
    .write = pmu_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * DWT: the cycle counter, Klipper's clock
 ****************************************************************/

static MemoryRegion dwt_mr;
static uint32_t dwt_ctrl;
static int64_t dwt_base_ns;   /* virtual time at which CYCCNT was 0 */

static uint32_t cyccnt(void)
{
    int64_t ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - dwt_base_ns;
    return (uint32_t)muldiv64(ns, CPU_HZ, NANOSECONDS_PER_SECOND);
}

static uint64_t dwt_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x000:
        return dwt_ctrl | (4u << 28); /* NUMCOMP 4 */
    case 0x004:
        return cyccnt();
    case 0xfb4:
        return 0; /* LSR: unlocked */
    }
    return 0;
}

static void dwt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x000:
        dwt_ctrl = val;
        break;
    case 0x004: {
        int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        dwt_base_ns = now - (int64_t)muldiv64(val, NANOSECONDS_PER_SECOND, CPU_HZ);
        break;
    }
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * USART0: STM32H7 layout (CTL0..TDATA as CR1..TDR)
 ****************************************************************/

#define U_CR1   0x00
#define U_CR3   0x08
#define U_BRR   0x0c
#define U_ISR   0x1c
#define U_ICR   0x20
#define U_RDR   0x24
#define U_TDR   0x28
#define CR1_UE      (1u << 0)
#define CR1_RE      (1u << 2)
#define CR1_TE      (1u << 3)
#define CR1_RXNEIE  (1u << 5)
#define CR1_TCIE    (1u << 6)
#define CR1_TXEIE   (1u << 7)
#define ISR_RXNE    (1u << 5)
#define ISR_TC      (1u << 6)
#define ISR_TXE     (1u << 7)

static MemoryRegion usart_mr;
static CharFrontend usart_chr;
static uint32_t u_cr1, u_cr2, u_cr3, u_brr, u_isr = ISR_TXE | ISR_TC, u_rdr;
static qemu_irq usart_irq;

static void usart_update(void)
{
    bool on = ((u_isr & ISR_RXNE) && (u_cr1 & CR1_RXNEIE))
        || ((u_isr & ISR_TXE) && (u_cr1 & CR1_TXEIE))
        || ((u_isr & ISR_TC) && (u_cr1 & CR1_TCIE));
    qemu_set_irq(usart_irq, on);
}

static int usart_can_receive(void *opaque)
{
    return (u_cr1 & CR1_UE) && (u_cr1 & CR1_RE) && !(u_isr & ISR_RXNE);
}

static void usart_receive(void *opaque, const uint8_t *buf, int size)
{
    u_rdr = buf[0];
    u_isr |= ISR_RXNE;
    usart_update();
}

static void lockstep_tx(void);

/* The page's bytes in (browser): one at a time, as the receiver takes them */
static QEMUTimer *bridge_rx_timer;
static void bridge_rx_poll(void *opaque)
{
    if (KB && usart_can_receive(NULL)) {
        uint32_t tail = qatomic_read(&KB->rx_tail);
        if (tail != qatomic_load_acquire(&KB->rx_head)) {
            uint8_t ch = KB->rx[tail % KB_RX_SIZE];
            qatomic_store_release(&KB->rx_tail, tail + 1);
            usart_receive(NULL, &ch, 1);
        }
    }
    /*
     * 230400 baud: a byte every 43 us; poll faster than that while bytes
     * wait, every millisecond when none do (each poll costs the core a
     * trip out of its translated code). Lockstep's resume polls at once.
     */
    bool waiting = qatomic_read(&KB->rx_tail) != qatomic_load_acquire(&KB->rx_head);
    timer_mod(bridge_rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + (waiting ? 20000 : 1000000));
}

static uint64_t usart_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case U_CR1:
        return u_cr1;
    case 0x04:
        return u_cr2;
    case U_CR3:
        return u_cr3;
    case U_BRR:
        return u_brr;
    case U_ISR:
        return u_isr;
    case U_RDR: {
        uint32_t v = u_rdr;
        u_isr &= ~ISR_RXNE;
        usart_update();
        qemu_chr_fe_accept_input(&usart_chr);
        return v;
    }
    }
    return 0;
}

static void usart_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case U_CR1:
        u_cr1 = val;
        break;
    case 0x04:
        u_cr2 = val;
        break;
    case U_CR3:
        u_cr3 = val;
        break;
    case U_BRR:
        u_brr = val;
        break;
    case U_ICR:
        if (val & ISR_TC) {
            u_isr &= ~ISR_TC;
        }
        break;
    case U_TDR: {
        uint8_t ch = val;
        /* sent at once: the transmitter is empty again */
        if (KB) {
            uint32_t head = qatomic_read(&KB->tx_head);
            if (head - qatomic_load_acquire(&KB->tx_tail) < KB_TX_SIZE) {
                KB->tx[head % KB_TX_SIZE] = ch;
                qatomic_store_release(&KB->tx_head, head + 1);
            }
            lockstep_tx();
        } else {
            qemu_chr_fe_write_all(&usart_chr, &ch, 1);
        }
        u_isr |= ISR_TXE | ISR_TC;
        break;
    }
    }
    usart_update();
}

static void usart_reset(void)
{
    u_cr1 = u_cr2 = u_cr3 = u_brr = u_rdr = 0;
    u_isr = ISR_TXE | ISR_TC;
    usart_update();
}

static const MemoryRegionOps usart_ops = {
    .read = usart_read,
    .write = usart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * The host channel: events out, inputs in
 ****************************************************************/

enum {
    EV_GPIO_LEVEL = 1,  /* unit port, index pin, value level */
    EV_GPIO_MODE = 2,   /* unit port, index pin, value mode (0-3) */
    EV_TIMER_REG = 3,   /* unit timer, index register offset, value */
    EV_RESET = 4,       /* value: RCU_RSTSCK flags after the reset */
    IN_GPIO_LEVEL = 0x81, /* unit port, index pin, value level */
};


static CharFrontend kiln_chr;
static bool kiln_chr_on;
static uint8_t kiln_in[sizeof(KilnRecord)];
static int kiln_in_len;
static void gpio_set_input(int port, int pin, int level);
static void analog_set(int port, int pin, uint32_t level);

static void kiln_event(uint8_t type, uint8_t unit, uint16_t index, uint32_t value)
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
            KilnRecord *r = (KilnRecord *)kiln_in;
            if (r->type == IN_GPIO_LEVEL) {
                gpio_set_input(r->unit, le16_to_cpu(r->index), le32_to_cpu(r->value));
            } else if (r->type == 0x82 && r->unit < NPORTS && le16_to_cpu(r->index) < 16) {
                analog_set(r->unit, le16_to_cpu(r->index), le32_to_cpu(r->value));
            }
            kiln_in_len = 0;
        }
    }
}

/****************************************************************
 * GPIO: STM32 layout (CTL, OMODE, OSPD, PUD, ISTAT, OCTL, BOP, LOCK,
 * AFSEL0/1, BC)
 ****************************************************************/

typedef struct {
    uint32_t moder, otyper, ospeedr, pupdr, odr, lckr, afr[2];
    uint16_t ext_level, ext_set;  /* what the host drives on input pins */
    uint16_t driven;              /* the levels reported so far */
} GpioPort;
static GpioPort gpio[NPORTS];
static MemoryRegion gpio_mr[NPORTS];

static uint32_t gpio_idr(GpioPort *g)
{
    uint32_t v = 0;
    for (int i = 0; i < 16; i++) {
        unsigned mode = (g->moder >> (2 * i)) & 3;
        unsigned pull = (g->pupdr >> (2 * i)) & 3;
        int level;
        if (mode == 1) {
            level = (g->odr >> i) & 1;
        } else if (g->ext_set & (1u << i)) {
            level = (g->ext_level >> i) & 1;
        } else {
            level = pull == 1; /* pull-up reads high, else low */
        }
        v |= (uint32_t)level << i;
    }
    return v;
}

/* Report the outputs that changed and the modes that changed */
static void gpio_report(int port, uint32_t old_moder)
{
    GpioPort *g = &gpio[port];
    for (int i = 0; i < 16; i++) {
        unsigned mode = (g->moder >> (2 * i)) & 3;
        if (mode != ((old_moder >> (2 * i)) & 3)) {
            kiln_event(EV_GPIO_MODE, port, i, mode);
        }
        if (mode == 1) {
            int level = (g->odr >> i) & 1;
            if (level != ((g->driven >> i) & 1) || mode != ((old_moder >> (2 * i)) & 3)) {
                g->driven = (g->driven & ~(1u << i)) | (level << i);
                kiln_event(EV_GPIO_LEVEL, port, i, level);
            }
        }
    }
}

static void gpio_set_input(int port, int pin, int level)
{
    if (port < 0 || port >= NPORTS || pin < 0 || pin > 15) {
        return;
    }
    gpio[port].ext_set |= 1u << pin;
    gpio[port].ext_level = (gpio[port].ext_level & ~(1u << pin)) | ((level ? 1u : 0u) << pin);
}

static uint64_t gpio_read(void *opaque, hwaddr off, unsigned size)
{
    GpioPort *g = &gpio[(uintptr_t)opaque];
    uint32_t v = 0;
    switch (off & ~3ULL) {
    case 0x00: v = g->moder; break;
    case 0x04: v = g->otyper; break;
    case 0x08: v = g->ospeedr; break;
    case 0x0c: v = g->pupdr; break;
    case 0x10: v = gpio_idr(g); break;
    case 0x14: v = g->odr; break;
    case 0x1c: v = g->lckr; break;
    case 0x20: v = g->afr[0]; break;
    case 0x24: v = g->afr[1]; break;
    }
    return extract32(v, (off & 3) * 8, size * 8);
}

static void gpio_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    uint32_t old_moder = g->moder;
    if (size != 4) {
        /* byte/halfword writes: merge into the register */
        uint32_t cur = gpio_read(opaque, off & ~3ULL, 4);
        val = deposit32(cur, (off & 3) * 8, size * 8, val);
        off &= ~3ULL;
    }
    switch (off) {
    case 0x00: g->moder = val; break;
    case 0x04: g->otyper = val; break;
    case 0x08: g->ospeedr = val; break;
    case 0x0c: g->pupdr = val; break;
    case 0x14: g->odr = val & 0xffff; break;
    case 0x18: g->odr = (g->odr | (val & 0xffff)) & ~(val >> 16); break;
    case 0x1c: g->lckr = val; break;
    case 0x20: g->afr[0] = val; break;
    case 0x24: g->afr[1] = val; break;
    case 0x28: g->odr &= ~(val & 0xffff); break;
    }
    gpio_report(port, old_moder);
}

static const MemoryRegionOps gpio_ops = {
    .read = gpio_read,
    .write = gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static void gpio_reset(void)
{
    for (int p = 0; p < NPORTS; p++) {
        uint32_t old = gpio[p].moder;
        uint16_t ext_level = gpio[p].ext_level, ext_set = gpio[p].ext_set;
        memset(&gpio[p], 0, sizeof(gpio[p]));
        gpio[p].moder = 0xffffffff; /* analog */
        gpio[p].ext_level = ext_level; /* the outside world stays */
        gpio[p].ext_set = ext_set;
        gpio_report(p, old);
    }
    /* PA13/PA14 (SWD) and PA15, PB3, PB4 (JTAG) come up as alternate functions */
    gpio[0].moder = (gpio[0].moder & ~0xfc000000u) | 0xa8000000u;
    gpio[1].moder = (gpio[1].moder & ~0x3c0u) | 0x280u;
}

/****************************************************************
 * Reset flags (RCU_RSTSCK 31:24) and the free watchdog
 ****************************************************************/

#define RST_RSTFC       (1u << 24)
#define RST_EPRSTF      (1u << 26)
#define RST_PORRSTF     (1u << 27)
#define RST_SWRSTF      (1u << 28)
#define RST_FWDGTRSTF   (1u << 29)
static uint32_t pending_reset_flag;
static bool first_reset = true;

static MemoryRegion fwdgt_mr;
static QEMUTimer *fwdgt_timer;
static uint32_t fwdgt_pr, fwdgt_rlr = 0xfff;
static bool fwdgt_unlocked, fwdgt_running;

static void fwdgt_feed(void)
{
    /* IRC32K / (4 << PR) per count, RLR + 1 counts */
    int64_t ns = muldiv64((uint64_t)(fwdgt_rlr + 1) * (4u << MIN(fwdgt_pr, 6u)),
                          NANOSECONDS_PER_SECOND, 32000);
    timer_mod(fwdgt_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + ns);
}

static void fwdgt_expired(void *opaque)
{
    qemu_log_mask(LOG_GUEST_ERROR, "kiln-c5: the free watchdog wasn't fed: reset\n");
    pending_reset_flag = RST_FWDGTRSTF;
    qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
}

static uint64_t fwdgt_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x04: return fwdgt_pr;
    case 0x08: return fwdgt_rlr;
    case 0x0c: return 0; /* no update in progress */
    }
    return 0;
}

static void fwdgt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00:
        switch (val & 0xffff) {
        case 0x5555:
            fwdgt_unlocked = true;
            break;
        case 0xaaaa:
            fwdgt_unlocked = false;
            if (fwdgt_running) {
                fwdgt_feed();
            }
            break;
        case 0xcccc:
            fwdgt_running = true;
            fwdgt_feed();
            break;
        }
        break;
    case 0x04:
        if (fwdgt_unlocked) {
            fwdgt_pr = val & 7;
        }
        break;
    case 0x08:
        if (fwdgt_unlocked) {
            fwdgt_rlr = val & 0xfff;
        }
        break;
    }
}

static const MemoryRegionOps fwdgt_ops = {
    .read = fwdgt_read,
    .write = fwdgt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * Timers 0-7: counting, update interrupts, PWM registers reported
 ****************************************************************/

#define NTIMERS 8
static const hwaddr timer_base[NTIMERS] = {
    0x40010000, 0x40000000, 0x40000400, 0x40000800,
    0x40000c00, 0x40001000, 0x40001400, 0x40010400,
};
static const int timer_irqn[NTIMERS] = { 25, 28, 29, 30, 50, 54, 55, 44 };

typedef struct {
    int n;
    uint32_t reg[0x50 / 4];   /* CHCV and CAR here are the active values */
    uint32_t cv_shadow[4], car_shadow;
    int64_t t0;          /* virtual ns when CNT was cnt0 */
    uint32_t cnt0;
    QEMUTimer *timer;    /* the next update event */
    int64_t next_at;     /* ... at this virtual time */
    QEMUTimer *cmp[4];   /* compare events (TIMER4: the ADC triggers) */
    int64_t cmp_at[4];   /* ... at these virtual times */
    bool in_sync;        /* tim_sync() running (its motor update reads us) */
    qemu_irq irq;
    MemoryRegion mr;
} GdTimer;
static void tim_compare(void *opaque);
static void power_stage_tick(int64_t now);
static GdTimer tim[NTIMERS];
#define T_CTL0   0x00
#define T_DIE    0x0c
#define T_INTF   0x10
#define T_SWEVG  0x14
#define T_CNT    0x24
#define T_PSC    0x28
#define T_CAR    0x2c
#define T_CHCV0  0x34
#define T_CTL0_ARSE (1u << 7)

/* CHxCOMSEN: the channel's compare value is preloaded (shadow) */
static bool tim_cv_preloaded(GdTimer *t, int k)
{
    uint32_t chctl = t->reg[(k < 2 ? 0x18 : 0x1c) / 4];
    return (chctl >> ((k & 1) * 8 + 3)) & 1;
}

/* The update event: preloaded values become active */
static void tim_load_shadows(GdTimer *t)
{
    for (int k = 0; k < 4; k++) {
        if (tim_cv_preloaded(t, k)) {
            t->reg[T_CHCV0 / 4 + k] = t->cv_shadow[k];
        }
    }
    if (t->reg[T_CTL0 / 4] & T_CTL0_ARSE) {
        t->reg[T_CAR / 4] = t->car_shadow;
    }
}

/* Compare events of the period starting now (TIMER4 only) */
static void tim_sync(GdTimer *t);
static void tim_arm(GdTimer *t);
static uint64_t tim_period_ns(GdTimer *t);

/*
 * The compare events (TIMER4 only: the ADC triggers): each channel's next
 * time, from the current period's start; each event then sets the next one
 * a period later itself (tim_compare), with no update events needed
 */
static void tim_schedule_compares(GdTimer *t)
{
    if (t->n != 4) {
        return;
    }
    for (int k = 0; k < 4; k++) {
        timer_del(t->cmp[k]);
    }
    if (!(t->reg[T_CTL0 / 4] & 1)) {
        return;
    }
    tim_sync(t);
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    int64_t per = tim_period_ns(t);
    int64_t start = t->next_at - per;
    for (int k = 0; k < 4; k++) {
        if (!((t->reg[0x20 / 4] >> (4 * k)) & 1)) {
            continue; /* channel off */
        }
        uint32_t cv = t->reg[T_CHCV0 / 4 + k];
        if (cv > t->reg[T_CAR / 4]) {
            continue;
        }
        uint64_t ticks = (uint64_t)cv * (t->reg[T_PSC / 4] + 1);
        int64_t at = start + muldiv64(ticks, NANOSECONDS_PER_SECOND, TIMER_HZ);
        if (at <= now) {
            at += per; /* already passed in this period */
        }
        t->cmp_at[k] = at;
        timer_mod(t->cmp[k], at);
    }
}

static uint64_t tim_period_ns(GdTimer *t)
{
    uint64_t ticks = (uint64_t)(t->reg[T_PSC / 4] + 1) * ((uint64_t)t->reg[T_CAR / 4] + 1);
    return MAX(1, muldiv64(ticks, NANOSECONDS_PER_SECOND, TIMER_HZ));
}

static uint32_t tim_cnt(GdTimer *t)
{
    if (!(t->reg[T_CTL0 / 4] & 1)) {
        return t->cnt0;
    }
    int64_t ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - t->t0;
    uint64_t ticks = muldiv64(MAX(ns, 0), TIMER_HZ, NANOSECONDS_PER_SECOND)
        / (t->reg[T_PSC / 4] + 1);
    return (t->cnt0 + ticks) % ((uint64_t)t->reg[T_CAR / 4] + 1);
}

static void tim_rearm(GdTimer *t)
{
    timer_del(t->timer);
    if (!(t->reg[T_CTL0 / 4] & 1)) {
        return;
    }
    uint32_t cnt = tim_cnt(t);
    uint64_t left = (uint64_t)t->reg[T_CAR / 4] + 1 - cnt;
    uint64_t ns = muldiv64(left * (t->reg[T_PSC / 4] + 1), NANOSECONDS_PER_SECOND, TIMER_HZ);
    t->next_at = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + MAX(ns, 1);
    tim_arm(t);
}

static void tim_anchor(GdTimer *t, uint32_t cnt)
{
    t->cnt0 = cnt;
    t->t0 = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

static void tim_update_irq(GdTimer *t)
{
    bool on = (t->reg[T_INTF / 4] & t->reg[T_DIE / 4] & 0x1f) != 0;
    qemu_set_irq(t->irq, on);
}

/*
 * The timer brought up to now, lazily: if a period has ended since, the
 * motors run up to that instant on the old compare values, then the
 * preloaded values load and the update flag sets, as at the period end on
 * the chip. Every read of a timer (the firmware's, the bridges') does this
 * first, so no event is needed at each period end (20 kHz per PWM timer,
 * each a trip out of the core's translated code), only when the update
 * interrupt is enabled (tim_arm). Later period ends change nothing more
 * (no writes came between).
 */
static void tim_sync(GdTimer *t)
{
    if (t->in_sync || !(t->reg[T_CTL0 / 4] & 1)) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (now < t->next_at) {
        return;
    }
    t->in_sync = true;
    int64_t at = t->next_at;
    power_stage_tick(at); /* the motors on the old duty up to the period end */
    tim_load_shadows(t);
    t->reg[T_INTF / 4] |= 1; /* UPIF */
    tim_update_irq(t);
    int64_t per = tim_period_ns(t);
    int64_t k = (now - at) / per; /* period ends since that changed nothing */
    t->cnt0 = 0;
    t->t0 = at + k * per;
    t->next_at = t->t0 + per;
    t->in_sync = false;
}

/* An event at the next period end only if the update interrupt is on */
static void tim_arm(GdTimer *t)
{
    timer_del(t->timer);
    if ((t->reg[T_CTL0 / 4] & 1) && (t->reg[T_DIE / 4] & 1)) {
        timer_mod(t->timer, t->next_at);
    }
}

static void tim_expired(void *opaque)
{
    GdTimer *t = opaque;
    tim_sync(t);
    tim_arm(t);
}

static uint64_t tim_read(void *opaque, hwaddr off, unsigned size)
{
    GdTimer *t = opaque;
    tim_sync(t);
    if (off == T_CNT) {
        return tim_cnt(t);
    }
    if (off >= T_CHCV0 && off < T_CHCV0 + 16) {
        return t->cv_shadow[(off - T_CHCV0) / 4];
    }
    if (off == T_CAR) {
        return t->car_shadow;
    }
    return off < sizeof(t->reg) ? t->reg[off / 4] : 0;
}

static void tim_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    GdTimer *t = opaque;
    if (off >= sizeof(t->reg)) {
        return;
    }
    tim_sync(t);
    uint32_t cnt = tim_cnt(t);
    switch (off) {
    case T_INTF:
        t->reg[off / 4] &= val; /* flags clear by writing 0 */
        tim_update_irq(t);
        return;
    case T_SWEVG:
        if (val & 1) { /* UPG: counter to 0, the shadows loaded */
            tim_anchor(t, 0);
            tim_load_shadows(t);
            tim_rearm(t);
            tim_schedule_compares(t);
        }
        return;
    case T_CNT:
        tim_anchor(t, val);
        tim_rearm(t);
        tim_schedule_compares(t);
        break;
    case T_CTL0:
        t->reg[0] = val;
        tim_anchor(t, cnt);
        tim_rearm(t);
        tim_schedule_compares(t);
        break;
    case T_CAR:
        t->car_shadow = val;
        if (t->reg[T_CTL0 / 4] & T_CTL0_ARSE) {
            break; /* taken at the next update */
        }
        /* fall through */
    case T_PSC:
        t->reg[off / 4] = val;
        tim_anchor(t, cnt % ((uint64_t)t->reg[T_CAR / 4] + 1));
        tim_rearm(t);
        break;
    case 0x34: case 0x38: case 0x3c: case 0x40: {
        int k = (off - T_CHCV0) / 4;
        t->cv_shadow[k] = val;
        if (!tim_cv_preloaded(t, k)) {
            t->reg[off / 4] = val;
            tim_schedule_compares(t);
        }
        break;
    }
    case T_DIE:
        t->reg[off / 4] = val;
        tim_update_irq(t);
        tim_arm(t);
        return;
    default:
        t->reg[off / 4] = val;
    }
    /* compare, period, prescaler, mode, enable, output enable */
    if (off == T_CTL0 || (off >= 0x18 && off <= 0x44 && off != T_CNT)) {
        kiln_event(EV_TIMER_REG, t->n, off, val);
    }
    if (t->n == 4) {
        tim_schedule_compares(t);
    }
}

static const MemoryRegionOps tim_ops = {
    .read = tim_read,
    .write = tim_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

static void tim_reset(void)
{
    for (int i = 0; i < NTIMERS; i++) {
        GdTimer *t = &tim[i];
        timer_del(t->timer);
        memset(t->reg, 0, sizeof(t->reg));
        memset(t->cv_shadow, 0, sizeof(t->cv_shadow));
        t->reg[T_CAR / 4] = t->car_shadow = 0xffff;
        t->cnt0 = 0;
        for (int k = 0; k < 4; k++) {
            if (t->cmp[k]) {
                timer_del(t->cmp[k]);
            }
        }
        qemu_set_irq(t->irq, 0);
    }
}

/****************************************************************
 * The power stage: TIMER4's compares start the ADCs (TRIGSEL), DMA0
 * moves the regular results, the bridges (AT8236, two inputs per
 * winding) drive three hybrid stepper motors whose currents the ADCs
 * read through the low-side sense resistors
 ****************************************************************/

#define TRIGSEL_BASE    0x40018400
#define ADC0_BASE       0x40012400
#define ADC1_BASE       0x40012800
#define ADC2_BASE       0x40012c00
#define ADC01_IRQ       18
#define ADC2_IRQ        127
#define DMA0_BASE       0x40020000
#define DMAMUX_BASE     0x40020800
#define VBUS            24.0
#define PWM_HZ_TICKS    15000.0
#define SENSE_ZERO      8192.0
#define SENSE_COUNTS_PER_A (4096.0 / 1.1)
#define REPORT_NS       1000000

enum { EV_MOTOR_ANGLE = 5, EV_MOTOR_CURRENT = 6, IN_ANALOG = 0x82 };

/* Analog levels of pins, 0-65535 of full scale, set by the host */
static uint16_t analog_level[NPORTS][16];

/* --- the motors --- */
typedef struct {
    double ia, ib, th, w;   /* A, A, rad (mechanical, unwrapped), rad/s */
} MotorState;
typedef struct {
    int tim;                /* the timer whose four channels drive it */
    int port, pin0, af;     /* its four bridge input pins, their AF */
    MotorState s;
    int64_t t_last;
} Motor;
static Motor motors[3] = {
    { .tim = 3, .port = 1, .pin0 = 6, .af = 2 },  /* X: TIMER3, PB6-PB9 */
    { .tim = 7, .port = 2, .pin0 = 6, .af = 3 },  /* Y: TIMER7, PC6-PC9 */
    { .tim = 1, .port = 0, .pin0 = 0, .af = 1 },  /* Z: TIMER1, PA0-PA3 */
};
/* Kiln OS's hybrid stepper model (klipper/creator5/motor/sim) */
static const double M_POLES = 50, M_R = 1.7, M_L = 2.6e-3, M_KT = 0.1729,
    M_J = 3.0e-5, M_B = 2.0e-5, M_TC = 0.02, M_TD = 0.015, M_VDT = 0.24;
static QEMUTimer *report_timer;
static uint32_t noise_seed = 12345;

static int sense_noise(void)
{
    noise_seed = noise_seed * 1103515245u + 12345u;
    return (int)((noise_seed >> 16) % 5) - 2; /* +-2 counts */
}

/* A timer output as the bridge input sees it: the level over the
 * period as a "high" interval [h0, h1) in ticks, or a constant level */
typedef struct { bool constant; int level; double h0, h1; } InputWave;

static InputWave bridge_input(Motor *m, int k)
{
    InputWave w = { .constant = true, .level = 0 };
    tim_sync(&tim[m->tim]);
    GpioPort *g = &gpio[m->port];
    int pin = m->pin0 + k;
    unsigned mode = (g->moder >> (2 * pin)) & 3;
    if (mode == 1) {
        w.level = (g->odr >> pin) & 1;
        return w;
    }
    if (mode != 2 || ((g->afr[pin / 8] >> ((pin % 8) * 4)) & 0xf) != (uint32_t)m->af) {
        return w; /* not driven: the AT8236's inputs pull low */
    }
    GdTimer *t = &tim[m->tim];
    bool en = (t->reg[0x20 / 4] >> (4 * k)) & 1;
    bool inv = (t->reg[0x20 / 4] >> (4 * k + 1)) & 1;
    if (!en || !(t->reg[T_CTL0 / 4] & 1) || (m->tim == 7 && !(t->reg[0x44 / 4] & (1u << 15)))) {
        return w; /* output off: idle low */
    }
    uint32_t chctl = t->reg[(k < 2 ? 0x18 : 0x1c) / 4];
    unsigned ocm = (chctl >> ((k & 1) * 8 + 4)) & 7;
    double T = (double)t->reg[T_CAR / 4] + 1, cv = MIN((double)t->reg[T_CHCV0 / 4 + k], T);
    w.constant = false;
    if (ocm == 6) {        /* PWM mode 0: active below the compare value */
        w.h0 = 0;
        w.h1 = cv;
    } else if (ocm == 7) { /* PWM mode 1: active from it */
        w.h0 = cv;
        w.h1 = T;
    } else {
        w.constant = true;
        w.level = 0;
        return w;
    }
    if (inv) {             /* active low: high is the rest */
        if (w.h0 == 0) {
            w.h0 = w.h1;
            w.h1 = T;
        } else {
            w.h1 = w.h0;
            w.h0 = 0;
        }
    }
    return w;
}

static double wave_len(InputWave *w, double T)
{
    return w->constant ? (w->level ? T : 0) : (w->h1 - w->h0);
}

/* The fractions of the period a winding is driven forward (A low,
 * B high), backward, and left open (both low) */
static void winding_drive(Motor *m, int phase, double *fwd, double *rev, double *open)
{
    GdTimer *t = &tim[m->tim];
    double T = (double)t->reg[T_CAR / 4] + 1;
    InputWave a = bridge_input(m, 2 * phase), b = bridge_input(m, 2 * phase + 1);
    double la = wave_len(&a, T), lb = wave_len(&b, T);
    double a0 = a.constant ? 0 : a.h0, a1 = a.constant ? la : a.h1;
    double b0 = b.constant ? 0 : b.h0, b1 = b.constant ? lb : b.h1;
    double both = MAX(0.0, MIN(a1, b1) - MAX(a0, b0));
    *fwd = (lb - both) / T;
    *rev = (la - both) / T;
    *open = (T - (la + lb - both)) / T;
}

static void motor_deriv(const MotorState *x, double va, double vb, MotorState *dx)
{
    const double p = M_POLES, psi = M_KT / p, te = p * x->th;
    const double se = sin(te), ce = cos(te);
    const double ua = va - M_VDT * tanh(x->ia / 0.02);
    const double ub = vb - M_VDT * tanh(x->ib / 0.02);
    dx->ia = (ua - M_R * x->ia + p * x->w * psi * se) / M_L;
    dx->ib = (ub - M_R * x->ib - p * x->w * psi * ce) / M_L;
    const double T = p * psi * (x->ib * ce - x->ia * se) - M_TD * sin(4 * te);
    dx->th = x->w;
    dx->w = (T - M_B * x->w - M_TC * tanh(x->w / 0.05)) / M_J;
}

/* Run a motor on to `now` on the period-average winding voltages of its
 * bridges (an open bridge: the current decays against the supply) */
static void motor_advance(Motor *m, int64_t now)
{
    if (m->t_last == 0 || now <= m->t_last) {
        m->t_last = MAX(m->t_last, now);
        return;
    }
    double fa, ra, oa, fb, rb, ob;
    winding_drive(m, 0, &fa, &ra, &oa);
    winding_drive(m, 1, &fb, &rb, &ob);
    double dt_total = (now - m->t_last) * 1e-9;
    int n = MAX(1, (int)ceil(dt_total / 10e-6));
    double h = dt_total / n;
    for (int i = 0; i < n; i++) {
        MotorState *s = &m->s, k1, k2, k3, k4, t;
        double va = VBUS * (fa - ra) - (fabs(s->ia) > 1e-3 ? VBUS * oa * (s->ia > 0 ? 1 : -1) : 0);
        double vb = VBUS * (fb - rb) - (fabs(s->ib) > 1e-3 ? VBUS * ob * (s->ib > 0 ? 1 : -1) : 0);
        motor_deriv(s, va, vb, &k1);
        t = (MotorState){ s->ia + 0.5 * h * k1.ia, s->ib + 0.5 * h * k1.ib, s->th + 0.5 * h * k1.th, s->w + 0.5 * h * k1.w };
        motor_deriv(&t, va, vb, &k2);
        t = (MotorState){ s->ia + 0.5 * h * k2.ia, s->ib + 0.5 * h * k2.ib, s->th + 0.5 * h * k2.th, s->w + 0.5 * h * k2.w };
        motor_deriv(&t, va, vb, &k3);
        t = (MotorState){ s->ia + h * k3.ia, s->ib + h * k3.ib, s->th + h * k3.th, s->w + h * k3.w };
        motor_deriv(&t, va, vb, &k4);
        s->ia += h / 6 * (k1.ia + 2 * k2.ia + 2 * k3.ia + k4.ia);
        s->ib += h / 6 * (k1.ib + 2 * k2.ib + 2 * k3.ib + k4.ib);
        s->th += h / 6 * (k1.th + 2 * k2.th + 2 * k3.th + k4.th);
        s->w += h / 6 * (k1.w + 2 * k2.w + 2 * k3.w + k4.w);
        /* an open bridge can't reverse the current: it stops at zero */
        if (oa > 0.999 && fabs(s->ia) < 2e-3) {
            s->ia = 0;
        }
        if (ob > 0.999 && fabs(s->ib) < 2e-3) {
            s->ib = 0;
        }
    }
    m->t_last = now;
}

static void power_stage_tick(int64_t now)
{
    for (int i = 0; i < 3; i++) {
        motor_advance(&motors[i], now);
    }
}

/* What a sense pin reads now: the winding current while the bridge drives
 * (forward reads + current, backward - current), nothing in brake or
 * open. The sense pins: X PB1 (A), PB0 (B); Y PC5, PC4; Z PA7, PA6. */
static int sense_motor_phase(int port, int pin, int *phase)
{
    static const struct { int port, pin, motor, phase; } map[] = {
        { 1, 1, 0, 0 }, { 1, 0, 0, 1 }, { 2, 5, 1, 0 }, { 2, 4, 1, 1 },
        { 0, 7, 2, 0 }, { 0, 6, 2, 1 },
    };
    for (unsigned i = 0; i < ARRAY_SIZE(map); i++) {
        if (map[i].port == port && map[i].pin == pin) {
            *phase = map[i].phase;
            return map[i].motor;
        }
    }
    return -1;
}

static int input_level_now(Motor *m, int k)
{
    InputWave w = bridge_input(m, k);
    if (w.constant) {
        return w.level;
    }
    uint32_t cnt = tim_cnt(&tim[m->tim]);
    return cnt >= w.h0 && cnt < w.h1;
}

/* Full-scale fraction (0-65535) a pin's ADC input sees now */
static uint32_t analog_now(int port, int pin)
{
    int phase, mi = sense_motor_phase(port, pin, &phase);
    if (mi < 0) {
        return analog_level[port][pin];
    }
    Motor *m = &motors[mi];
    motor_advance(m, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL));
    int a = input_level_now(m, 2 * phase), b = input_level_now(m, 2 * phase + 1);
    double i = phase ? m->s.ib : m->s.ia;
    double counts = SENSE_ZERO;
    if (!a && b) {
        counts += i * SENSE_COUNTS_PER_A;
    } else if (a && !b) {
        counts -= i * SENSE_COUNTS_PER_A;
    }
    counts = CLAMP(counts + sense_noise(), 0, 16383);
    return (uint32_t)(counts * 4.0); /* 14 bit to 16 bit full scale */
}

static void motor_report(void *opaque)
{
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    power_stage_tick(now);
    for (int i = 0; i < 3; i++) {
        MotorState *s = &motors[i].s;
        kiln_event(EV_MOTOR_ANGLE, i, 0, (uint32_t)(int32_t)llround(s->th * 1e5));
        kiln_event(EV_MOTOR_CURRENT, i, 0, (uint32_t)(int32_t)llround(s->ia * 1000));
        kiln_event(EV_MOTOR_CURRENT, i, 1, (uint32_t)(int32_t)llround(s->ib * 1000));
    }
    timer_mod(report_timer, now + REPORT_NS);
}

/* --- DMA0 and DMAMUX: requests from the ADCs --- */
typedef struct {
    uint32_t ctl, cnt, paddr, m0addr, m1addr, fctl;
    uint32_t cnt_initial, index;
} DmaChannel;
static DmaChannel dma[8];
static uint32_t dma_intf[2];
static MemoryRegion dma_mr;

static void dma_request(uint32_t request, uint32_t value)
{
    for (int ch = 0; ch < 8; ch++) {
        DmaChannel *c = &dma[ch];
        if (!(c->ctl & 1) || (store_get(DMAMUX_BASE + 4 * ch) & 0xff) != request) {
            continue;
        }
        unsigned width = 1u << ((c->ctl >> 13) & 3); /* MWIDTH: 1, 2 or 4 bytes */
        uint32_t addr = c->m0addr + ((c->ctl >> 10) & 1 ? c->index * width : 0);
        address_space_write(&address_space_memory, addr, MEMTXATTRS_UNSPECIFIED, &value, width);
        c->index++;
        if (--c->cnt == 0) {
            dma_intf[ch / 4] |= 0x20u << ((ch % 4) * 6 + ((ch % 4) >= 2 ? 4 : 0)); /* FTF */
            if ((c->ctl >> 8) & 1) { /* circular */
                c->cnt = c->cnt_initial;
                c->index = 0;
            } else {
                c->ctl &= ~1u;
            }
        }
    }
}

static uint64_t dma_read(void *opaque, hwaddr off, unsigned size)
{
    if (off < 0x10) {
        return off == 0 ? dma_intf[0] : off == 4 ? dma_intf[1] : 0;
    }
    int ch = (off - 0x10) / 0x18;
    if (ch >= 8) {
        return 0;
    }
    DmaChannel *c = &dma[ch];
    switch ((off - 0x10) % 0x18) {
    case 0x00: return c->ctl;
    case 0x04: return c->cnt;
    case 0x08: return c->paddr;
    case 0x0c: return c->m0addr;
    case 0x10: return c->m1addr;
    case 0x14: return c->fctl;
    }
    return 0;
}

static void dma_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off < 0x10) {
        if (off == 0x08) {
            dma_intf[0] &= ~val;
        } else if (off == 0x0c) {
            dma_intf[1] &= ~val;
        }
        return;
    }
    int ch = (off - 0x10) / 0x18;
    if (ch >= 8) {
        return;
    }
    DmaChannel *c = &dma[ch];
    switch ((off - 0x10) % 0x18) {
    case 0x00:
        if ((val & 1) && !(c->ctl & 1)) {
            c->cnt_initial = c->cnt;
            c->index = 0;
        }
        c->ctl = val;
        break;
    case 0x04: c->cnt = val & 0xffff; break;
    case 0x08: c->paddr = val; break;
    case 0x0c: c->m0addr = val; break;
    case 0x10: c->m1addr = val; break;
    case 0x14: c->fctl = val; break;
    }
}

static const MemoryRegionOps dma_ops = {
    .read = dma_read,
    .write = dma_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/* --- ADC0, ADC1, ADC2 (GigaDevice's layout) --- */
#define A_STAT   0x00
#define A_CTL0   0x04
#define A_CTL1   0x08
#define A_ISQ0   0x48
#define A_ISQ1   0x4c
#define A_IDATA0 0x54
#define A_RDATA  0x64
#define ST_EOC   (1u << 1)
#define ST_EOIC  (1u << 2)
#define ST_STIC  (1u << 3)
#define ST_STRC  (1u << 4)
typedef struct {
    int n;
    hwaddr base;
    uint32_t reg[0x400 / 4];
    int bits;               /* resolution */
    int dma_request;        /* DMAMUX request ID */
    const int8_t (*chan_pin)[2]; /* channel -> port, pin (-1: none) */
    QEMUTimer *reg_done, *ins_done;
    /* sample and hold: each channel sampled at its own instant */
    QEMUTimer *reg_samp, *ins_samp;
    int64_t reg_at, ins_at;
    int reg_k, ins_k;
    uint32_t reg_held[16], ins_held[4];
    MemoryRegion mr;
} GdAdc;
static GdAdc adcs[3];
static qemu_irq adc01_irq, adc2_irq;
/* Diagnostic: from ADC0's inserted end (the control interrupt's request)
 * to the firmware clearing it; over 40 us, what the core was doing is
 * logged (-d guest_errors) */
static int64_t eoic_raised_at, eoic_worst_ns;
static uint32_t eoic_late_count;
static void core_state(char *buf, size_t len);

/* The ADC channels' pins that matter here (GD32H7 datasheet pin table:
 * ADC01_IN3 PA6, IN4 PC4, IN5 PB1, IN7 PA7, IN8 PC5, IN9 PB0; ADC2_IN0
 * PC2, IN1 PC3, IN10 PC0, IN11 PC1) */
static const int8_t adc01_pins[20][2] = {
    [3] = { 0, 6 }, [4] = { 2, 4 }, [5] = { 1, 1 }, [7] = { 0, 7 },
    [8] = { 2, 5 }, [9] = { 1, 0 },
};
static const int8_t adc2_pins[20][2] = {
    [0] = { 2, 2 }, [1] = { 2, 3 }, [10] = { 2, 0 }, [11] = { 2, 1 },
};

static uint32_t adc_convert(GdAdc *a, int chan)
{
    /* {0, 0} (PA0, no ADC input here) marks a channel without a pin */
    if (chan < 0 || chan >= 20 || (a->chan_pin[chan][0] == 0 && a->chan_pin[chan][1] == 0)) {
        return 0;
    }
    uint32_t full = analog_now(a->chan_pin[chan][0], a->chan_pin[chan][1]);
    return full >> (16 - a->bits);
}

static void adc_irq_update(void)
{
    bool on01 = false;
    for (int i = 0; i < 2; i++) {
        GdAdc *a = &adcs[i];
        uint32_t st = a->reg[A_STAT / 4], c0 = a->reg[A_CTL0 / 4];
        on01 |= ((st & ST_EOIC) && (c0 & (1u << 7))) || ((st & ST_EOC) && (c0 & (1u << 5)));
    }
    qemu_set_irq(adc01_irq, on01);
    GdAdc *a = &adcs[2];
    qemu_set_irq(adc2_irq, ((a->reg[A_STAT / 4] & ST_EOC) && (a->reg[A_CTL0 / 4] & (1u << 5))));
}

/* Regular ranks: rank k in RSQ(8 - k) 4:0; length - 1 in RSQ0 23:20 */
static void adc_regular_done(void *opaque)
{
    GdAdc *a = opaque;
    int len = ((a->reg[0x24 / 4] >> 20) & 0xf) + 1;
    for (int k = 0; k < len && k < 9; k++) {
        uint32_t v = a->reg_held[k];
        a->reg[A_RDATA / 4] = v;
        if ((a->reg[A_CTL1 / 4] >> 8) & 1) { /* DMA */
            dma_request(a->dma_request, v);
        }
    }
    a->reg[A_STAT / 4] |= ST_EOC;
    adc_irq_update();
}

/* Inserted: length 2 ranks in ISQ1 31:16 and ISQ0 15:0, length 1 in
 * ISQ0 15:0 (the layout the firmware uses); results in IDATA0.. */
static void adc_inserted_done(void *opaque)
{
    GdAdc *a = opaque;
    int len = ((a->reg[A_ISQ0 / 4] >> 20) & 3) + 1;
    for (int k = 0; k < len && k < 2; k++) {
        a->reg[A_IDATA0 / 4 + k] = a->ins_held[k];
    }
    if (a->n == 0 && (a->reg[A_STAT / 4] & ST_EOIC)) {
        char st[160];
        core_state(st, sizeof(st));
        qemu_log_mask(LOG_GUEST_ERROR, "kiln-c5: control interrupt missed: the "
                      "last end of conversion still pending: %s\n", st);
    }
    a->reg[A_STAT / 4] |= ST_EOIC | ST_EOC;
    if (a->n == 0) {
        eoic_raised_at = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    }
    adc_irq_update();
}

/* Conversion time: 14 bit at 50 MHz, about 0.32 us a channel */
#define ADC_CONV_NS 320
/* Sample time code 0: the hold a few ADC clocks after a channel's start */
#define ADC_SAMPLE_NS 30
/* ADC2 (the thermistors): its whole sequence takes 10 us */
#define ADC2_SEQ_NS 10000

static int adc_regular_len(GdAdc *a)
{
    return MIN(((a->reg[0x24 / 4] >> 20) & 0xf) + 1, 9);
}

static int adc_inserted_len(GdAdc *a)
{
    return MIN(((a->reg[A_ISQ0 / 4] >> 20) & 3) + 1, 2);
}

static int64_t adc_slot_ns(GdAdc *a, int len)
{
    return a->n == 2 ? ADC2_SEQ_NS / len : ADC_CONV_NS;
}

static void adc_regular_sample_now(GdAdc *a)
{
    a->reg_held[a->reg_k] = adc_convert(a, a->reg[(0x44 - 4 * a->reg_k) / 4] & 0x1f);
    a->reg_k++;
}

static void adc_inserted_sample_now(GdAdc *a)
{
    int len = adc_inserted_len(a);
    int chan = a->reg[A_ISQ0 / 4] & 0x1f;
    if (len >= 2 && a->ins_k == 0) {
        chan = (a->reg[A_ISQ1 / 4] >> 16) & 0x1f;
    }
    a->ins_held[a->ins_k++] = adc_convert(a, chan);
}

static void adc_regular_sample(void *opaque)
{
    GdAdc *a = opaque;
    int len = adc_regular_len(a);
    a->reg_held[a->reg_k] = adc_convert(a, a->reg[(0x44 - 4 * a->reg_k) / 4] & 0x1f);
    if (++a->reg_k < len) {
        timer_mod(a->reg_samp, a->reg_at + a->reg_k * adc_slot_ns(a, len) + ADC_SAMPLE_NS);
    }
}

/* Inserted, length 2: rank 0 in ISQ1 20:16, rank 1 in ISQ0 4:0 */
static void adc_inserted_sample(void *opaque)
{
    GdAdc *a = opaque;
    int len = adc_inserted_len(a);
    int chan = a->reg[A_ISQ0 / 4] & 0x1f;
    if (len >= 2 && a->ins_k == 0) {
        chan = (a->reg[A_ISQ1 / 4] >> 16) & 0x1f;
    }
    a->ins_held[a->ins_k] = adc_convert(a, chan);
    if (++a->ins_k < len) {
        timer_mod(a->ins_samp, a->ins_at + a->ins_k * ADC_CONV_NS + ADC_SAMPLE_NS);
    }
}

/* `at`: when the trigger happened (a callback may run late; the
 * conversions are timed from the trigger, as on the chip) */
static void adc_start_regular(GdAdc *a, int64_t at)
{
    if (!(a->reg[A_CTL1 / 4] & 1)) {
        return;
    }
    int len = adc_regular_len(a);
    a->reg[A_STAT / 4] |= ST_STRC;
    a->reg_at = at;
    a->reg_k = 0;
    if (a->n == 2) {
        timer_mod(a->reg_samp, at + ADC_SAMPLE_NS); /* thermistors: slot by slot */
    } else {
        /*
         * The sense channels: all held at the trigger (the chip holds each
         * at its slot, 320 ns apart; at the trigger costs no exit per
         * channel and stays inside the window the firmware samples in)
         */
        while (a->reg_k < len) {
            adc_regular_sample_now(a);
        }
    }
    timer_mod(a->reg_done, at + adc_slot_ns(a, len) * len);
}

static void adc_start_inserted(GdAdc *a, int64_t at)
{
    if (!(a->reg[A_CTL1 / 4] & 1)) {
        return;
    }
    int len = adc_inserted_len(a);
    a->reg[A_STAT / 4] |= ST_STIC;
    a->ins_at = at;
    a->ins_k = 0;
    while (a->ins_k < len) {
        adc_inserted_sample_now(a);
    }
    timer_mod(a->ins_done, at + ADC_CONV_NS * len);
}

static uint64_t adc_read(void *opaque, hwaddr off, unsigned size)
{
    GdAdc *a = opaque;
    return off < sizeof(a->reg) ? a->reg[off / 4] : 0;
}

static void adc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    GdAdc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return;
    }
    switch (off) {
    case A_STAT:
        if (a->n == 0 && (a->reg[0] & ST_EOIC) && !(val & ST_EOIC) && eoic_raised_at) {
            int64_t lat = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - eoic_raised_at;
            eoic_worst_ns = MAX(eoic_worst_ns, lat);
            if (lat > 40000) {
                char st[160];
                core_state(st, sizeof(st));
                eoic_late_count++;
                qemu_log_mask(LOG_GUEST_ERROR, "kiln-c5: control interrupt %" PRId64
                              " us late (#%u): %s\n", lat / 1000, eoic_late_count, st);
            }
            eoic_raised_at = 0;
        }
        a->reg[0] &= val; /* flags clear by writing 0 */
        adc_irq_update();
        return;
    case A_CTL1:
        /* calibration (CLB 2, RSTCLB 3) is over at once */
        a->reg[off / 4] = val & ~((1u << 2) | (1u << 3) | (1u << 30));
        if (val & (1u << 30)) { /* SWRCST: software start, regular */
            adc_start_regular(a, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL));
        }
        return;
    default:
        a->reg[off / 4] = val;
    }
}

static const MemoryRegionOps adc_ops = {
    .read = adc_read,
    .write = adc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/* TIMER4's compare events, through TRIGSEL: one byte per target,
 * regular then inserted; inputs 0x38-0x3B are TIMER4 CH0-CH3 */
static void tim_compare(void *opaque)
{
    int k = (uintptr_t)opaque;
    uint8_t input = 0x38 + k;
    int64_t at = tim[4].cmp_at[k];
    static int64_t last_at[4];
    if (last_at[k] && at - last_at[k] > 75000) {
        char st[160];
        core_state(st, sizeof(st));
        qemu_log_mask(LOG_GUEST_ERROR, "kiln-c5: TIMER4 CH%d compare %" PRId64
                      " us after the last (now %" PRId64 " us late): %s\n", k,
                      (at - last_at[k]) / 1000,
                      (qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - at) / 1000, st);
    }
    last_at[k] = at;
    /* the same instant next period (tim_schedule_compares redoes them all
     * when TIMER4 is written) */
    tim[4].cmp_at[k] = at + tim_period_ns(&tim[4]);
    timer_mod(tim[4].cmp[k], tim[4].cmp_at[k]);
    power_stage_tick(at);
    for (int i = 0; i < 2; i++) {
        GdAdc *a = &adcs[i];
        uint32_t sel = store_get(TRIGSEL_BASE + 0x10 + 4 * i);
        uint32_t c1 = a->reg[A_CTL1 / 4];
        if ((sel & 0xff) == input && ((c1 >> 28) & 3)) {
            adc_start_regular(a, at);
        }
        if (((sel >> 8) & 0xff) == input && ((c1 >> 20) & 3)) {
            adc_start_inserted(a, at);
        }
    }
}

static void analog_set(int port, int pin, uint32_t level)
{
    analog_level[port][pin] = MIN(level, 0xffffu);
}

static void power_stage_reset(void)
{
    for (int i = 0; i < 3; i++) {
        GdAdc *a = &adcs[i];
        timer_del(a->reg_done);
        timer_del(a->ins_done);
        timer_del(a->reg_samp);
        timer_del(a->ins_samp);
        memset(a->reg, 0, sizeof(a->reg));
    }
    memset(dma, 0, sizeof(dma));
    dma_intf[0] = dma_intf[1] = 0;
    adc_irq_update();
    /* the motors keep their angle; their currents die with the bridges */
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < 3; i++) {
        motors[i].s.ia = motors[i].s.ib = 0;
        motors[i].t_last = now;
    }
}

static void power_stage_init(DeviceState *cpu)
{
    static const hwaddr base[3] = { ADC0_BASE, ADC1_BASE, ADC2_BASE };
    for (int i = 0; i < 3; i++) {
        GdAdc *a = &adcs[i];
        a->n = i;
        a->base = base[i];
        a->bits = i == 2 ? 12 : 14;
        a->dma_request = i == 0 ? 9 : i == 1 ? 10 : 0;
        a->chan_pin = i == 2 ? adc2_pins : adc01_pins;
        a->reg_done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_regular_done, a);
        a->ins_done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_inserted_done, a);
        a->reg_samp = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_regular_sample, a);
        a->ins_samp = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_inserted_sample, a);
        memory_region_init_io(&a->mr, NULL, &adc_ops, a, "gd32h7.adc", 0x400);
        memory_region_add_subregion_overlap(get_system_memory(), base[i], &a->mr, 1);
    }
    adc01_irq = qdev_get_gpio_in(cpu, ADC01_IRQ);
    adc2_irq = qdev_get_gpio_in(cpu, ADC2_IRQ);
    memory_region_init_io(&dma_mr, NULL, &dma_ops, NULL, "gd32h7.dma0", 0x400);
    memory_region_add_subregion_overlap(get_system_memory(), DMA0_BASE, &dma_mr, 1);
    for (int k = 0; k < 4; k++) {
        tim[4].cmp[k] = timer_new_ns(QEMU_CLOCK_VIRTUAL, tim_compare, (void *)(uintptr_t)k);
    }
    for (int p = 0; p < NPORTS; p++) {
        for (int i = 0; i < 16; i++) {
            analog_level[p][i] = 62593; /* 25 C on a 100k NTC, 4.7k pull-up */
        }
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < 3; i++) {
        motors[i].t_last = now;
    }
    report_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, motor_report, NULL);
    timer_mod(report_timer, now + REPORT_NS);
}

/* What the core is doing: for the diagnostics */
static void core_state(char *buf, size_t len)
{
    CPUARMState *env = &armv7m.cpu->env;
    snprintf(buf, len, "pc 0x%08x lr 0x%08x exception %d primask %d basepri 0x%02x",
             env->regs[15], env->regs[14], env->v7m.exception,
             env->v7m.primask[M_REG_NS] & 1, env->v7m.basepri[M_REG_NS]);
}

/****************************************************************
 * System reset: the peripherals as after reset, RAM as it was
 ****************************************************************/

static void kiln_reset(void *opaque)
{
    uint32_t flag = pending_reset_flag ? pending_reset_flag : (first_reset ? 0 : RST_SWRSTF | RST_EPRSTF);
    if (!first_reset) {
        rst_flags |= flag;
    }
    first_reset = false;
    pending_reset_flag = 0;
    g_hash_table_remove_all(regs);
    store_set(RCU_BASE + RCU_CTL, 1u << 30);
    gpio_reset();
    tim_reset();
    power_stage_reset();
    usart_reset();
    timer_del(fwdgt_timer);
    fwdgt_running = fwdgt_unlocked = false;
    fwdgt_pr = 0;
    fwdgt_rlr = 0xfff;
    dwt_ctrl = 0;
    dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    kiln_event(EV_RESET, 0, 0, rst_flags);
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
        error_report("kiln-c5: KILN_VCLOCK %s: %s", path, strerror(errno));
        exit(1);
    }
    vclock = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (vclock == MAP_FAILED) {
        error_report("kiln-c5: KILN_VCLOCK mmap failed");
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

/****************************************************************
 * The machine
 ****************************************************************/

static void kiln_c5_mainboard_init(MachineState *machine)
{
    MemoryRegion *sys = get_system_memory();
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, CPU_HZ);
    clock_set_hz(refclk, CPU_HZ / 8);

    memory_region_init_rom(&flash, NULL, "gd32h7.flash", FLASH_SIZE, &error_fatal);
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_ram(&itcm, NULL, "gd32h7.itcm", ITCM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, ITCM_BASE, &itcm);
    memory_region_init_ram(&dtcm, NULL, "gd32h7.dtcm", DTCM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, DTCM_BASE, &dtcm);
    memory_region_init_ram(&axi, NULL, "gd32h7.axi-sram", AXI_SIZE, &error_fatal);
    memory_region_add_subregion(sys, AXI_BASE, &axi);

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    touched = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "gd32h7.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    store_set(RCU_BASE + RCU_CTL, 1u << 30); /* IRC64M on at reset */
    memory_region_init_io(&rcu_mr, NULL, &rcu_ops, NULL, "gd32h7.rcu", 0x400);
    memory_region_add_subregion_overlap(sys, RCU_BASE, &rcu_mr, 1);
    memory_region_init_io(&pmu_mr, NULL, &pmu_ops, NULL, "gd32h7.pmu", 0x400);
    memory_region_add_subregion_overlap(sys, PMU_BASE, &pmu_mr, 1);
    memory_region_init_io(&usart_mr, NULL, &usart_ops, NULL, "gd32h7.usart0", 0x400);
    memory_region_add_subregion_overlap(sys, USART0_BASE, &usart_mr, 1);

    object_initialize_child(OBJECT(machine), "armv7m", &armv7m, TYPE_ARMV7M);
    DeviceState *dev = DEVICE(&armv7m);
    qdev_prop_set_uint32(dev, "num-irq", NUM_IRQ);
    qdev_prop_set_uint8(dev, "num-prio-bits", 4);
    qdev_prop_set_string(dev, "cpu-type", ARM_CPU_TYPE_NAME("cortex-m7"));
    /* the GD32H757's MPU has 16 regions (QEMU's Cortex-M7 default: 8) */
    qdev_prop_set_uint32(dev, "mpu-ns-regions", 16);
    /* device I/O mid-block under icount (patch 0005): exact to a block */
    icount_relaxed_io = !getenv("KILN_EXACT_IO");
    qdev_prop_set_uint32(dev, "init-svtor", FLASH_BASE);
    qdev_prop_set_uint32(dev, "init-nsvtor", FLASH_BASE);
    qdev_connect_clock_in(dev, "cpuclk", cpuclk);
    qdev_connect_clock_in(dev, "refclk", refclk);
    object_property_set_link(OBJECT(&armv7m), "memory", OBJECT(sys), &error_abort);
    sysbus_realize(SYS_BUS_DEVICE(&armv7m), &error_fatal);

    /* DWT inside the core's private peripheral bus, over its RAZ/WI default */
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "gd32h7.dwt", 0x1000);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    for (int p = 0; p < NPORTS; p++) {
        memory_region_init_io(&gpio_mr[p], NULL, &gpio_ops, (void *)(uintptr_t)p,
                              "gd32h7.gpio", 0x400);
        memory_region_add_subregion_overlap(sys, GPIO_BASE + 0x400 * p, &gpio_mr[p], 1);
    }
    for (int i = 0; i < NTIMERS; i++) {
        tim[i].n = i;
        tim[i].irq = qdev_get_gpio_in(dev, timer_irqn[i]);
        tim[i].timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, tim_expired, &tim[i]);
        memory_region_init_io(&tim[i].mr, NULL, &tim_ops, &tim[i], "gd32h7.timer", 0x400);
        memory_region_add_subregion_overlap(sys, timer_base[i], &tim[i].mr, 1);
    }
    power_stage_init(dev);
    fwdgt_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, fwdgt_expired, NULL);
    memory_region_init_io(&fwdgt_mr, NULL, &fwdgt_ops, NULL, "gd32h7.fwdgt", 0x400);
    memory_region_add_subregion_overlap(sys, FWDGT_BASE, &fwdgt_mr, 1);
    Chardev *kchr = qemu_chr_find("kiln");
    if (kchr) {
        qemu_chr_fe_init(&kiln_chr, kchr, &error_fatal);
        qemu_chr_fe_set_handlers(&kiln_chr, kiln_can_receive, kiln_receive,
                                 NULL, NULL, NULL, NULL, true);
        kiln_chr_on = true;
    }
    qemu_register_reset(kiln_reset, NULL);
    vclock_init();

    usart_irq = qdev_get_gpio_in(dev, USART0_IRQ);
    if (KB) {
        lockstep_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, lockstep_timer_cb, NULL);
        lockstep_arm();
        bridge_rx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, bridge_rx_poll, NULL);
        timer_mod(bridge_rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 20000);
    } else {
        qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&usart_chr, usart_can_receive, usart_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, FLASH_SIZE);
}

static void kiln_c5_mainboard_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = {
        ARM_CPU_TYPE_NAME("cortex-m7"),
        NULL
    };
    mc->desc = "Kiln simulator: Flashforge Creator 5 main board (GD32H757, Cortex-M7)";
    mc->init = kiln_c5_mainboard_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}

DEFINE_MACHINE_ARM("kiln-c5-mainboard", kiln_c5_mainboard_machine_init)
