#pragma once
#include <stdint.h>
#ifdef __SDCC
#define XM __xdata
#else
#define XM
#endif
extern XM uint8_t frame[12]; /* GRBW, bottom first */
extern uint8_t dirty;
void clear_state(void);
void feed(uint8_t c);
void tick(void); /* 10 ms */
void break_stream(uint8_t pending, uint8_t ends_line);
void sound_mode(uint8_t enabled);
void sound_stop(void);
void sound_pulse(uint8_t attention);
void sound_play(uint16_t hz, uint16_t ms);
