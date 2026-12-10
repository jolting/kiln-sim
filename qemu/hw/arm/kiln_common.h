/*
 * Kiln simulator: what every Kiln board machine shares. The host channel
 * (events out, input levels in), the browser bridge (rings in wasm memory
 * the page reads), the emulated clock for the host (a page native klippy
 * reads, the real-time pace, lockstep with a host on this clock) and the
 * board's serial link over the bridge.
 *
 * Copyright (C) 2026  Hunter Laux
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_KILN_COMMON_H
#define HW_ARM_KILN_COMMON_H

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
#define KB_IN_COUNT 1024
#define KB_FREE_RUN 1u   /* no real-time cap */
#define KB_LOCKSTEP 2u   /* the host drives the clock */
#define KB_ATTENTION 4u  /* lockstep: the host has work, park now */
#define KB_PROFILE 8u    /* sample the core's PC into the events (EV_PC) */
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
    /*
     * Version 2: the host's inputs (IN_GPIO_LEVEL, analog 0x82 records),
     * applied at the board's next serial poll or lockstep resume; and the
     * main board's motor angles (rad), for the host's model of the
     * printer (switches, probe), without reading the event ring
     */
    uint32_t in_head, in_tail;    /* page writes head, machine tail */
    double motor_angle[4];        /* machine writes */
    KilnRecord in[KB_IN_COUNT];
} KilnBridge;

/* The browser bridge (Emscripten), NULL natively */
extern KilnBridge *kiln_kb;
#define KB kiln_kb

enum {
    EV_GPIO_LEVEL = 1,  /* unit port, index pin, value level */
    EV_GPIO_MODE = 2,   /* unit port, index pin, value mode (0-3) */
    EV_TIMER_REG = 3,   /* unit timer, index register offset, value */
    EV_RESET = 4,       /* value: RCU_RSTSCK flags after the reset */
    EV_PC = 9,          /* KB_PROFILE: value the PC, index the IPSR */
    IN_GPIO_LEVEL = 0x81, /* unit port, index pin, value level */
    IN_RESET = 0x83,      /* reset the board (its NRST) */
};

void kiln_event(uint8_t type, uint8_t unit, uint16_t index, uint32_t value);

/* The main board's motor angles for the host (rad) */
void kiln_publish_angle(int motor, double rad);

/* A machine's handlers for the host's inputs */
typedef struct {
    void (*level)(int port, int pin, int level);        /* IN_GPIO_LEVEL */
    void (*analog)(int port, int pin, uint32_t level);  /* 0x82 */
} KilnHostHooks;

/*
 * Set up the host channel (chardev "kiln"), the clock page (KILN_VCLOCK)
 * or the bridge's clock, pacing and lockstep. Call once the core exists.
 */
void kiln_common_init(const KilnHostHooks *hooks);

/*
 * The board's serial link over the bridge (browser): its bytes out
 * (kiln_serial_tx returns false natively: the machine uses its chardev),
 * the page's bytes in through the machine's receiver.
 */
bool kiln_serial_tx(uint8_t ch);
void kiln_serial_attach(int (*can_receive)(void), void (*receive)(uint8_t ch),
                        uint32_t baud);

#endif
