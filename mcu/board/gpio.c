// Klipper's MCU code in WebAssembly: pins. STM32-style names (PA0-PK15),
// so a printer's own config resolves. Output changes are events with their
// clock, for the host's models (steppers, heaters, fans); inputs and ADC
// readings are what the host sets.
//
// Copyright (C) 2026  Hunter Laux
// This file may be distributed under the terms of the GNU GPLv3 license.

#include <stdint.h>
#include "board/gpio.h" // gpio_out_write
#include "command.h" // DECL_ENUMERATION_RANGE
#include "sched.h" // sched_shutdown
#include "wasm_board.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

#define GPIO(PORT, NUM) (((PORT)-'A') * 16 + (NUM))
#define NPINS (11 * 16)

DECL_ENUMERATION_RANGE("pin", "PA0", GPIO('A', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PB0", GPIO('B', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PC0", GPIO('C', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PD0", GPIO('D', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PE0", GPIO('E', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PF0", GPIO('F', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PG0", GPIO('G', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PH0", GPIO('H', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PI0", GPIO('I', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PJ0", GPIO('J', 0), 16);
DECL_ENUMERATION_RANGE("pin", "PK0", GPIO('K', 0), 16);
DECL_CONSTANT("ADC_MAX", 4095);

static uint8_t out_level[NPINS], in_level[NPINS];
static uint16_t adc_value[NPINS];

// Output events: clock (64 bit), pin, value; the host drains them
#define EVQ 65536
static struct { uint64_t clock; uint16_t pin; uint16_t value; } evq[EVQ];
static uint32_t ev_head, ev_tail, ev_lost;

static void
event(uint8_t pin, uint16_t value)
{
    if (ev_head - ev_tail >= EVQ) {
        ev_lost++;
        return;
    }
    evq[ev_head % EVQ].clock = wasm_clock64();
    evq[ev_head % EVQ].pin = pin;
    evq[ev_head % EVQ].value = value;
    ev_head++;
}

// Copies out up to max events as 4 doubles each: clock, pin, value, 0
EXPORT int
wasm_events(double *out, int max)
{
    int n = 0;
    while (n < max && ev_tail != ev_head) {
        out[4 * n] = (double)evq[ev_tail % EVQ].clock;
        out[4 * n + 1] = evq[ev_tail % EVQ].pin;
        out[4 * n + 2] = evq[ev_tail % EVQ].value;
        out[4 * n + 3] = 0;
        ev_tail++;
        n++;
    }
    return n;
}

EXPORT int wasm_events_lost(void) { return ev_lost; }
EXPORT void wasm_set_input(int pin, int v) { if (pin >= 0 && pin < NPINS) in_level[pin] = !!v; }
EXPORT void wasm_set_adc(int pin, int v) { if (pin >= 0 && pin < NPINS) adc_value[pin] = v; }

struct gpio_out
gpio_out_setup(uint8_t pin, uint8_t val)
{
    if (pin >= NPINS)
        shutdown("Not a valid pin");
    struct gpio_out g = { .pin = pin };
    gpio_out_write(g, val);
    return g;
}
void
gpio_out_reset(struct gpio_out g, uint8_t val)
{
    gpio_out_write(g, val);
}
void
gpio_out_write(struct gpio_out g, uint8_t val)
{
    val = !!val;
    if (out_level[g.pin] != val) {
        out_level[g.pin] = val;
        event(g.pin, val);
    }
}
void
gpio_out_toggle_noirq(struct gpio_out g)
{
    gpio_out_write(g, !out_level[g.pin]);
}
void
gpio_out_toggle(struct gpio_out g)
{
    gpio_out_toggle_noirq(g);
}

struct gpio_in
gpio_in_setup(uint8_t pin, int8_t pull_up)
{
    if (pin >= NPINS)
        shutdown("Not a valid pin");
    (void)pull_up;
    return (struct gpio_in){ .pin = pin };
}
void gpio_in_reset(struct gpio_in g, int8_t pull_up) { (void)g; (void)pull_up; }
uint8_t gpio_in_read(struct gpio_in g) { return in_level[g.pin]; }

// Hardware PWM: one event per duty change (0-255)
struct gpio_pwm
gpio_pwm_setup(uint8_t pin, uint32_t cycle_time, uint8_t val)
{
    (void)cycle_time;
    if (pin >= NPINS)
        shutdown("Not a valid pin");
    struct gpio_pwm g = { .pin = pin };
    gpio_pwm_write(g, val);
    return g;
}
void
gpio_pwm_write(struct gpio_pwm g, uint8_t val)
{
    event(g.pin, 0x100 | val);
}

struct gpio_adc
gpio_adc_setup(uint8_t pin)
{
    if (pin >= NPINS)
        shutdown("Not a valid pin");
    return (struct gpio_adc){ .pin = pin };
}
uint32_t gpio_adc_sample(struct gpio_adc g) { (void)g; return 0; }
uint16_t gpio_adc_read(struct gpio_adc g) { return adc_value[g.pin]; }
void gpio_adc_cancel_sample(struct gpio_adc g) { (void)g; }

struct spi_config
spi_setup(uint32_t bus, uint8_t mode, uint32_t rate)
{
    (void)bus; (void)mode; (void)rate;
    return (struct spi_config){ };
}
void spi_prepare(struct spi_config config) { (void)config; }
void
spi_transfer(struct spi_config config, uint8_t receive_data, uint8_t len, uint8_t *data)
{
    (void)config;
    if (receive_data)
        for (int i = 0; i < len; i++)
            data[i] = 0;
}
