// ST7789 status screen. See display.h for the pin map and framebuffer format.
// Direct push, no LVGL: redraw happens only on state/bulb/pairing changes, so
// a 640-byte-per-row synchronous push is fine.
#include <string.h>
#include <stdio.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_st7789.h"
#include "esp_log.h"

#include "display.h"
#include "font5x7.h"

static const char *TAG = "display";

#define DISP_W 320               // landscape long edge
#define DISP_H 172               // landscape short edge
#define FB_COLS (DISP_W / 8)     // bytes per framebuffer row

static uint8_t s_fb[DISP_H][FB_COLS];
static esp_lcd_panel_handle_t s_panel;
static esp_lcd_panel_io_handle_t s_io;
static SemaphoreHandle_t s_lock;
static uint16_t s_fg_color, s_bg_color;   // current palette, used by push_fb

static inline uint16_t rgb565(uint8_t r, uint8_t g, uint8_t b)
{
    return ((uint16_t)r & 0xF8) << 8 | ((uint16_t)g & 0xFC) << 3 | ((uint16_t)b >> 3);
}

// ---------------------------------------------------------------- framebuffer

static inline void fb_set(int x, int y, bool on)
{
    if (x < 0 || x >= DISP_W || y < 0 || y >= DISP_H) {
        return;
    }
    if (on) {
        s_fb[y][x >> 3] |= (uint8_t)(1u << (x & 7));
    } else {
        s_fb[y][x >> 3] &= (uint8_t)~(1u << (x & 7));
    }
}

static void fb_clear(bool on)
{
    memset(s_fb, on ? 0xFF : 0x00, sizeof(s_fb));
}

static void blit_glyph(int x, int y, char c, int scale, uint16_t fg, uint16_t bg)
{
    if (c < 32 || c > 126) {
        c = '?';
    }
    const uint8_t *glyph = font5x7[c - 32];
    for (int col = 0; col < 5; col++) {
        for (int row = 0; row < 7; row++) {
            bool on = (glyph[col] >> row) & 1;
            for (int sx = 0; sx < scale; sx++) {
                for (int sy = 0; sy < scale; sy++) {
                    fb_set(x + col * scale + sx, y + row * scale + sy, on);
                }
            }
        }
    }
}

static void draw_text(int x, int y, const char *s, int scale, uint16_t fg, uint16_t bg)
{
    int cx = x;
    while (*s) {
        // paint the cell background first so text overwrites cleanly
        for (int sy = 0; sy < 7 * scale; sy++) {
            for (int sx = 0; sx < 6 * scale; sx++) {
                fb_set(cx + sx, y + sy, false);
            }
        }
        blit_glyph(cx, y, *s++, scale, fg, bg);
        cx += 6 * scale;
        if (cx > DISP_W - 6 * scale) {
            break;
        }
    }
}

static void draw_text_centered(int y, const char *s, int scale, uint16_t fg, uint16_t bg)
{
    int w = (int)strlen(s) * 6 * scale - scale;
    draw_text((DISP_W - w) / 2, y, s, scale, fg, bg);
}

// ---------------------------------------------------------------- push to LCD

// The framebuffer bit order matches the SPI stream, so each 172-row pass sends
// one row of pixels straight out of one framebuffer row.
static void push_fb(void)
{
    uint16_t row[DISP_W];
    for (int y = 0; y < DISP_H; y++) {
        for (int i = 0; i < FB_COLS; i++) {
            uint8_t bits = s_fb[y][i];
            for (int b = 0; b < 8; b++) {
                row[i * 8 + b] = (bits >> b) & 1 ? s_fg_color : s_bg_color;
            }
        }
        esp_lcd_panel_draw_bitmap(s_panel, 0, y, DISP_W, y + 1, row);
    }
}

// ---------------------------------------------------------------- init

static void send_init_params(void)
{
    // Extra ST7789 register set for the 172x320 1.47" module (from the
    // Arduino_GFX init table for this exact panel). Duplicated power/gamma
    // settings are harmless: later writes win.
    esp_lcd_panel_io_tx_param(s_io, 0xB2, (uint8_t[]){0x0C, 0x0C, 0x00, 0x33, 0x33}, 5);
    esp_lcd_panel_io_tx_param(s_io, 0xB7, (uint8_t[]){0x35}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xBB, (uint8_t[]){0x1F}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC0, (uint8_t[]){0x2C}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC2, (uint8_t[]){0x01}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC3, (uint8_t[]){0x12}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC4, (uint8_t[]){0x20}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC6, (uint8_t[]){0x0F}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xD0, (uint8_t[]){0xA4, 0xA1}, 2);
    esp_lcd_panel_io_tx_param(s_io, 0xE0, (uint8_t[]){0xD0, 0x00, 0x02, 0x07, 0x0A, 0x28, 0x32,
                                                      0x44, 0x46, 0x4E, 0x1F, 0x12, 0x27, 0x31}, 14);
    esp_lcd_panel_io_tx_param(s_io, 0xE1, (uint8_t[]){0xD0, 0x00, 0x02, 0x07, 0x03, 0x28, 0x33,
                                                      0x47, 0x12, 0x17, 0x15, 0x44, 0x04, 0x10}, 14);
}

void display_init(void)
{
    s_lock = xSemaphoreCreateMutex();

    // Backlight: plain on. (PWM dimming is a pass-3 nicety.)
    gpio_reset_pin((gpio_num_t)DISP_LCD_GPIO_BL);
    gpio_set_direction((gpio_num_t)DISP_LCD_GPIO_BL, GPIO_MODE_OUTPUT);
    gpio_set_level((gpio_num_t)DISP_LCD_GPIO_BL, 1);

    spi_bus_config_t buscfg = {
        .mosi_io_num = DISP_LCD_GPIO_MOSI,
        .miso_io_num = -1,
        .sclk_io_num = DISP_LCD_GPIO_SCLK,
        .max_transfer_sz = DISP_W * 8 * sizeof(uint16_t),
    };
    ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &buscfg, SPI_DMA_CH_AUTO));

    esp_lcd_panel_io_spi_config_t iocfg = {
        .dc_gpio_num = DISP_LCD_GPIO_DC,
        .cs_gpio_num = DISP_LCD_GPIO_CS,
        .pclk_hz = 40 * 1000 * 1000,
        .spi_mode = 0,
        .trans_queue_depth = 4,
        .lcd_cmd_bits = 8,
        .lcd_param_bits = 8,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)SPI2_HOST, &iocfg, &s_io));

    esp_lcd_panel_dev_config_t panelcfg = {
        .reset_gpio_num = DISP_LCD_GPIO_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_BGR,
        .bits_per_pixel = 16,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_st7789(s_io, &panelcfg, &s_panel));

    ESP_ERROR_CHECK(esp_lcd_panel_reset(s_panel));
    send_init_params();
    ESP_ERROR_CHECK(esp_lcd_panel_init(s_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_invert_color(s_panel, true));
    // Landscape: swap the native 172x320 portrait. Orientation is adjustable
    // on the bench Thursday if the axes mirror wrong.
    ESP_ERROR_CHECK(esp_lcd_panel_swap_xy(s_panel, true));
    ESP_ERROR_CHECK(esp_lcd_panel_mirror(s_panel, true, false));
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(s_panel, true));

    ESP_LOGI(TAG, "ST7789 172x320 up (landscape %dx%d)", DISP_W, DISP_H);
}

// ---------------------------------------------------------------- screen

static const char *state_title(agent_state_t s)
{
    switch (s) {
    case ST_RUN:  return "RUNNING";
    case ST_DONE: return "DONE";
    case ST_ATTN: return "NEEDS YOU";
    case ST_IDLE:
    default:         return "IDLE";
    }
}

static void palette(agent_state_t s, uint16_t *fg, uint16_t *bg)
{
    switch (s) {
    case ST_RUN:  *fg = rgb565(0, 255, 255);   *bg = rgb565(0, 20, 26);   break;
    case ST_DONE: *fg = rgb565(0, 255, 120);   *bg = rgb565(0, 18, 0);    break;
    case ST_ATTN: *fg = rgb565(255, 60, 40);   *bg = rgb565(30, 0, 0);    break;
    case ST_IDLE:
    default:         *fg = rgb565(120, 120, 120); *bg = rgb565(0, 0, 0);     break;
    }
}

void display_render(agent_state_t state, const char *detail,
                    bool bulb_found, bool pairing_open)
{
    if (!s_panel) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);

    palette(state, &s_fg_color, &s_bg_color);
    fb_clear(false);

    draw_text_centered(10, state_title(state), 3, s_fg_color, s_bg_color);

    if (detail && *detail) {
        draw_text_centered(50, detail, 2, s_fg_color, s_bg_color);
    }

    char footer[64];
    snprintf(footer, sizeof(footer), "bulb %s   join %s",
             bulb_found ? "linked" : "none", pairing_open ? "open" : "closed");
    draw_text(8, DISP_H - 18, footer, 1, s_fg_color, s_bg_color);

    push_fb();
    xSemaphoreGive(s_lock);
}
