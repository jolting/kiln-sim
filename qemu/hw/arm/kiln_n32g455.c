/*
 * Kiln simulator: the N32G455 (Cortex-M4F, 144 MHz) of the Flashforge
 * Creator 5's heater board and toolhead board (eboard), running the exact
 * Klipper images Kiln OS builds for them (stm32f103xe target,
 * CONFIG_MACH_N32G455; the application at 0x08010000, after stock's boot
 * loader, which isn't emulated: the core starts at the application).
 *
 * Modeled: flash, 128 KiB SRAM, system memory (flash size, unique ID);
 * RCC ready bits (Klipper's clock setup waits on them); GPIO A-G in the
 * STM32F1 layout (CRL/CRH modes, ODR/BSRR/BRR outputs, IDR from outputs,
 * pulls or the host's levels); USART1 (SR/DR, the host link, over the
 * browser bridge or a chardev); the N32 ADC (software start, the channel
 * in RSEQ3, 13.5 us a conversion, DAT); the independent watchdog (a reset
 * when it isn't fed); the DWT cycle counter (Klipper's clock). Every other
 * peripheral register reads back what was written.
 *
 * The heater board's world (kiln-c5-heaterboard): its four hotends. Each
 * heater output (PC6-PC9, on while the hotends' 24 V switch PA3 is on)
 * heats a first-order thermal model the hotend's Generic 3950 thermistor
 * (4.7 kOhm pullup; PC0, PA4, PA5, PA7) reads. The filament sensors read
 * "filament present", the dock and grip switches "released". The
 * temperatures go out as events (type 7: unit hotend, value centi-C).
 *
 * Register layouts from Kiln OS's Klipper tree (lib/stm32f1, the N32G45x
 * ADC header n32g45x_adc.h); the hotends' pins from Kiln OS creator5.cfg.
 *
 * Copyright (C) 2026  Hunter Laux
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include <math.h>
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
#include "target/arm/cpu.h"
#include "exec/icount.h"
#include "system/address-spaces.h"
#include "system/system.h"
#include "system/reset.h"
#include "system/runstate.h"
#include "chardev/char-fe.h"
#include "kiln_common.h"

#define CPU_HZ          144000000ULL
#define FLASH_BASE      0x08000000
#define FLASH_SIZE      (512 * KiB)
#define APP_BASE        0x08010000   /* after stock's boot loader */
#define SRAM_BASE       0x20000000
#define SRAM_SIZE       (128 * KiB)
#define SYSMEM_BASE     0x1ffff000
#define SYSMEM_SIZE     0x800
#define PERIPH_BASE     0x40000000
#define PERIPH_SIZE     0x20000000
#define RCC_BASE        0x40021000
#define GPIO_BASE       0x40010800   /* A; B-G every 0x400 */
#define NPORTS          7
#define USART1_BASE     0x40013800
#define USART1_IRQ      37
#define IWDG_BASE       0x40003000
#define ADC1_BASE       0x40020800
#define ADC2_BASE       0x40020c00
#define DWT_BASE        0xe0001000
#define NUM_IRQ         96

enum { BOARD_HEATER, BOARD_EBOARD };
static int board;
static ARMv7MState armv7m;
static MemoryRegion flash, flash_alias, sram, sysmem;

/****************************************************************
 * Peripheral registers without a model: a sparse store
 ****************************************************************/

static GHashTable *regs, *touched;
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
    hwaddr block = a & ~0x3ffULL;
    if (!g_hash_table_contains(touched, GUINT_TO_POINTER(block))) {
        g_hash_table_add(touched, GUINT_TO_POINTER(block));
        qemu_log_mask(LOG_UNIMP, "kiln-n32: first %s in peripheral block 0x%08"
                      HWADDR_PRIx " (at 0x%08" HWADDR_PRIx ")\n",
                      write ? "write" : "read", block, a);
    }
}

static uint64_t periph_read(void *opaque, hwaddr off, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, false);
    return store_get(a & ~3ULL) >> ((a & 3) * 8);
}

static void periph_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    hwaddr a = PERIPH_BASE + off;
    log_block(a, true);
    if (size == 4) {
        store_set(a, val);
    } else {
        uint32_t mask = (size == 2 ? 0xffff : 0xff) << ((a & 3) * 8);
        uint32_t v = store_get(a & ~3ULL);
        store_set(a & ~3ULL, (v & ~mask) | ((val << ((a & 3) * 8)) & mask));
    }
}

static const MemoryRegionOps periph_ops = {
    .read = periph_read,
    .write = periph_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * RCC: the ready bits the clock setup waits for
 ****************************************************************/

static MemoryRegion rcc_mr;

static uint64_t rcc_read(void *opaque, hwaddr off, unsigned size)
{
    uint32_t v = store_get(RCC_BASE + off);
    if (off == 0x00) { /* CR: HSIRDY, HSERDY, PLLRDY follow their ON bits */
        v |= (v & 1) << 1;
        v |= (v & (1u << 16)) << 1;
        v |= (v & (1u << 24)) << 1;
    } else if (off == 0x04) { /* CFGR: SWS follows SW */
        v = (v & ~0xcu) | ((v & 3) << 2);
    }
    return v;
}

static void rcc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set(RCC_BASE + off, val);
}

static const MemoryRegionOps rcc_ops = {
    .read = rcc_read,
    .write = rcc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * DWT: the cycle counter, Klipper's clock
 ****************************************************************/

static MemoryRegion dwt_mr;
static uint32_t dwt_ctrl;
static int64_t dwt_base_ns;

static uint64_t dwt_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x000:
        return dwt_ctrl | (4u << 28);
    case 0x004: {
        int64_t ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - dwt_base_ns;
        return (uint32_t)muldiv64(ns, CPU_HZ, NANOSECONDS_PER_SECOND);
    }
    }
    return 0;
}

static void dwt_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x000) {
        dwt_ctrl = val;
    } else if (off == 0x004) {
        dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)
            - (int64_t)muldiv64(val, NANOSECONDS_PER_SECOND, CPU_HZ);
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * GPIO: STM32F1 layout (CRL, CRH, IDR, ODR, BSRR, BRR, LCKR)
 ****************************************************************/

typedef struct {
    uint32_t cr[2], odr, ext;   /* ext: the outside world's levels */
    uint32_t ext_set;           /* pins whose ext level was set */
    MemoryRegion mr;
} GpioPort;
static GpioPort gpio[NPORTS];

/* A pin's configuration nibble: MODE 1:0 (0 input), CNF 3:2 */
static unsigned pin_cfg(int port, int pin)
{
    return (gpio[port].cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
}

/* As the STM32 MODER codes the page decodes: 0 input, 1 output, 2 alt, 3 analog */
static unsigned pin_mode(int port, int pin)
{
    unsigned c = pin_cfg(port, pin);
    if (!(c & 3)) {
        return (c >> 2) == 0 ? 3 : 0;
    }
    return (c & 8) ? 2 : 1;
}

static int pin_level(int port, int pin)
{
    GpioPort *g = &gpio[port];
    unsigned c = pin_cfg(port, pin);
    if (c & 3) {
        return (g->odr >> pin) & 1;  /* an output reads what it drives */
    }
    if (g->ext_set & (1u << pin)) {
        return (g->ext >> pin) & 1;
    }
    if ((c >> 2) == 2) {
        return (g->odr >> pin) & 1;  /* pull: ODR picks up (1) or down (0) */
    }
    return 0;
}

static void hotends_advance(void);

static void gpio_changed(int port, uint32_t old_odr, uint32_t old_cr[2])
{
    GpioPort *g = &gpio[port];
    for (int pin = 0; pin < 16; pin++) {
        unsigned was = (old_cr[pin / 8] >> ((pin % 8) * 4)) & 0xf;
        if (was != pin_cfg(port, pin)) {
            kiln_event(EV_GPIO_MODE, port, pin, pin_mode(port, pin));
        }
        if (((old_odr ^ g->odr) >> pin) & 1 || was != pin_cfg(port, pin)) {
            if (pin_mode(port, pin) == 1) {
                int level = (g->odr >> pin) & 1;
                kiln_event(EV_GPIO_LEVEL, port, pin, level);
            }
        }
    }
}

static uint64_t gpio_read(void *opaque, hwaddr off, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    switch (off) {
    case 0x00: case 0x04:
        return g->cr[off / 4];
    case 0x08: {
        uint32_t v = 0;
        for (int pin = 0; pin < 16; pin++) {
            v |= (uint32_t)pin_level(port, pin) << pin;
        }
        return v;
    }
    case 0x0c:
        return g->odr;
    }
    return 0;
}

static void gpio_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    int port = (uintptr_t)opaque;
    GpioPort *g = &gpio[port];
    uint32_t old_odr = g->odr, old_cr[2] = { g->cr[0], g->cr[1] };
    hotends_advance(); /* the hotends up to now on the outputs as they were */
    switch (off) {
    case 0x00: case 0x04:
        g->cr[off / 4] = val;
        break;
    case 0x0c:
        g->odr = val & 0xffff;
        break;
    case 0x10: /* BSRR: set low half, reset high half (set wins) */
        g->odr = (g->odr & ~(val >> 16)) | (val & 0xffff);
        break;
    case 0x14: /* BRR */
        g->odr &= ~(val & 0xffff);
        break;
    default:
        return;
    }
    gpio_changed(port, old_odr, old_cr);
}

static const MemoryRegionOps gpio_ops = {
    .read = gpio_read,
    .write = gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

static void gpio_set_input(int port, int pin, int level)
{
    if (port < 0 || port >= NPORTS || pin < 0 || pin >= 16) {
        return;
    }
    gpio[port].ext_set |= 1u << pin;
    gpio[port].ext = (gpio[port].ext & ~(1u << pin)) | ((uint32_t)!!level << pin);
}

static void gpio_reset(void)
{
    for (int p = 0; p < NPORTS; p++) {
        gpio[p].cr[0] = gpio[p].cr[1] = 0x44444444; /* floating inputs */
        gpio[p].odr = 0;
    }
}

/****************************************************************
 * USART1: STM32F1 layout (SR, DR, BRR, CR1, CR2, CR3)
 ****************************************************************/

#define SR_RXNE (1u << 5)
#define SR_TC   (1u << 6)
#define SR_TXE  (1u << 7)
#define CR1_RE  (1u << 2)
#define CR1_RXNEIE (1u << 5)
#define CR1_TCIE (1u << 6)
#define CR1_TXEIE (1u << 7)
#define CR1_UE  (1u << 13)

static MemoryRegion usart_mr;
static CharFrontend usart_chr;
static uint32_t u_sr = SR_TXE | SR_TC, u_dr, u_brr, u_cr1, u_cr2, u_cr3;
static qemu_irq usart_irq;

static void usart_update(void)
{
    bool on = ((u_sr & SR_RXNE) && (u_cr1 & CR1_RXNEIE))
        || ((u_sr & SR_TXE) && (u_cr1 & CR1_TXEIE))
        || ((u_sr & SR_TC) && (u_cr1 & CR1_TCIE));
    qemu_set_irq(usart_irq, on);
}

static int usart_can_receive(void *opaque)
{
    return (u_cr1 & CR1_UE) && (u_cr1 & CR1_RE) && !(u_sr & SR_RXNE);
}

static void usart_receive(void *opaque, const uint8_t *buf, int size)
{
    u_dr = buf[0];
    u_sr |= SR_RXNE;
    usart_update();
}

static int usart_bridge_can_receive(void)
{
    return usart_can_receive(NULL);
}

static void usart_bridge_receive(uint8_t ch)
{
    usart_receive(NULL, &ch, 1);
}

static uint64_t usart_read(void *opaque, hwaddr off, unsigned size)
{
    switch (off) {
    case 0x00:
        return u_sr;
    case 0x04: {
        uint32_t v = u_dr;
        u_sr &= ~SR_RXNE;
        usart_update();
        if (!KB) {
            qemu_chr_fe_accept_input(&usart_chr);
        }
        return v;
    }
    case 0x08:
        return u_brr;
    case 0x0c:
        return u_cr1;
    case 0x10:
        return u_cr2;
    case 0x14:
        return u_cr3;
    }
    return 0;
}

static void usart_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    switch (off) {
    case 0x00:
        u_sr &= val | ~(SR_TC | SR_RXNE); /* TC, RXNE clear by writing 0 */
        break;
    case 0x04: {
        uint8_t ch = val;
        if (!kiln_serial_tx(ch)) {
            qemu_chr_fe_write_all(&usart_chr, &ch, 1);
        }
        u_sr |= SR_TXE | SR_TC; /* sent at once */
        break;
    }
    case 0x08:
        u_brr = val;
        break;
    case 0x0c:
        u_cr1 = val;
        break;
    case 0x10:
        u_cr2 = val;
        break;
    case 0x14:
        u_cr3 = val;
        break;
    }
    usart_update();
}

static const MemoryRegionOps usart_ops = {
    .read = usart_read,
    .write = usart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

/****************************************************************
 * The independent watchdog (40 kHz LSI): a reset when it isn't fed
 ****************************************************************/

static MemoryRegion iwdg_mr;
static QEMUTimer *iwdg_timer;
static uint32_t iwdg_pr, iwdg_rlr = 0xfff;
static bool iwdg_running;

static void iwdg_feed(void)
{
    if (!iwdg_running) {
        return;
    }
    uint64_t ticks = (uint64_t)(iwdg_rlr + 1) * (4u << MIN(iwdg_pr, 6u));
    timer_mod(iwdg_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL)
              + muldiv64(ticks, NANOSECONDS_PER_SECOND, 40000));
}

static void iwdg_expired(void *opaque)
{
    qemu_log_mask(LOG_GUEST_ERROR, "kiln-n32: the watchdog wasn't fed: reset\n");
    qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
}

static uint64_t iwdg_read(void *opaque, hwaddr off, unsigned size)
{
    return off == 0x04 ? iwdg_pr : off == 0x08 ? iwdg_rlr : 0;
}

static void iwdg_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    if (off == 0x00) {
        if (val == 0xcccc) {
            iwdg_running = true;
        }
        if (val == 0xcccc || val == 0xaaaa) {
            iwdg_feed();
        }
    } else if (off == 0x04) {
        iwdg_pr = val & 7;
    } else if (off == 0x08) {
        iwdg_rlr = val & 0xfff;
    }
}

static const MemoryRegionOps iwdg_ops = {
    .read = iwdg_read,
    .write = iwdg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 2, .max_access_size = 4 },
};

/****************************************************************
 * The board's world: analog levels, the hotends
 ****************************************************************/

/* An analog input's level, 12 bit (default: mid-scale) */
static uint16_t analog_level[NPORTS][16];
static double board_temp(int port, int pin, bool *is_thermistor);

static uint16_t analog_now(int port, int pin)
{
    bool therm;
    double t = board_temp(port, pin, &therm);
    if (therm) {
        /* Generic 3950: R25 100 kOhm, beta 3950; 4.7 kOhm pullup to 3.3 V */
        double r = 100000.0 * exp(3950.0 * (1.0 / (t + 273.15) - 1.0 / 298.15));
        double v = r / (r + 4700.0);
        return (uint16_t)lround(CLAMP(v, 0.0, 1.0) * 4095.0);
    }
    return analog_level[port][pin];
}

static void analog_set(int port, int pin, uint32_t level)
{
    if (port >= 0 && port < NPORTS && pin >= 0 && pin < 16) {
        analog_level[port][pin] = MIN(level >> 4, 4095u); /* 16 bit in */
    }
}

/*
 * A hotend: the heater in a block (C1) that loses heat to the air (L) and
 * warms the thermistor (C2) through G. Fitted to Kiln OS's PID values for
 * the real hotend (pid_Kp 24.142, Ki 4.299, Kd 33.895, from Klipper's
 * PID_CALIBRATE relay test: oscillation period 2 Kp/Ki = 11.2 s, ultimate
 * gain Kp/0.6) and to how a tuned hotend behaves under them: this model
 * gives a 10.6 s relay period; Kiln's PID reaches 199 C from 25 C in about
 * 27 s, peaks 4.5 C over and stays within 1 C from about 40 s.
 */
#define HOTENDS 4
#define HOTEND_POWER_W 76.8
#define HOTEND_BLOCK_J_PER_K 5.33
#define HOTEND_SENSOR_J_PER_K 2.43
#define HOTEND_COUPLING_W_PER_K 0.526
#define HOTEND_LOSS_W_PER_K 0.189
#define AMBIENT_C 25.0
typedef struct {
    int heater_port, heater_pin, sensor_port, sensor_pin;
    double block, temp;   /* the block's and the thermistor's temperatures */
    int64_t t_last;
} Hotend;
/* PC6-PC9 heaters; PC0, PA4, PA5, PA7 thermistors (Kiln OS creator5.cfg) */
static Hotend hotends[HOTENDS] = {
    { 2, 6, 2, 0 }, { 2, 7, 0, 4 }, { 2, 8, 0, 5 }, { 2, 9, 0, 7 },
};
static QEMUTimer *thermal_timer;

static bool hotend_heating(Hotend *h)
{
    /* the heaters' 24 V switch is PA3 (hotend_power) */
    return pin_mode(0, 3) == 1 && ((gpio[0].odr >> 3) & 1)
        && pin_mode(h->heater_port, h->heater_pin) == 1
        && ((gpio[h->heater_port].odr >> h->heater_pin) & 1);
}

/* Run a hotend on to now on its heater's present state */
static void hotend_advance(Hotend *h, int64_t now)
{
    if (now <= h->t_last) {
        return;
    }
    double dt = (now - h->t_last) * 1e-9;
    double p = hotend_heating(h) ? HOTEND_POWER_W : 0.0;
    /* the two nodes in steps of at most 50 ms (the fastest time constant,
     * C2/G, is about 4.6 s) */
    int n = MAX(1, (int)ceil(dt / 0.05));
    double h1 = dt / n;
    for (int i = 0; i < n; i++) {
        double flow = HOTEND_COUPLING_W_PER_K * (h->block - h->temp);
        h->block += h1 * (p - flow - HOTEND_LOSS_W_PER_K * (h->block - AMBIENT_C))
                    / HOTEND_BLOCK_J_PER_K;
        h->temp += h1 * flow / HOTEND_SENSOR_J_PER_K;
    }
    h->t_last = now;
}

static void hotends_advance(void)
{
    if (board != BOARD_HEATER) {
        return;
    }
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    for (int i = 0; i < HOTENDS; i++) {
        hotend_advance(&hotends[i], now);
    }
}

static double board_temp(int port, int pin, bool *is_thermistor)
{
    *is_thermistor = false;
    if (board != BOARD_HEATER) {
        return 0;
    }
    for (int i = 0; i < HOTENDS; i++) {
        Hotend *h = &hotends[i];
        if (h->sensor_port == port && h->sensor_pin == pin) {
            hotends_advance();
            *is_thermistor = true;
            return h->temp;
        }
    }
    return 0;
}

#define EV_TEMP 7
static void thermal_report(void *opaque)
{
    hotends_advance();
    for (int i = 0; i < HOTENDS; i++) {
        kiln_event(EV_TEMP, i, 0, (uint32_t)(int32_t)lround(hotends[i].temp * 100));
    }
    timer_mod(thermal_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 100000000);
}

/* The switches as at rest: filament in every sensor, docks and grips
 * released (pins with pull-ups, active low: "!" in the config) */
static void board_inputs(void)
{
    if (board != BOARD_HEATER) {
        return;
    }
    static const struct { int port, pin, level; } in[] = {
        /* filament_switch_sensor t0-t3: !PC13 !PC14 !PC3 !PA2 (present) */
        { 2, 13, 0 }, { 2, 14, 0 }, { 2, 3, 0 }, { 0, 2, 0 },
        /* docks ^!PC12 ^!PC4 ^!PB14 ^!PC5, grips ^!PC10 ^!PB6 ^!PD2 ^!PA12 */
        { 2, 12, 1 }, { 2, 4, 1 }, { 1, 14, 1 }, { 2, 5, 1 },
        { 2, 10, 1 }, { 1, 6, 1 }, { 3, 2, 1 }, { 0, 12, 1 },
    };
    for (unsigned i = 0; i < ARRAY_SIZE(in); i++) {
        gpio_set_input(in[i].port, in[i].pin, in[i].level);
    }
}

/****************************************************************
 * The N32 ADC: software start, one channel (RSEQ3), 13.5 us, DAT
 ****************************************************************/

#define A_STS   0x00
#define A_CTRL2 0x08
#define A_RSEQ3 0x34
#define A_DAT   0x4c
#define A_CTRL3 0x58
#define STS_ENDC 0x02
#define STS_STR  0x10
#define CTRL3_RDY 0x20
#define CTRL2_ADON 0x01
#define CTRL2_CAL  0x04
#define CTRL2_SWSTART (1u << 22)

typedef struct {
    int n;
    uint32_t reg[0x60 / 4];
    QEMUTimer *done;
    MemoryRegion mr;
} N32Adc;
static N32Adc adcs[2];

/* channel -> port, pin (n32g45x_adc.c's table); -1: none */
static const int8_t adc_pins[2][16][2] = {
    { {-1}, {0, 0}, {0, 1}, {0, 6}, {0, 3}, {5, 4}, {-1}, {-1}, {-1}, {-1},
      {-1}, {-1}, {-1}, {-1}, {-1}, {-1} },
    { {-1}, {0, 4}, {0, 5}, {1, 1}, {0, 7}, {2, 4}, {2, 0}, {2, 1}, {2, 2},
      {2, 3}, {5, 2}, {0, 2}, {2, 5}, {1, 2}, {-1}, {-1} },
};

static void adc_done(void *opaque)
{
    N32Adc *a = opaque;
    unsigned ch = a->reg[A_RSEQ3 / 4] & 0x1f;
    uint32_t v = 0;
    if (ch < 16 && adc_pins[a->n][ch][0] >= 0) {
        v = analog_now(adc_pins[a->n][ch][0], adc_pins[a->n][ch][1]);
    }
    a->reg[A_DAT / 4] = v;
    a->reg[A_STS / 4] |= STS_ENDC;
}

static uint64_t adc_read(void *opaque, hwaddr off, unsigned size)
{
    N32Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return 0;
    }
    uint32_t v = a->reg[off / 4];
    if (off == A_CTRL3 && (a->reg[A_CTRL2 / 4] & CTRL2_ADON)) {
        v |= CTRL3_RDY;
    }
    return v;
}

static void adc_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    N32Adc *a = opaque;
    if (off >= sizeof(a->reg)) {
        return;
    }
    if (off == A_CTRL2) {
        val &= ~CTRL2_CAL; /* calibration: done at once */
        if ((val & CTRL2_SWSTART) && (val & CTRL2_ADON)) {
            a->reg[A_STS / 4] |= STS_STR;
            a->reg[A_STS / 4] &= ~STS_ENDC;
            timer_mod(a->done, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 13500);
        }
    }
    a->reg[off / 4] = val;
}

static const MemoryRegionOps adc_ops = {
    .read = adc_read,
    .write = adc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

/****************************************************************
 * Reset and the machine
 ****************************************************************/

static void kiln_n32_reset(void *opaque)
{
    g_hash_table_remove_all(regs);
    store_set(RCC_BASE + 0x00, 0x83); /* HSI on */
    gpio_reset();
    u_sr = SR_TXE | SR_TC;
    u_cr1 = u_cr2 = u_cr3 = u_brr = u_dr = 0;
    usart_update();
    timer_del(iwdg_timer);
    iwdg_running = false;
    iwdg_pr = 0;
    iwdg_rlr = 0xfff;
    for (int i = 0; i < 2; i++) {
        timer_del(adcs[i].done);
        memset(adcs[i].reg, 0, sizeof(adcs[i].reg));
    }
    dwt_ctrl = 0;
    dwt_base_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    hotends_advance();
    board_inputs();
    kiln_event(EV_RESET, 0, 0, 0);
}

static void kiln_n32_init(MachineState *machine, int which)
{
    MemoryRegion *sys = get_system_memory();
    board = which;
    Clock *cpuclk = clock_new(OBJECT(machine), "CPUCLK");
    Clock *refclk = clock_new(OBJECT(machine), "REFCLK");
    clock_set_hz(cpuclk, CPU_HZ);
    clock_set_hz(refclk, CPU_HZ / 8);

    memory_region_init_rom(&flash, NULL, "n32.flash", FLASH_SIZE, &error_fatal);
    memory_region_add_subregion(sys, FLASH_BASE, &flash);
    memory_region_init_alias(&flash_alias, NULL, "n32.flash.alias", &flash, 0, FLASH_SIZE);
    memory_region_add_subregion(sys, 0, &flash_alias);
    memory_region_init_ram(&sram, NULL, "n32.sram", SRAM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SRAM_BASE, &sram);
    /* system memory: flash size (KiB) at 0x7e0, the unique ID at 0x7e8 */
    memory_region_init_rom(&sysmem, NULL, "n32.sysmem", SYSMEM_SIZE, &error_fatal);
    memory_region_add_subregion(sys, SYSMEM_BASE, &sysmem);
    uint8_t *sm = memory_region_get_ram_ptr(&sysmem);
    memset(sm, 0xff, SYSMEM_SIZE);
    stw_le_p(sm + 0x7e0, FLASH_SIZE / KiB);
    static const uint8_t uid[12] = { 'K', 'i', 'l', 'n', 'S', 'i', 'm', 0, 0x45, 0x55, 0x32, 0 };
    memcpy(sm + 0x7e8, uid, sizeof(uid));
    sm[0x7e8 + 11] = (uint8_t)which;

    regs = g_hash_table_new(g_direct_hash, g_direct_equal);
    touched = g_hash_table_new(g_direct_hash, g_direct_equal);
    memory_region_init_io(&periph_mr, NULL, &periph_ops, NULL, "n32.periph", PERIPH_SIZE);
    memory_region_add_subregion_overlap(sys, PERIPH_BASE, &periph_mr, -1);
    memory_region_init_io(&rcc_mr, NULL, &rcc_ops, NULL, "n32.rcc", 0x400);
    memory_region_add_subregion_overlap(sys, RCC_BASE, &rcc_mr, 1);
    for (int p = 0; p < NPORTS; p++) {
        memory_region_init_io(&gpio[p].mr, NULL, &gpio_ops, (void *)(uintptr_t)p, "n32.gpio", 0x400);
        memory_region_add_subregion_overlap(sys, GPIO_BASE + 0x400 * p, &gpio[p].mr, 1);
    }
    memory_region_init_io(&usart_mr, NULL, &usart_ops, NULL, "n32.usart1", 0x400);
    memory_region_add_subregion_overlap(sys, USART1_BASE, &usart_mr, 1);
    memory_region_init_io(&iwdg_mr, NULL, &iwdg_ops, NULL, "n32.iwdg", 0x400);
    memory_region_add_subregion_overlap(sys, IWDG_BASE, &iwdg_mr, 1);
    iwdg_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, iwdg_expired, NULL);
    for (int i = 0; i < 2; i++) {
        adcs[i].n = i;
        adcs[i].done = timer_new_ns(QEMU_CLOCK_VIRTUAL, adc_done, &adcs[i]);
        memory_region_init_io(&adcs[i].mr, NULL, &adc_ops, &adcs[i], "n32.adc", 0x400);
        memory_region_add_subregion_overlap(sys, i ? ADC2_BASE : ADC1_BASE, &adcs[i].mr, 1);
    }

    object_initialize_child(OBJECT(machine), "armv7m", &armv7m, TYPE_ARMV7M);
    DeviceState *dev = DEVICE(&armv7m);
    qdev_prop_set_uint32(dev, "num-irq", NUM_IRQ);
    qdev_prop_set_uint8(dev, "num-prio-bits", 4);
    qdev_prop_set_string(dev, "cpu-type", ARM_CPU_TYPE_NAME("cortex-m4"));
    icount_relaxed_io = !getenv("KILN_EXACT_IO");
    qdev_prop_set_uint32(dev, "init-svtor", APP_BASE);
    qdev_prop_set_uint32(dev, "init-nsvtor", APP_BASE);
    qdev_connect_clock_in(dev, "cpuclk", cpuclk);
    qdev_connect_clock_in(dev, "refclk", refclk);
    object_property_set_link(OBJECT(&armv7m), "memory", OBJECT(sys), &error_abort);
    sysbus_realize(SYS_BUS_DEVICE(&armv7m), &error_fatal);
    memory_region_init_io(&dwt_mr, NULL, &dwt_ops, NULL, "n32.dwt", 0x1000);
    memory_region_add_subregion_overlap(&armv7m.container, DWT_BASE, &dwt_mr, 0);

    for (int i = 0; i < HOTENDS; i++) {
        hotends[i].temp = hotends[i].block = AMBIENT_C;
    }
    if (board == BOARD_HEATER) {
        thermal_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, thermal_report, NULL);
        timer_mod(thermal_timer, 100000000);
    }

    static const KilnHostHooks hooks = { .level = gpio_set_input, .analog = analog_set };
    kiln_common_init(&hooks);
    qemu_register_reset(kiln_n32_reset, NULL);
    usart_irq = qdev_get_gpio_in(dev, USART1_IRQ);
    if (KB) {
        /* Kiln OS creator5.cfg: the toolhead board at 460800, the heater
         * board at 230400 */
        kiln_serial_attach(usart_bridge_can_receive, usart_bridge_receive,
                           which == BOARD_EBOARD ? 460800 : 230400);
    } else {
        qemu_chr_fe_init(&usart_chr, serial_hd(0), &error_fatal);
        qemu_chr_fe_set_handlers(&usart_chr, usart_can_receive, usart_receive,
                                 NULL, NULL, NULL, NULL, true);
    }

    /* -kernel: the flash image from 0x08000000 (the application at 0x10000) */
    armv7m_load_kernel(armv7m.cpu, machine->kernel_filename, FLASH_BASE, FLASH_SIZE);
}

static void kiln_heaterboard_init(MachineState *m)
{
    kiln_n32_init(m, BOARD_HEATER);
}

static void kiln_eboard_init(MachineState *m)
{
    kiln_n32_init(m, BOARD_EBOARD);
}

static void kiln_heaterboard_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: Flashforge Creator 5 heater board (N32G455, Cortex-M4F)";
    mc->init = kiln_heaterboard_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-c5-heaterboard", kiln_heaterboard_machine_init)

static void kiln_eboard_machine_init(MachineClass *mc)
{
    static const char * const valid_cpu_types[] = { ARM_CPU_TYPE_NAME("cortex-m4"), NULL };
    mc->desc = "Kiln simulator: Flashforge Creator 5 toolhead board (N32G455, Cortex-M4F)";
    mc->init = kiln_eboard_init;
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 0;
}
DEFINE_MACHINE_ARM("kiln-c5-eboard", kiln_eboard_machine_init)
