// Run the firmware renderer against a memory-backed LCD.
#undef NDEBUG
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define DMA_ATTR _Alignas(4)
#define ESP_ERROR_CHECK(expr) assert((expr) == 0)
#define ESP_LOGI(tag, ...) (void)(tag)
#define pdFALSE 0
#define pdTRUE 1
#define portMAX_DELAY 0
#define ESP_OK 0
#define ESP_ERR_NO_MEM 1
#define LEDC_TIMER_10_BIT 10
#define LEDC_LOW_SPEED_MODE 0
#define LEDC_TIMER_0 0
#define LEDC_CHANNEL_0 0
#define LEDC_AUTO_CLK 0
#define SPI2_HOST 0
#define SPI_DMA_CH_AUTO 0
#define LCD_RGB_ELEMENT_ORDER_RGB 0
#define LCD_RGB_DATA_ENDIAN_BIG 0

typedef int BaseType_t;
typedef int *SemaphoreHandle_t;
typedef void *esp_lcd_panel_io_handle_t;
typedef void *esp_lcd_panel_handle_t;
typedef int esp_lcd_panel_io_event_data_t;
typedef int esp_lcd_spi_bus_handle_t;
typedef struct { int speed_mode, duty_resolution, timer_num, freq_hz, clk_cfg; } ledc_timer_config_t;
typedef struct { int gpio_num, speed_mode, channel, timer_sel, duty; } ledc_channel_config_t;
typedef struct { int mosi_io_num, miso_io_num, sclk_io_num, quadwp_io_num, quadhd_io_num, max_transfer_sz; } spi_bus_config_t;
typedef struct {
    int dc_gpio_num, cs_gpio_num, pclk_hz, spi_mode, trans_queue_depth, lcd_cmd_bits, lcd_param_bits;
    bool (*on_color_trans_done)(esp_lcd_panel_io_handle_t, esp_lcd_panel_io_event_data_t *, void *);
    void *user_ctx;
} esp_lcd_panel_io_spi_config_t;
typedef struct { int reset_gpio_num, rgb_ele_order, data_endian, bits_per_pixel; } esp_lcd_panel_dev_config_t;

static uint16_t panel_ram[320][240];
static unsigned pixel_bytes, writes, host_duty;
static int gap_x, gap_y, max_transfer;
static int mutex = 1, transfer_done;
static esp_lcd_panel_io_spi_config_t panel_io;

#define xSemaphoreCreateMutex() (&mutex)
#define xSemaphoreCreateBinary() (&transfer_done)
#define xSemaphoreTake(sem, timeout) assert((*(sem))-- == 1)
#define xSemaphoreGive(sem) assert((*(sem))++ == 0)
#define xSemaphoreGiveFromISR(sem, woke) xSemaphoreGive((int *)(sem))
#define ledc_timer_config(...) 0
#define ledc_channel_config(...) 0
#define ledc_set_duty(mode, ch, d) (host_duty = (d), 0)
#define ledc_update_duty(...) 0
#define ledc_get_duty(...) host_duty
#define spi_bus_initialize(host, config, dma) (max_transfer = (config)->max_transfer_sz, 0)
#define esp_lcd_new_panel_io_spi(bus, config, io) (panel_io = *(config), 0)
#define esp_lcd_new_panel_st7789(...) 0
#define esp_lcd_panel_reset(...) 0
#define esp_lcd_panel_init(...) 0
#define esp_lcd_panel_invert_color(...) 0
#define esp_lcd_panel_mirror(...) 0
#define esp_lcd_panel_disp_on_off(...) 0
#define esp_lcd_panel_io_tx_param(io, ...) ((void)(io), 0)
#define esp_lcd_panel_set_gap(panel, x, y) (gap_x = (x), gap_y = (y), 0)

static int esp_lcd_panel_draw_bitmap(esp_lcd_panel_handle_t panel, int x0, int y0, int x1, int y1,
                                     const uint16_t *pixels)
{
    (void)panel;
    int stride = x1 - x0;
    unsigned bytes = stride * (y1 - y0) * sizeof(*pixels);
    assert(stride > 0 && y1 > y0 && x0 + gap_x >= 0 && y0 + gap_y >= 0);
    assert(x1 + gap_x <= 240 && y1 + gap_y <= 320);
    assert(bytes <= (unsigned)max_transfer && bytes % 4 == 0);
    for (int y = y0; y < y1; y++, pixels += stride) {
        memcpy(&panel_ram[y + gap_y][x0 + gap_x], pixels, stride * sizeof(*pixels));
    }
    pixel_bytes += bytes;
    writes++;
    panel_io.on_color_trans_done(NULL, NULL, panel_io.user_ctx);
    return 0;
}

#include "display.c"

int main(int argc, char **argv)
{
    assert(argc >= 4 && (argc - 1) % TOWER_BANDS == 0);
    memset(panel_ram, 0xff, sizeof(panel_ram));
    display_init();
    for (int i = 0; i < 320; i++) {
        for (int j = 0; j < 240; j++) {
            assert(panel_ram[i][j] == 0);
        }
    }
    for (int i = 1; i < argc; i += TOWER_BANDS) {
        tower_counts_t counts;
        for (int band = 0; band < TOWER_BANDS; band++) {
            counts.band[band] = atoi(argv[i + band]);
        }
        writes = pixel_bytes = 0;
        display_render(counts);
        printf("%u %u %u\n", pixel_bytes, writes, display_backlight_percent());
        for (int y = 0; y < 320; y++) {
            fwrite(&panel_ram[y][34], sizeof(uint16_t), 172, stdout);
        }
    }
}
