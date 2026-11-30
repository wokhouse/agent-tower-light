// ST7789 status tower for the Waveshare ESP32-C6-LCD-1.47.
#pragma once

#include <stdint.h>
#include "agent_status_light.h"

#define DISP_LCD_GPIO_SCLK 7
#define DISP_LCD_GPIO_MOSI 6
#define DISP_LCD_GPIO_CS   14
#define DISP_LCD_GPIO_DC   15
#define DISP_LCD_GPIO_RST  21
#define DISP_LCD_GPIO_BL   22

// Band order, from top to bottom.
enum { TOWER_ATTENTION, TOWER_DONE, TOWER_WORKING, TOWER_BANDS };
typedef struct {
    uint8_t band[TOWER_BANDS];
} tower_counts_t;

void display_init(void);
tower_counts_t display_count(const asl_session_t *sessions, int count);
void display_render(tower_counts_t counts);
unsigned display_backlight_percent(void);
