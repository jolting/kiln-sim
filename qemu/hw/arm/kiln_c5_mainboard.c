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
#include "qemu/units.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/log.h"
#include "qemu/timer.h"
#include "hw/core/boards.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/clock.h"
#include "hw/core/irq.h"
#include "hw/arm/armv7m.h"
#include "hw/arm/boot.h"
#include "hw/arm/machines-qom.h"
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
        qemu_chr_fe_write_all(&usart_chr, &ch, 1);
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

/* A record, little endian: time (ns of the emulated clock), type, unit,
 * index, value */
typedef struct QEMU_PACKED {
    uint64_t t_ns;
    uint8_t type;
    uint8_t unit;
    uint16_t index;
    uint32_t value;
} KilnRecord;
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

static void kiln_event(uint8_t type, uint8_t unit, uint16_t index, uint32_t value)
{
    if (!kiln_chr_on) {
        return;
    }
    KilnRecord r = {
        .t_ns = cpu_to_le64(qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)),
        .type = type, .unit = unit,
        .index = cpu_to_le16(index), .value = cpu_to_le32(value),
    };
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
    uint32_t reg[0x50 / 4];
    int64_t t0;          /* virtual ns when CNT was cnt0 */
    uint32_t cnt0;
    QEMUTimer *timer;    /* the next update event */
    qemu_irq irq;
    MemoryRegion mr;
} GdTimer;
static GdTimer tim[NTIMERS];
#define T_CTL0   0x00
#define T_DIE    0x0c
#define T_INTF   0x10
#define T_SWEVG  0x14
#define T_CNT    0x24
#define T_PSC    0x28
#define T_CAR    0x2c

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
    timer_mod(t->timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + MAX(ns, 1));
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

static void tim_expired(void *opaque)
{
    GdTimer *t = opaque;
    tim_anchor(t, 0);
    t->reg[T_INTF / 4] |= 1; /* UPIF */
    tim_update_irq(t);
    uint64_t ns = tim_period_ns(t);
    timer_mod(t->timer, t->t0 + ns);
}

static uint64_t tim_read(void *opaque, hwaddr off, unsigned size)
{
    GdTimer *t = opaque;
    if (off == T_CNT) {
        return tim_cnt(t);
    }
    return off < sizeof(t->reg) ? t->reg[off / 4] : 0;
}

static void tim_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    GdTimer *t = opaque;
    if (off >= sizeof(t->reg)) {
        return;
    }
    uint32_t cnt = tim_cnt(t);
    switch (off) {
    case T_INTF:
        t->reg[off / 4] &= val; /* flags clear by writing 0 */
        tim_update_irq(t);
        return;
    case T_SWEVG:
        if (val & 1) { /* UPG: counter to 0, the shadows loaded */
            tim_anchor(t, 0);
            tim_rearm(t);
        }
        return;
    case T_CNT:
        tim_anchor(t, val);
        tim_rearm(t);
        break;
    case T_CTL0:
        t->reg[0] = val;
        tim_anchor(t, cnt);
        tim_rearm(t);
        break;
    case T_PSC:
    case T_CAR:
        t->reg[off / 4] = val;
        tim_anchor(t, cnt % ((uint64_t)t->reg[T_CAR / 4] + 1));
        tim_rearm(t);
        break;
    case T_DIE:
        t->reg[off / 4] = val;
        tim_update_irq(t);
        return;
    default:
        t->reg[off / 4] = val;
    }
    /* compare, period, prescaler, mode, enable, output enable */
    if (off == T_CTL0 || (off >= 0x18 && off <= 0x44 && off != T_CNT)) {
        kiln_event(EV_TIMER_REG, t->n, off, val);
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
        t->reg[T_CAR / 4] = 0xffff;
        t->cnt0 = 0;
        qemu_set_irq(t->irq, 0);
    }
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
#define VCLOCK_PERIOD_NS 100000

static int64_t host_raw_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC_RAW, &ts);
    return ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static void vclock_update(void *opaque)
{
    int64_t v = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    int64_t h = host_raw_ns();
    double rate = vclock->rate;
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
    timer_mod(vclock_timer, v + VCLOCK_PERIOD_NS);
}

static void vclock_init(void)
{
    const char *path = getenv("KILN_VCLOCK");
    if (!path) {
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
    vclock_prev_virt = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    vclock_prev_host = host_raw_ns();
    vclock_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, vclock_update, NULL);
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
    qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
    qemu_chr_fe_set_handlers(&usart_chr, usart_can_receive, usart_receive,
                             NULL, NULL, NULL, NULL, true);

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
