/* SPDX-License-Identifier: GPL-3.0-or-later */
// struct can_frame for klippy's chelper under Emscripten (its CAN bus
// path is compiled, never used: the board is on a UART)
#ifndef KILN_LINUX_CAN_H
#define KILN_LINUX_CAN_H
#include <stdint.h>
#define CAN_MAX_DLEN 8
struct can_frame {
    uint32_t can_id;
    uint8_t can_dlc, __pad, __res0, __res1;
    uint8_t data[CAN_MAX_DLEN] __attribute__((aligned(8)));
};
#endif
