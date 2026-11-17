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
#include "esp_timer.h"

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

// Color code by state (user spec): white = idle/finished, blue = running,
// green = needs attention, red = error. The framebuffer stays 1 bit; the
// colour lives per pixel-ROW (s_rowcolor), since every text row and the icon
// occupy a single-colour band.
enum {
    COL_BG = 0,
    COL_WHITE,
    COL_BLUE,
    COL_GREEN,
    COL_RED,
};
static const uint16_t s_palette[] = {
    [COL_BG]    = 0x0000,
    [COL_WHITE] = (0xEB << 8) | (0xEB << 3) | 0xEB, // rgb565(235,235,235)
    [COL_BLUE]  = (0x00 << 8) | (0x8C << 3) | 0xFF, // rgb565(0,140,255)
    [COL_GREEN] = (0x00 << 8) | (0xE6 << 3) | 0x6E, // rgb565(0,230,110)
    [COL_RED]   = (0xFF << 8) | (0x3C << 3) | 0x28, // rgb565(255,60,40)
};
static uint8_t s_rowcolor[DISP_H];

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

static void blit_glyph(int x, int y, char c, int scale)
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

static void draw_text(int x, int y, const char *s, int scale)
{
    int cx = x;
    while (*s) {
        // paint the cell background first so text overwrites cleanly
        for (int sy = 0; sy < 7 * scale; sy++) {
            for (int sx = 0; sx < 6 * scale; sx++) {
                fb_set(cx + sx, y + sy, false);
            }
        }
        blit_glyph(cx, y, *s++, scale);
        cx += 6 * scale;
        if (cx > DISP_W - 6 * scale) {
            break;
        }
    }
}

// ---------------------------------------------------------------- push to LCD

// The framebuffer bit order matches the SPI stream, so each 172-row pass sends
// one row of pixels straight out of one framebuffer row.
static void push_fb(void)
{
    uint16_t row[DISP_W];
    for (int y = 0; y < DISP_H; y++) {
        uint16_t fg = s_palette[s_rowcolor[y]];
        for (int i = 0; i < FB_COLS; i++) {
            uint8_t bits = s_fb[y][i];
            for (int b = 0; b < 8; b++) {
                row[i * 8 + b] = (bits >> b) & 1 ? fg : s_palette[COL_BG];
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

// One status board: a line per agent session, sorted by the caller so
// finished sessions float to the top. Top-right lightbulb glyph: solid when
// the bulb is linked, crossed out when it is not. No other chrome.

static const char *BULB_GLYPH[] = {
    "..#####..",
    ".#.....#.",
    "#.......#",
    "#.......#",
    "#.......#",
    ".#.....#.",
    "..#####..",
    "...#.#...",
    "...###...",
    "....#....",
};
#define BULB_W 9
#define BULB_H 10
#define ICON_SCALE 2
#define ICON_X (DISP_W - BULB_W * ICON_SCALE - 6)
#define ICON_Y 1
// Icon region incl. the cross-out overhang; kept clear of the first list row.
#define ICON_RX (ICON_X - 4)
#define ICON_RY 0
#define ICON_RW (BULB_W * ICON_SCALE + 8)
#define ICON_RH 27

// Font is 2x the built-in 5x7 (10x14 cells, 12 px advance): readable at arm's
// length on the 1.47" panel. Eight rows fit under the icon.
#define TEXT_SCALE 2
#define ROW_Y0 28
#define ROW_STEP 18

static esp_timer_handle_t s_blink_timer;
static bool               s_icon_visible = true;

static void draw_bulb(int x, int y, bool linked)
{
    for (int r = 0; r < BULB_H; r++) {
        for (int c = 0; c < BULB_W; c++) {
            if (BULB_GLYPH[r][c] == '#') {
                for (int sy = 0; sy < ICON_SCALE; sy++) {
                    for (int sx = 0; sx < ICON_SCALE; sx++) {
                        fb_set(x + c * ICON_SCALE + sx, y + r * ICON_SCALE + sy, true);
                    }
                }
            }
        }
    }
    if (!linked) { // cross it out: a diagonal across the bulb
        for (int i = -1; i <= BULB_W + 1; i++) {
            int px = x + i * ICON_SCALE;
            int py = y + (BULB_H + 1 - i) * ICON_SCALE;
            for (int sy = 0; sy < ICON_SCALE; sy++) {
                for (int sx = 0; sx < ICON_SCALE; sx++) {
                    fb_set(px + sx, py + sy, true);
                }
            }
        }
    }
}

// Push only a rectangle of the framebuffer (used for the blinking icon).
static void push_region(int x, int y, int w, int h)
{
    uint16_t row[DISP_W];
    for (int yy = 0; yy < h; yy++) {
        int py = y + yy;
        if (py < 0 || py >= DISP_H) {
            continue;
        }
        uint16_t fg = s_palette[s_rowcolor[py]];
        for (int i = 0; i < w; i++) {
            int px = x + i;
            bool on = px >= 0 && px < DISP_W && (s_fb[py][px >> 3] & (uint8_t)(1u << (px & 7)));
            row[i] = on ? fg : s_palette[COL_BG];
        }
        esp_lcd_panel_draw_bitmap(s_panel, x, py, x + w, py + 1, row);
    }
}

// Toggle the lightbulb glyph while no bulb is linked. Only its own region is
// redrawn: the session list stays painted underneath.
static void blink_cb(void *arg)
{
    (void)arg;
    if (!s_panel) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_icon_visible = !s_icon_visible;
    for (int y = ICON_RY; y < ICON_RY + ICON_RH; y++) {
        for (int x = ICON_RX; x < ICON_RX + ICON_RW; x++) {
            fb_set(x, y, false);
        }
    }
    if (s_icon_visible) {
        draw_bulb(ICON_X, ICON_Y, false); // never linked while blinking
    }
    push_region(ICON_RX, ICON_RY, ICON_RW, ICON_RH);
    xSemaphoreGive(s_lock);
}

// ---------------- live markers: spinner for running, blink for needs-you ----
// One 300 ms tick redraws only the marker cell (12x14 px) of animated rows.
// The row colour bands were set by display_render and stay valid.
static const asl_session_t *s_anim_sessions;
static int                  s_anim_count;
static esp_timer_handle_t   s_anim_timer;
static uint8_t              s_anim_frame;

static const char SPIN_CH[] = "|/-\\";

static void anim_cb(void *arg)
{
    (void)arg;
    if (!s_panel || !s_anim_sessions) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_anim_frame++;
    int y = ROW_Y0;
    for (int i = 0; i < s_anim_count && y + 7 * TEXT_SCALE <= DISP_H; i++, y += ROW_STEP) {
        char m = 0;
        if (s_anim_sessions[i].st == ST_RUN) {
            m = SPIN_CH[s_anim_frame & 3u];                      // one turn / 1.2 s
        } else if (s_anim_sessions[i].st == ST_ATTN) {
            m = ((s_anim_frame >> 1) & 1u) ? '!' : ' ';          // 0.6 s on/off
        } else {
            continue;
        }
        char cell[2] = { m, '\0' };
        draw_text(6, y, cell, TEXT_SCALE);
        push_region(6, y, 6 * TEXT_SCALE, 7 * TEXT_SCALE);
    }
    xSemaphoreGive(s_lock);
}

static uint8_t state_color(agent_state_t st)
{
    switch (st) {
    case ST_RUN:  return COL_BLUE;
    case ST_ATTN: return COL_GREEN;
    case ST_ERR:  return COL_RED;
    default:      return COL_WHITE; // idle and finished read as neutral
    }
}

void display_render(const asl_session_t *sessions, int count,
                    bool bulb_found, bool pairing_open,
                    uint32_t tokens_24h, uint16_t rate_x10)
{
    (void)pairing_open; // the lightbulb glyph is the only indicator by design
    if (!s_panel) {
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);

    fb_clear(false);
    memset(s_rowcolor, COL_BG, sizeof(s_rowcolor));
    for (int y = ICON_RY; y < ICON_RY + ICON_RH; y++) {
        s_rowcolor[y] = COL_WHITE;
    }
    draw_bulb(ICON_X, ICON_Y, bulb_found);

    // Header row (top-left, 1x font): all-session tokens for the last 24 h
    // and the current tokens/s. Values come from the daemon via USAGE.
    {
        char tok[12], hdr[40];
        if (tokens_24h >= 1000000u) snprintf(tok, sizeof tok, "%.1fM", tokens_24h / 1000000.0);
        else if (tokens_24h >= 1000u) snprintf(tok, sizeof tok, "%uK", (unsigned)(tokens_24h / 1000u));
        else snprintf(tok, sizeof tok, "%u", (unsigned)tokens_24h);
        if (tokens_24h == 0u && rate_x10 == 0u) {
            snprintf(hdr, sizeof hdr, "tokens --");
        } else {
            snprintf(hdr, sizeof hdr, "24h %s tok  %u t/s", tok, (unsigned)(rate_x10 / 10u));
        }
        draw_text(6, 1, hdr, 1);
    }

    s_anim_sessions = sessions; // stable storage owned by the caller (globals)
    s_anim_count    = count;
    if (s_anim_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = anim_cb, .name = "anim" };
        if (esp_timer_create(&args, &s_anim_timer) == ESP_OK) {
            esp_timer_start_periodic(s_anim_timer, 300 * 1000);
        } else {
            s_anim_timer = NULL; // static markers still render; only motion is lost
        }
    }

    int y = ROW_Y0;
    for (int i = 0; i < count && i < ASL_MAX_SESSIONS && y + 7 * TEXT_SCALE <= DISP_H; i++) {
        char row[64];
        char marker = sessions[i].st == ST_DONE      ? '+'
                      : sessions[i].st == ST_ATTN     ? '!'
                      : sessions[i].st == ST_ERR      ? 'x'
                      : sessions[i].st == ST_IDLE     ? '.'
                                                      : '>';
        snprintf(row, sizeof(row), "%c %s", marker,
                 sessions[i].title[0] ? sessions[i].title : sessions[i].id);
        uint8_t col = state_color(sessions[i].st);
        for (int yy = y; yy < y + 7 * TEXT_SCALE && yy < DISP_H; yy++) {
            s_rowcolor[yy] = col;
        }
        draw_text(6, y, row, TEXT_SCALE);
        y += ROW_STEP;
    }

    push_fb();

    // No bulb linked: blink the icon while the network is open / discovery
    // retries — that is the pairing indicator now. Only the icon region is
    // re-pushed, not the whole screen.
    s_icon_visible = true;
    if (!bulb_found) {
        if (s_blink_timer == NULL) {
            const esp_timer_create_args_t args = { .callback = blink_cb, .name = "blink" };
            if (esp_timer_create(&args, &s_blink_timer) != ESP_OK) {
                s_blink_timer = NULL;
            }
        }
        if (s_blink_timer != NULL) {
            esp_timer_stop(s_blink_timer); /* ignore NOT_RUNNING */
            esp_timer_start_periodic(s_blink_timer, 800 * 1000);
        }
    } else if (s_blink_timer != NULL) {
        esp_timer_stop(s_blink_timer);
    }

    xSemaphoreGive(s_lock);
}
