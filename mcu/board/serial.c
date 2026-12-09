// Klipper's MCU code in WebAssembly: the serial port, as byte queues the
// host fills and drains.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <stdint.h>
#include "board/serial_irq.h" // serial_get_tx_byte
#include "sched.h" // DECL_INIT
#include "wasm_board.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

#define QSIZE 8192
static uint8_t rxq[QSIZE], txq[QSIZE];
static uint32_t rx_head, rx_tail, tx_head, tx_tail;

void
serial_init(void)
{
}
DECL_INIT(serial_init);

void *
console_receive_buffer(void)
{
    return 0;
}

// Host to MCU: returns how many bytes fit
EXPORT int
wasm_rx(const uint8_t *data, int len)
{
    int i;
    for (i = 0; i < len && rx_head - rx_tail < QSIZE; i++)
        rxq[rx_head++ % QSIZE] = data[i];
    return i;
}

int
wasm_serial_pending(void)
{
    return rx_head != rx_tail;
}

void
wasm_serial_poll(void)
{
    while (rx_tail != rx_head)
        serial_rx_byte(rxq[rx_tail++ % QSIZE]);
}

// MCU to host: copies out up to max bytes
EXPORT int
wasm_tx(uint8_t *out, int max)
{
    int n = 0;
    while (n < max && tx_tail != tx_head)
        out[n++] = txq[tx_tail++ % QSIZE];
    return n;
}

void
serial_enable_tx_irq(void)
{
    uint8_t data;
    while (tx_head - tx_tail < QSIZE && !serial_get_tx_byte(&data))
        txq[tx_head++ % QSIZE] = data;
}
