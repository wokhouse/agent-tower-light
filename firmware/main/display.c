// Three-band status tower for the ST7789 panel.
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "driver/ledc.h"
#include "driver/spi_master.h"
#include "esp_attr.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_st7789.h"
#include "esp_log.h"

#include "display.h"
#include "font5x7.h"

static const char *TAG = "display";

#define TOWER_W 172
#define TOWER_H 320
#define TOWER_MARGIN 8
#define TOWER_GAP 8
#define TOWER_BAND_H 96
#define TOWER_COUNT_SCALE 9
#define TOWER_COUNT_H (7 * TOWER_COUNT_SCALE)
#define TOWER_COUNT_Y ((TOWER_BAND_H - TOWER_COUNT_H) / 2)
#define TOWER_LENS_W (TOWER_W - 2 * TOWER_MARGIN)
#define TOWER_LENS_EDGE_PCT 74
#define LCD_RAM_W 240
#define LCD_PCLK_HZ (12 * 1000 * 1000)
#define TRANSFER_PIXELS (32 * TOWER_LENS_W)
#define BACKLIGHT_DIM_PCT 20
#define BACKLIGHT_BRIGHT_PCT 50
#define BACKLIGHT_DUTY_STEPS (1u << LEDC_TIMER_10_BIT)

#define RGB565(r, g, b) ((((r) & 0xF8) << 8) | (((g) & 0xFC) << 3) | ((b) >> 3))
#define TOWER_BG RGB565(0, 0, 0)
#define TOWER_RED RGB565(209, 59, 39)
#define TOWER_GREEN RGB565(41, 151, 88)
#define TOWER_BLUE RGB565(61, 136, 197)
#define TOWER_OFF RGB565(67, 70, 74)

static const uint16_t band_on[TOWER_BANDS] = {TOWER_RED, TOWER_GREEN, TOWER_BLUE};
static const uint8_t corner_inset[] = {6, 4, 3, 2, 1, 1};

_Static_assert(2 * TOWER_MARGIN + TOWER_BANDS * TOWER_BAND_H + (TOWER_BANDS - 1) * TOWER_GAP == TOWER_H,
               "tower bands must fit the panel");
_Static_assert(TOWER_COUNT_Y >= sizeof(corner_inset), "count must stay clear of the corners");

static esp_lcd_panel_handle_t s_panel;
static esp_lcd_panel_io_handle_t s_io;
static SemaphoreHandle_t s_lock;
static SemaphoreHandle_t s_transfer_done;
static DMA_ATTR uint16_t s_pixels[TRANSFER_PIXELS];
static uint16_t s_lens[TOWER_BANDS][TOWER_LENS_W];
static bool s_drawn;
static tower_counts_t s_last;

tower_counts_t display_count(const asl_session_t *sessions, int count)
{
    tower_counts_t counts = {0};
    for (int i = 0; i < count; i++) {
        switch (sessions[i].st) {
        case ST_ATTN:
        case ST_ERR:
            counts.band[TOWER_ATTENTION]++;
            break;
        case ST_DONE:
            counts.band[TOWER_DONE]++;
            break;
        case ST_RUN:
            counts.band[TOWER_WORKING]++;
            break;
        case ST_IDLE:
            break;
        }
    }
    return counts;
}

static int band_start(int band)
{
    return TOWER_MARGIN + band * (TOWER_BAND_H + TOWER_GAP);
}

static uint16_t tint_digit(uint16_t band)
{
    // Keep 20% of the band color for a dark digit with no added light.
    unsigned r = ((band >> 11) + 2) / 5;
    unsigned g = (((band >> 5) & 63) + 2) / 5;
    unsigned b = ((band & 31) + 2) / 5;
    return (r << 11) | (g << 5) | b;
}

static void init_lenses(void)
{
    // Cache one curve per color. Each active lens is brightest at its center.
    const int width = TOWER_LENS_W;
    const unsigned range = 100u * width * width;
    for (int x = 0; x < width; x++) {
        int distance = 2 * x + 1 - width;
        unsigned level = range - (100 - TOWER_LENS_EDGE_PCT) * (distance * distance);
        for (int band = 0; band < TOWER_BANDS; band++) {
            uint16_t color = band_on[band];
            unsigned r = ((color >> 11) * level + range / 2) / range;
            unsigned g = (((color >> 5) & 63) * level + range / 2) / range;
            unsigned b = ((color & 31) * level + range / 2) / range;
            s_lens[band][x] = __builtin_bswap16((r << 11) | (g << 5) | b);
        }
    }
}

static int count_width(uint8_t count)
{
    int digits = count < 10 ? 1 : count < 100 ? 2 : 3;
    return (digits * 6 - 1) * TOWER_COUNT_SCALE;
}

static void draw_digit_row(uint16_t *row, int x, int y, const char *label, uint16_t ink)
{
    unsigned mask = 1u << (y / TOWER_COUNT_SCALE);
    for (const char *p = label; *p; p++, x += 6 * TOWER_COUNT_SCALE) {
        const uint8_t *glyph = font5x7[*p - 32];
        for (int col = 0; col < 5; col++) {
            if (glyph[col] & mask) {
                for (int dx = 0; dx < TOWER_COUNT_SCALE; dx++) {
                    row[x + col * TOWER_COUNT_SCALE + dx] = ink;
                }
            }
        }
    }
}

static bool on_pixels_sent(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *event, void *context)
{
    (void)io;
    (void)event;
    BaseType_t woke = pdFALSE;
    xSemaphoreGiveFromISR(context, &woke);
    return woke == pdTRUE;
}

static void transfer_rows(int x, int y, int width, int rows)
{
    ESP_ERROR_CHECK(esp_lcd_panel_draw_bitmap(s_panel, x, y, x + width, y + rows, s_pixels));
    // SPI DMA reads this buffer after draw_bitmap returns.
    xSemaphoreTake(s_transfer_done, portMAX_DELAY);
}

static void clear_panel_ram(void)
{
    // LCD reset does not clear every pixel in controller memory.
    ESP_ERROR_CHECK(esp_lcd_panel_set_gap(s_panel, 0, 0));
    memset(s_pixels, 0, sizeof(s_pixels));
    const int strip = TRANSFER_PIXELS / LCD_RAM_W;
    for (int y = 0; y < TOWER_H; y += strip) {
        transfer_rows(0, y, LCD_RAM_W, TOWER_H - y < strip ? TOWER_H - y : strip);
    }
}

static void push_band(int band, uint8_t count, uint8_t previous)
{
    int x = TOWER_MARGIN;
    int width = TOWER_LENS_W;
    int first_row = 0;
    int end_row = TOWER_BAND_H;
    if (s_drawn && previous && count) {
        // The lens color is unchanged. Cover both counts to erase old digits.
        int text_w = count_width(count > previous ? count : previous);
        x = (TOWER_W - text_w) / 2;
        width = (text_w + 1) & ~1; // Keep each transfer a multiple of four bytes.
        first_row = TOWER_COUNT_Y;
        end_row = first_row + TOWER_COUNT_H;
    }

    char label[4];
    snprintf(label, sizeof(label), "%u", (unsigned)count);
    int text_x = (TOWER_W - count_width(count)) / 2 - x;
    // Use black for zero to keep contrast on a darker band.
    uint16_t ink = count ? __builtin_bswap16(tint_digit(band_on[band])) : TOWER_BG;
    const uint16_t off = __builtin_bswap16(TOWER_OFF);
    const int strip = TRANSFER_PIXELS / width;
    for (int y = first_row; y < end_row; y += strip) {
        int rows = end_row - y < strip ? end_row - y : strip;
        for (int i = 0; i < rows; i++) {
            uint16_t *row = s_pixels + i * width;
            int local_y = y + i;
            int lower_edge = TOWER_BAND_H - 1 - local_y;
            int edge = local_y < lower_edge ? local_y : lower_edge;
            int corner = edge < (int)sizeof(corner_inset) ? corner_inset[edge] : 0;
            memset(row, 0, corner * sizeof(*row));
            memset(row + width - corner, 0, corner * sizeof(*row));
            if (count) {
                memcpy(row + corner, s_lens[band] + x - TOWER_MARGIN + corner,
                       (width - 2 * corner) * sizeof(*row));
            } else {
                for (int col = corner; col < width - corner; col++) {
                    row[col] = off;
                }
            }
            int text_y = local_y - TOWER_COUNT_Y;
            if (text_y >= 0 && text_y < TOWER_COUNT_H) {
                draw_digit_row(row, text_x, text_y, label, ink);
            }
        }
        transfer_rows(x, band_start(band) + y, width, rows);
    }
}

static void send_init_params(void)
{
    // Extra ST7789 registers for the 172x320 panel from Arduino_GFX.
    esp_lcd_panel_io_tx_param(s_io, 0xB2, (uint8_t[]){0x0C, 0x0C, 0x00, 0x33, 0x33}, 5);
    esp_lcd_panel_io_tx_param(s_io, 0xB7, (uint8_t[]){0x35}, 1);
    // Use the Waveshare 1.47-inch demo's LCD common-electrode voltage.
    ESP_ERROR_CHECK(esp_lcd_panel_io_tx_param(s_io, 0xBB, (uint8_t[]){0x1A}, 1));
    esp_lcd_panel_io_tx_param(s_io, 0xC0, (uint8_t[]){0x2C}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC2, (uint8_t[]){0x01}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC3, (uint8_t[]){0x12}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC4, (uint8_t[]){0x20}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xC6, (uint8_t[]){0x0F}, 1);
    esp_lcd_panel_io_tx_param(s_io, 0xD0, (uint8_t[]){0xA4, 0xA1}, 2);
    // Gamma tables from the Waveshare 1.47-inch ESP-IDF demo (Vernon_ST7789T.c).
    ESP_ERROR_CHECK(esp_lcd_panel_io_tx_param(s_io, 0xE0, (uint8_t[]){
        0xD0, 0x0D, 0x14, 0x0D, 0x0D, 0x09, 0x38, 0x44, 0x4E, 0x3A, 0x17, 0x18, 0x2F, 0x30}, 14));
    ESP_ERROR_CHECK(esp_lcd_panel_io_tx_param(s_io, 0xE1, (uint8_t[]){
        0xD0, 0x09, 0x0F, 0x08, 0x07, 0x14, 0x37, 0x44, 0x4D, 0x38, 0x15, 0x16, 0x2C, 0x2E}, 14));
}

static void init_backlight(void)
{
    const ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = LEDC_TIMER_0,
        .freq_hz = 5000,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    ESP_ERROR_CHECK(ledc_timer_config(&timer));
    const ledc_channel_config_t channel = {
        .gpio_num = DISP_LCD_GPIO_BL,
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .channel = LEDC_CHANNEL_0,
        .timer_sel = LEDC_TIMER_0,
        .duty = 0,
    };
    ESP_ERROR_CHECK(ledc_channel_config(&channel));
}

static unsigned target_backlight(tower_counts_t counts)
{
    return (counts.band[TOWER_ATTENTION] || counts.band[TOWER_DONE]) ? BACKLIGHT_BRIGHT_PCT : BACKLIGHT_DIM_PCT;
}

unsigned display_backlight_percent(void)
{
    uint32_t duty = ledc_get_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0);
    return (duty * 100 + BACKLIGHT_DUTY_STEPS / 2) / BACKLIGHT_DUTY_STEPS;
}

void display_init(void)
{
    init_lenses();
    s_lock = xSemaphoreCreateMutex();
    s_transfer_done = xSemaphoreCreateBinary();
    ESP_ERROR_CHECK(s_lock && s_transfer_done ? ESP_OK : ESP_ERR_NO_MEM);

    init_backlight();

    spi_bus_config_t buscfg = {
        .mosi_io_num = DISP_LCD_GPIO_MOSI,
        .miso_io_num = -1,
        .sclk_io_num = DISP_LCD_GPIO_SCLK,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = sizeof(s_pixels),
    };
    ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &buscfg, SPI_DMA_CH_AUTO));

    esp_lcd_panel_io_spi_config_t iocfg = {
        .dc_gpio_num = DISP_LCD_GPIO_DC,
        .cs_gpio_num = DISP_LCD_GPIO_CS,
        .pclk_hz = LCD_PCLK_HZ,
        .spi_mode = 0,
        .trans_queue_depth = 1,
        .on_color_trans_done = on_pixels_sent,
        .user_ctx = s_transfer_done,
        .lcd_cmd_bits = 8,
        .lcd_param_bits = 8,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)SPI2_HOST, &iocfg, &s_io));

    esp_lcd_panel_dev_config_t panelcfg = {
        .reset_gpio_num = DISP_LCD_GPIO_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .data_endian = LCD_RGB_DATA_ENDIAN_BIG,
        .bits_per_pixel = 16,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_st7789(s_io, &panelcfg, &s_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_reset(s_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_init(s_panel));
    send_init_params();
    ESP_ERROR_CHECK(esp_lcd_panel_invert_color(s_panel, true));
    // USB at bottom: reverse both axes from the cable-up mount.
    // LCMCTRL 0x2C already reverses the column direction.
    ESP_ERROR_CHECK(esp_lcd_panel_mirror(s_panel, false, false));
    clear_panel_ram();
    // The visible portrait columns start at controller column 34.
    ESP_ERROR_CHECK(esp_lcd_panel_set_gap(s_panel, 34, 0));
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(s_panel, true));
    ESP_LOGI(TAG, "ST7789 172x320 up (portrait tower, RAM cleared)");
}

void display_render(tower_counts_t counts)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int band = 0; band < TOWER_BANDS; band++) {
        if (!s_drawn || counts.band[band] != s_last.band[band]) {
            push_band(band, counts.band[band], s_last.band[band]);
        }
    }
    unsigned percent = target_backlight(counts);
    if (!s_drawn || percent != target_backlight(s_last)) {
        unsigned duty = (percent * BACKLIGHT_DUTY_STEPS + 50) / 100;
        ESP_ERROR_CHECK(ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty));
        ESP_ERROR_CHECK(ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0));
    }
    s_drawn = true;
    s_last = counts;
    xSemaphoreGive(s_lock);
}
