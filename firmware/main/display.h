// Status screen for the Waveshare ESP32-C6-LCD-1.47 (ST7789V3, 172x320).
// Landscape 320x172. A 320x172 framebuffer lives in RAM as 1bpp, column-major
// (8 vertical pixels per byte, LSB = upper row), so one row is 40 bytes and a
// full push is 220 rows x 640 bytes.
//
// Pin map from the Waveshare schematic / community demos for this board:
//   SCLK=7 MOSI=6 CS=14 DC=15 RST=21 BL=22  (RGB LED = GPIO8, pass 3)
// Native 4-wire SPI with a DC pin; 8-bit transfers.
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "agent_status_light.h"

#define DISP_LCD_GPIO_SCLK 7
#define DISP_LCD_GPIO_MOSI 6
#define DISP_LCD_GPIO_CS   14
#define DISP_LCD_GPIO_DC   15
#define DISP_LCD_GPIO_RST  21
#define DISP_LCD_GPIO_BL   22
#define DISP_RGB_GPIO      8

void display_init(void);

// Redraw the session board: one line per session (error, needs-you, running,
// finished, idle), a lightbulb icon crossed out when the bulb is not linked,
// and a header row with all-session token totals. `sessions` must already be
// in display order (the firmware keeps it sorted). tokens_24h / rate_x10
// (tokens/s x 10) fill the header; 0/0 renders a placeholder.
// Safe to call from any task (internally locked).
void display_render(const asl_session_t *sessions, int count,
                    bool bulb_found, bool pairing_open,
                    uint32_t tokens_24h, uint16_t rate_x10);
