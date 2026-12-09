#ifndef __WASM_BOARD_H
#define __WASM_BOARD_H
#include <stdint.h>
uint64_t wasm_clock64(void);
void wasm_serial_poll(void);
int wasm_serial_pending(void);
#endif
