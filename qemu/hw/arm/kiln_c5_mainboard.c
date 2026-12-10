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
#define NUM_IRQ         160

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
        /* IRC32KSTB (1) follows IRC32KEN (0) */
        v |= (v & 1u) << 1;
        break;
    }
    return v;
}

static void rcu_write(void *opaque, hwaddr off, uint64_t val, unsigned size)
{
    store_set(RCU_BASE + off, val);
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

static const MemoryRegionOps usart_ops = {
    .read = usart_read,
    .write = usart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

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
