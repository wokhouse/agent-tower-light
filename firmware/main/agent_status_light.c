/* agent-status-light firmware.
 *
 * The board coordinates a Zigbee network for one color bulb. It discovers
 * the bulb with ZDO Match_Desc and sends commands to the bulb's endpoint.
 * The USB serial commands drive both the tower display and the bulb.
 *
 *   PAIR -> open the network for joining (180 s)
 *   SCAN -> rediscover the bulb on the current network
 *   HELP -> print the command list
 *
 * Based on the esp-zigbee-sdk color_dimmer_switch example (Espressif,
 * LicenseRef-Included); serial input and blink logic are ours (MIT).
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <math.h>
#include <stdatomic.h>

#include "esp_check.h"
#include "esp_err.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "freertos/FreeRTOS.h"
#include "nvs_flash.h"

#include "esp_zigbee.h"
#include "ezbee/zcl.h"
#include "ezbee/zha.h"

#include "agent_status_light.h"
#include "display.h"

static const char *TAG = "AGENT-LIGHT";

/* ZCL hue is 0..254 over 0..360 degrees. */
/* Baseline lamp: fixed white the bulb holds whenever no agent needs attention.
 * Tune with the CT / LVL serial commands; defaults live here. */
#define BASE_MIREDS 370  /* 2700 K warm white. */
#define RGB_WHITE_MIREDS 0  /* Saved marker for equal-channel sRGB white. */
#define BASE_LEVEL   64  /* Top of the white pulse, on the ZCL 0..254 scale. */
#define HUE_RED    0     /* attention flash              */
#define SAT_FULL   254
#define ALERT_MS   5000  /* Standalone PULSE RED duration in ms. */
#define FLASH_ON_US     (2 * 1000 * 1000)
#define FLASH_PERIOD_US (FLASH_ON_US + 1000 * 1000)
#define GREEN_TOTAL_US  (3 * FLASH_PERIOD_US)
#define BREATHE_US (2 * 1000 * 1000)
#define BREATHE_STEP_US (200 * 1000)

static _Atomic uint32_t  g_base_xy; /* Nonzero selects packed Zigbee x and y. */
static volatile uint16_t g_base_mireds = BASE_MIREDS;
static volatile uint8_t  g_base_level  = BASE_LEVEL;
static volatile uint8_t  g_alert_hue   = HUE_RED;
static volatile uint8_t  g_alert_sat   = SAT_FULL;
static volatile uint16_t g_alert_ms    = ALERT_MS;

/* Settings live in NVS namespace "asl" so they survive reboots and reflashes.
 * The zigbee lock is held nowhere around these globals: the serial task writes,
 * esp_timer callbacks read. The RGB coordinate pair uses one atomic value.
 * The other fields are aligned bytes or halfwords. A mix of old and new
 * settings is harmless during an update. */
typedef struct { uint32_t xy; uint16_t mireds, ms; uint8_t level, hue, sat; } cfg_t;

static bool valid_base_xy(long x, long y)
{
    return x > 0 && x <= 0xfeff && y > 0 && y <= 0xfeff && x + y <= 65536;
}
static cfg_t g_last_saved = { .mireds = BASE_MIREDS, .ms = ALERT_MS,
                              .level = BASE_LEVEL, .hue = HUE_RED, .sat = SAT_FULL };

static void cfg_save(void)
{
    const cfg_t now = { .xy = g_base_xy, .mireds = g_base_mireds, .level = g_base_level,
                        .hue = g_alert_hue, .sat = g_alert_sat, .ms = g_alert_ms };
    if (now.xy == g_last_saved.xy && now.mireds == g_last_saved.mireds && now.level == g_last_saved.level &&
        now.hue == g_last_saved.hue && now.sat == g_last_saved.sat && now.ms == g_last_saved.ms) {
        return; /* no-op saves (reconnect replays) never touch flash */
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open("asl", NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = nvs_set_u32(h, "base_xy", now.xy);
        if (err == ESP_OK) err = nvs_set_u16(h, "mireds", now.mireds);
        if (err == ESP_OK) err = nvs_set_u8(h, "level", now.level);
        if (err == ESP_OK) err = nvs_set_u8(h, "a_hue", now.hue);
        if (err == ESP_OK) err = nvs_set_u8(h, "a_sat", now.sat);
        if (err == ESP_OK) err = nvs_set_u16(h, "a_ms", now.ms);
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Setting NOT persisted (%s); live until reboot", esp_err_to_name(err));
        return;
    }
    g_last_saved = now;
}

static void cfg_load(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open("asl", NVS_READONLY, &h);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        return; // first boot: defaults stay
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Could not read settings (%s); using defaults", esp_err_to_name(err));
        return;
    }
    uint32_t xy;
    if (nvs_get_u32(h, "base_xy", &xy) == ESP_OK && valid_base_xy(xy >> 16, xy & 0xffff)) {
        g_base_xy = xy;
    }
    uint16_t v;
    uint8_t  b;
    if (nvs_get_u16(h, "mireds", &v) == ESP_OK && (v == RGB_WHITE_MIREDS || (v >= 140 && v <= 600))) {
        g_base_mireds = v;
    }
    if (nvs_get_u8(h, "level", &b) == ESP_OK && b <= 254) g_base_level = b;
    if (nvs_get_u8(h, "a_hue", &b) == ESP_OK && b <= 254) g_alert_hue = b;
    if (nvs_get_u8(h, "a_sat", &b) == ESP_OK && b <= 254) g_alert_sat = b;
    if (nvs_get_u16(h, "a_ms", &v) == ESP_OK && v >= 100 && v <= 60000) g_alert_ms = v;
    nvs_close(h);
    g_last_saved = (cfg_t){ .xy = g_base_xy, .mireds = g_base_mireds, .level = g_base_level,
                            .hue = g_alert_hue, .sat = g_alert_sat, .ms = g_alert_ms };
}

/* Parse a whole token as a decimal integer; -1 for anything else. Plain atoi()
 * reads "red" as 0, which would silently set a valid-looking value. */
static long parse_int(const char *tok)
{
    if (!tok) {
        return -1;
    }
    char *end = NULL;
    long  v   = strtol(tok, &end, 10);
    return (end && *end == '\0') ? v : -1;
}

/* Pack the short address and endpoint into one snapshot. Zero means no bulb.
 * The early read skips the lock before startup. The SDK main loop holds the
 * Zigbee lock during callbacks. Other tasks acquire it before using the target. */
static _Atomic uint32_t   g_bulb_target;
static bool              g_bulb_rescan;
static esp_timer_handle_t g_retry_timer = NULL;
static esp_timer_handle_t g_apply_timer = NULL;
static esp_timer_handle_t g_lamp_timer;
static esp_timer_handle_t g_bulb_read_timer;
static int64_t            g_bulb_read_deadline;
static uint32_t           g_bulb_read_target;
static bool               g_bulb_read_visible;

#define BULB_RETRY_US (5 * 1000 * 1000)
#define BULB_READ_TIMEOUT_US (3 * 1000 * 1000)
#define BULB_POLL_US (15 * 1000 * 1000)

static bool bulb_lock(void)
{
    if (!g_bulb_target || !esp_zigbee_lock_acquire(portMAX_DELAY)) {
        return false;
    }
    if (g_bulb_target) {
        return true;
    }
    esp_zigbee_lock_release();
    return false;
}

static bool bulb_is_target(const ezb_address_t *addr, uint8_t ep)
{
    uint32_t target = g_bulb_target;
    return target && (uint8_t)target == ep && ezb_address_is_short(addr, (ezb_shortaddr_t)(target >> 8));
}

static void bulb_schedule_rescan(void)
{
    if (g_bulb_target && !g_bulb_rescan) {
        g_bulb_rescan = true;
        esp_timer_stop(g_retry_timer);
        esp_timer_start_once(g_retry_timer, BULB_RETRY_US);
    }
}

/* ---------- ZCL command senders (call with the Zigbee lock held) ---------- */

static ezb_zcl_cluster_cmd_ctrl_t bulb_destination(void)
{
    uint32_t target = g_bulb_target;
    return (ezb_zcl_cluster_cmd_ctrl_t){
        .dst_addr = EZB_ADDRESS_SHORT((ezb_shortaddr_t)(target >> 8)),
        .dst_ep = (uint8_t)target,
        .src_ep = ASL_ENDPOINT_ID,
    };
}

static void bulb_check_send(ezb_err_t result)
{
    if (result != EZB_ERR_NONE) {
        ESP_LOGW(TAG, "BULB command rejected: 0x%x", result);
        bulb_schedule_rescan();
    }
}

static void send_off(void)
{
    ezb_zcl_on_off_cmd_t cmd = { .cmd_ctrl = bulb_destination() };
    bulb_check_send(ezb_zcl_on_off_off_cmd_req(&cmd));
}

static void send_level(uint8_t level, uint16_t transition_ds)
{
    ezb_zcl_level_move_to_level_with_on_off_cmd_t cmd = {
        .cmd_ctrl = bulb_destination(),
        .payload  = { .level = level, .transition_time = transition_ds },
    };
    bulb_check_send(ezb_zcl_level_move_to_level_with_on_off_cmd_req(&cmd));
}

static void send_xy(float x, float y, uint16_t transition_ds)
{
    ezb_zcl_color_control_move_to_color_cmd_t cmd = {
        .cmd_ctrl = bulb_destination(),
        .payload = {
            .color_x = (uint16_t)(x * 65536.0f + 0.5f),
            .color_y = (uint16_t)(y * 65536.0f + 0.5f),
            .transition_time = transition_ds,
        },
    };
    bulb_check_send(ezb_zcl_color_control_move_to_color_cmd_req(&cmd));
}

static void send_white(uint16_t transition_ds)
{
    const uint32_t xy = g_base_xy;
    if (xy) {
        send_xy((xy >> 16) / 65536.0f, (xy & 0xffff) / 65536.0f, transition_ds);
        return;
    }
    const uint16_t mireds = g_base_mireds;
    if (mireds == RGB_WHITE_MIREDS) {
        send_xy(0.3127f, 0.3290f, transition_ds); /* D65: sRGB #FFFFFF. */
        return;
    }
    if (mireds > 500) {
        /* Candlelight beyond the bulb's 2000 K white limit uses RGB. This is
         * the low-temperature branch of the Kang et al. (2002) xy fit. */
        const float t = fminf(mireds / 1000.0f, 1000.0f / 1667.0f);
        const float x = ((-0.2661239f * t - 0.2343589f) * t + 0.8776956f) * t + 0.179910f;
        const float y = ((-1.1063814f * x - 1.34811020f) * x + 2.18555832f) * x - 0.20219683f;
        send_xy(x, y, transition_ds);
        return;
    }
    ezb_zcl_color_control_move_to_color_temperature_cmd_t cmd = {
        .cmd_ctrl = bulb_destination(),
        .payload  = { .color_temperature_mireds = mireds, .transition_time = transition_ds },
    };
    bulb_check_send(ezb_zcl_color_control_move_to_color_temperature_cmd_req(&cmd));
}

static float srgb_to_linear(float value)
{
    return value <= 0.04045f ? value / 12.92f : powf((value + 0.055f) / 1.055f, 2.4f);
}

static void send_color(uint8_t hue_setting, uint8_t saturation_setting, uint16_t transition_ds)
{
    /* Keep the hue/saturation settings, but send CIE xy. Some bulbs ignore
     * the optional HueAndSaturation command when they are in white mode. */
    const float hue = (hue_setting % 254) * (6.0f / 254);
    const unsigned sector = (unsigned)hue;
    const float fraction = hue - sector;
    const float sat = saturation_setting / 254.0f;
    const float low = 1.0f - sat;
    const float mid = 1.0f - sat * (sector % 2 ? fraction : 1.0f - fraction);
    const float rgb[6][3] = {
        {1, mid, low}, {mid, 1, low}, {low, 1, mid},
        {low, mid, 1}, {mid, low, 1}, {1, low, mid},
    };
    const float r = srgb_to_linear(rgb[sector][0]);
    const float g = srgb_to_linear(rgb[sector][1]);
    const float b = srgb_to_linear(rgb[sector][2]);
    const float x = 0.4124564f * r + 0.3575761f * g + 0.1804375f * b;
    const float y = 0.2126729f * r + 0.7151522f * g + 0.0721750f * b;
    const float z = 0.0193339f * r + 0.1191920f * g + 0.9503041f * b;
    const float total = x + y + z;
    send_xy(x / total, y / total, transition_ds);
}

/* ---------------- Session table ---------------------------------------------
 * The light mirrors several agent sessions at once. NEW adds one; state
 * commands carry its id. ROWS reports the result in priority order. */

#define ASL_LEGACY_ID "main" /* bare RUN/DONE/ATTN act on this id */

static asl_session_t g_sessions[ASL_MAX_SESSIONS];
static int           g_nsessions;
static uint32_t      g_seq;

static asl_session_t *session_find(const char *id)
{
    for (int i = 0; i < g_nsessions; i++) {
        if (strcmp(g_sessions[i].id, id) == 0) {
            return &g_sessions[i];
        }
    }
    return NULL;
}

static int session_rank(const asl_session_t *s)
{
    /* needs-you at the top, working in the middle, idle at the bottom;
     * errors sit above needs-you, finished below working. */
    switch (s->st) {
    case ST_ERR:  return 0;
    case ST_ATTN: return 1;
    case ST_RUN:  return 2;
    case ST_DONE: return 3;
    default:      return 4; /* idle at the bottom */
    }
}

/* Insertion sort; the table is at most 12 entries. */
static void sessions_sort(void)
{
    for (int i = 1; i < g_nsessions; i++) {
        asl_session_t key = g_sessions[i];
        int           rk  = session_rank(&key);
        int           j   = i - 1;
        while (j >= 0) {
            int rj   = session_rank(&g_sessions[j]);
            bool mov;
            if (rj != rk) {
                mov = rj > rk;
            } else if (key.st == ST_DONE) {
                mov = g_sessions[j].seq < key.seq; /* finished: newest first */
            } else {
                mov = g_sessions[j].seq > key.seq; /* others: stable order  */
            }
            if (!mov) {
                break;
            }
            g_sessions[j + 1] = g_sessions[j];
            j--;
        }
        g_sessions[j + 1] = key;
    }
}

/* Create or update a session. `title` may be NULL to leave it alone. */
static void session_touch(const char *id, agent_state_t st, const char *title)
{
    asl_session_t *s = session_find(id);
    if (!s) {
        if (g_nsessions >= ASL_MAX_SESSIONS) {
            ESP_LOGW(TAG, "Session table full; ignoring id %s", id);
            return;
        }
        s = &g_sessions[g_nsessions++];
        memset(s, 0, sizeof(*s));
        snprintf(s->id, sizeof(s->id), "%s", id);
    }
    s->st  = st;
    s->seq = g_seq++;
    if (title && *title) {
        snprintf(s->title, sizeof(s->title), "%s", title);
    }
    sessions_sort();
}

static void session_drop(const char *id)
{
    asl_session_t *s = session_find(id);
    if (!s) {
        return;
    }
    int idx = (int)(s - g_sessions);
    memmove(&g_sessions[idx], &g_sessions[idx + 1],
            sizeof(asl_session_t) * (size_t)(g_nsessions - idx - 1));
    g_nsessions--;
}

/* The USB task publishes two flags to the lamp timer. */
enum { BULB_WORKING = 1, BULB_RED_ALERT = 2 };
static atomic_uchar g_bulb_flags;

typedef enum { LAMP_UNKNOWN, LAMP_IDLE, LAMP_WORK, LAMP_GREEN, LAMP_OFF, LAMP_RED } lamp_mode_t;
/* The Zigbee lock protects the timer and serial paths below. */
static lamp_mode_t g_lamp_mode;
static lamp_mode_t g_flash_mode;
static int64_t     g_flash_until;
static int64_t     g_breathe_at;
static int64_t     g_breathe_started;
static uint8_t     g_breathe_level;
static bool        g_green_pending;
static bool        g_red_cycle;
static int64_t     g_red_started;

static lamp_mode_t bulb_mode_at(int64_t now)
{
    const uint8_t flags = g_bulb_flags;
    const lamp_mode_t warm = flags & BULB_WORKING ? LAMP_WORK : LAMP_IDLE;
    if (flags & BULB_RED_ALERT) {
        if (!g_red_cycle) {
            g_red_cycle = true;
            g_red_started = now;
            g_flash_mode = LAMP_UNKNOWN;
            g_green_pending = false;
        }
        const int64_t phase = (now - g_red_started) % FLASH_PERIOD_US;
        return phase < FLASH_ON_US ? LAMP_RED : LAMP_OFF;
    }
    g_red_cycle = false;
    if (g_flash_mode && now >= g_flash_until) {
        g_flash_mode = g_green_pending ? LAMP_GREEN : LAMP_UNKNOWN;
        g_green_pending = false;
        g_flash_until = now + GREEN_TOTAL_US;
    }
    if (g_flash_mode == LAMP_GREEN) {
        const int64_t phase = (now - (g_flash_until - GREEN_TOTAL_US)) % FLASH_PERIOD_US;
        return phase < FLASH_ON_US ? LAMP_GREEN : LAMP_OFF;
    }
    return g_flash_mode ? g_flash_mode : warm;
}

static void bulb_update_locked(int64_t now)
{
    const lamp_mode_t mode = bulb_mode_at(now);
    const uint8_t high = g_base_level ? g_base_level : 1;
    const uint8_t low = high < 5 ? 1 : high / 5;
    if (mode == g_lamp_mode) {
        if (mode == LAMP_WORK && now >= g_breathe_at) {
            /* Some bulbs apply a long transition as a step. Send short ramps. */
            int64_t phase = (now - g_breathe_started) % (2 * BREATHE_US);
            if (phase > BREATHE_US) {
                phase = 2 * BREATHE_US - phase;
            }
            uint8_t level = low + ((high - low) * phase + BREATHE_US / 2) / BREATHE_US;
            g_breathe_at = now + BREATHE_STEP_US;
            if (level != g_breathe_level) {
                g_breathe_level = level;
                send_level(level, 2);
            }
        }
        return;
    }
    g_lamp_mode = mode;
    if (mode == LAMP_OFF) {
        send_off();
    } else if (mode == LAMP_GREEN) {
        send_level(high, 0);
        send_color(85, SAT_FULL, 0);
    } else if (mode == LAMP_RED) {
        const uint16_t transition = g_red_cycle ? 0 : 3;
        send_level(high, transition);
        send_color(g_alert_hue, g_alert_sat, transition);
    } else if (mode == LAMP_WORK) {
        send_level(low, 2);
        send_white(3);
        g_breathe_started = now;
        g_breathe_level = low;
        g_breathe_at = now + BREATHE_STEP_US;
    } else {
        send_level(low, 3);
        send_white(3);
    }
}

static void bulb_apply(void)
{
    if (bulb_lock()) {
        bulb_update_locked(esp_timer_get_time());
        esp_zigbee_lock_release();
    }
}

static void bulb_flash(lamp_mode_t mode)
{
    if ((g_bulb_flags & BULB_RED_ALERT) || !bulb_lock()) {
        return;
    }
    const int64_t now = esp_timer_get_time();
    if (mode == LAMP_GREEN && g_flash_mode == LAMP_RED && now < g_flash_until) {
        g_green_pending = true;
    } else {
        g_flash_mode = mode;
        g_flash_until = now + (mode == LAMP_RED ? (int64_t)g_alert_ms * 1000 : GREEN_TOTAL_US);
    }
    bulb_update_locked(now);
    esp_zigbee_lock_release();
}

static void bulb_tick(void *arg)
{
    (void)arg;
    bulb_apply();
}

static void render_screen(void)
{
    tower_counts_t counts = display_count(g_sessions, g_nsessions);
    display_render(counts);
    uint8_t flags = counts.band[TOWER_WORKING] ? BULB_WORKING : 0;
    for (int i = 0; i < g_nsessions; i++) {
        if (g_sessions[i].st == ST_ERR || g_sessions[i].st == ST_ATTN) {
            flags |= BULB_RED_ALERT;
            break;
        }
    }
    g_bulb_flags = flags;
    bulb_apply();
}

/* Re-apply settings or the current mode after discovery. */
static void apply_timer_cb(void *arg)
{
    (void)arg;
    if (bulb_lock()) {
        g_lamp_mode = LAMP_UNKNOWN;
        bulb_update_locked(esp_timer_get_time());
        esp_zigbee_lock_release();
    }
}

static void apply_deferred(uint64_t delay_us)
{
    esp_timer_stop(g_apply_timer); /* ignore NOT_RUNNING */
    esp_timer_start_once(g_apply_timer, delay_us);
}

/* ---------------- Discovery (from the SDK example) ------------------------- */

static void zdo_match_result_cb(const ezb_zdo_match_desc_req_result_t *result, void *user_ctx)
{
    if (g_bulb_target || result->error != EZB_ERR_NONE || !result->rsp ||
        result->rsp->status != EZB_ZDP_STATUS_SUCCESS || !result->rsp->match_length ||
        !result->rsp->match_list) {
        return;
    }
    ezb_shortaddr_t addr = result->rsp->nwk_addr_of_interest;
    uint8_t ep = result->rsp->match_list[0];
    if (addr == 0 || addr >= 0xfff8 || ep == 0 || ep > 240) {
        return;
    }
    /* An explicit destination needs no cached IEEE address or binding table. */
    g_bulb_target = ((uint32_t)addr << 8) | ep;
    ESP_LOGI(TAG, "Found color bulb at 0x%04x ep %u", addr, ep);
    apply_deferred(1000 * 1000);
}

static void zdo_find_bulb(void)
{
    uint16_t clusters[] = { EZB_ZCL_CLUSTER_ID_ON_OFF, EZB_ZCL_CLUSTER_ID_LEVEL, EZB_ZCL_CLUSTER_ID_COLOR_CONTROL };
    ezb_zdo_match_desc_req_t req = {
        .dst_nwk_addr = 0xFFFD,
        .field =
            {
                .nwk_addr_of_interest = 0xFFFD,
                .profile_id           = EZB_AF_HA_PROFILE_ID,
                .num_in_clusters      = sizeof(clusters) / sizeof(clusters[0]),
                .num_out_clusters     = 0,
                .cluster_list         = clusters,
            },
        .cb       = zdo_match_result_cb,
        .user_ctx = NULL,
    };
    if (ezb_zdo_match_desc_req(&req) == EZB_ERR_NONE) {
        ESP_LOGI(TAG, "Searching for a color bulb on the network");
    }
}

static void bulb_poll_power(void);

/* Retry discovery every 5 s. Poll the selected bulb less often. */
static void retry_cb(void *arg)
{
    (void)arg;
    if (!esp_zigbee_lock_acquire(portMAX_DELAY)) {
        esp_timer_start_once(g_retry_timer, BULB_RETRY_US);
        return;
    }
    if (g_bulb_rescan) {
        g_bulb_target = 0;
        g_bulb_rescan = false;
    }
    if (!g_bulb_target) {
        zdo_find_bulb();
        esp_timer_start_once(g_retry_timer, BULB_RETRY_US);
    } else {
        bulb_poll_power();
        esp_timer_start_once(g_retry_timer, BULB_POLL_US);
    }
    esp_zigbee_lock_release();
}

/* ---------------- Bulb readback ------------------------------------------- */

static void bulb_read_attrs(uint16_t cluster, uint16_t *attrs, uint8_t count)
{
    uint32_t target = g_bulb_target;
    ezb_zcl_read_attr_cmd_t cmd = {
        .cmd_ctrl = {
            .dst_addr = EZB_ADDRESS_SHORT((ezb_shortaddr_t)(target >> 8)), .dst_ep = (uint8_t)target,
            .src_ep = ASL_ENDPOINT_ID, .cluster_id = cluster,
        },
        .payload = { .attr_number = count, .attr_field = attrs },
    };
    ezb_err_t err = ezb_zcl_read_attr_cmd_req(&cmd);
    if (err != EZB_ERR_NONE) {
        ESP_LOGW(TAG, "BULB read 0x%04x failed: 0x%x", cluster, err);
    }
}

static void bulb_read_timeout(void *arg)
{
    (void)arg;
    if (!esp_zigbee_lock_acquire(portMAX_DELAY)) {
        return;
    }
    if (g_bulb_read_deadline && esp_timer_get_time() >= g_bulb_read_deadline) {
        g_bulb_read_deadline = 0;
        ESP_LOGW(TAG, "BULB no reply");
        if (g_bulb_target == g_bulb_read_target) {
            bulb_schedule_rescan();
        }
    }
    esp_zigbee_lock_release();
}

static void bulb_request_power(bool visible)
{
    esp_timer_stop(g_bulb_read_timer);
    g_bulb_read_target = g_bulb_target;
    g_bulb_read_visible = visible;
    g_bulb_read_deadline = esp_timer_get_time() + BULB_READ_TIMEOUT_US;
    esp_timer_start_once(g_bulb_read_timer, BULB_READ_TIMEOUT_US);
    uint16_t power[] = { EZB_ZCL_ATTR_ON_OFF_ON_OFF_ID };
    bulb_read_attrs(EZB_ZCL_CLUSTER_ID_ON_OFF, power, sizeof(power) / sizeof(power[0]));
}

static void bulb_poll_power(void)
{
    if (!g_bulb_read_deadline) {
        bulb_request_power(false);
    }
}

static void bulb_read_state(void)
{
    if (!bulb_lock()) {
        ESP_LOGI(TAG, "BULB not found");
        return;
    }
    ESP_LOGI(TAG, "BULB read requested");
    bulb_request_power(true);
    uint16_t level[] = { EZB_ZCL_ATTR_LEVEL_CURRENT_LEVEL_ID };
    uint16_t color[] = { EZB_ZCL_ATTR_COLOR_CONTROL_COLOR_MODE_ID,
                         EZB_ZCL_ATTR_COLOR_CONTROL_CURRENT_X_ID,
                         EZB_ZCL_ATTR_COLOR_CONTROL_CURRENT_Y_ID,
                         EZB_ZCL_ATTR_COLOR_CONTROL_COLOR_TEMPERATURE_MIREDS_ID };
    bulb_read_attrs(EZB_ZCL_CLUSTER_ID_LEVEL, level, sizeof(level) / sizeof(level[0]));
    bulb_read_attrs(EZB_ZCL_CLUSTER_ID_COLOR_CONTROL, color, sizeof(color) / sizeof(color[0]));
    esp_zigbee_lock_release();
}

static void bulb_action_handler(ezb_zcl_core_action_callback_id_t id, void *message)
{
    if (id != EZB_ZCL_CORE_READ_ATTR_RSP_CB_ID || !message || !g_bulb_target) {
        return;
    }
    const ezb_zcl_cmd_read_attr_rsp_message_t *rsp = message;
    const ezb_zcl_cmd_hdr_t *hdr = rsp->in.header;
    if (!hdr || hdr->dst_ep != ASL_ENDPOINT_ID || !bulb_is_target(&hdr->src_addr, hdr->src_ep)) {
        return;
    }
    for (const ezb_zcl_read_attr_rsp_variable_t *attr = rsp->in.variables; attr; attr = attr->next) {
        if (attr->status != EZB_ZCL_STATUS_SUCCESS || !attr->attr_value) {
            continue;
        }
        uint16_t value;
        switch (attr->attr_type) {
        case EZB_ZCL_ATTR_TYPE_BOOL:
        case EZB_ZCL_ATTR_TYPE_UINT8:
        case EZB_ZCL_ATTR_TYPE_ENUM8:
            value = *(const uint8_t *)attr->attr_value;
            break;
        case EZB_ZCL_ATTR_TYPE_UINT16:
            memcpy(&value, attr->attr_value, sizeof(value));
            break;
        default:
            continue;
        }
        if (g_bulb_read_deadline && g_bulb_target == g_bulb_read_target &&
            hdr->cluster_id == EZB_ZCL_CLUSTER_ID_ON_OFF && attr->attr_id == EZB_ZCL_ATTR_ON_OFF_ON_OFF_ID) {
            g_bulb_read_deadline = 0;
            esp_timer_stop(g_bulb_read_timer);
        }
        if (g_bulb_read_visible) {
            ESP_LOGI(TAG, "BULB cluster=0x%04x attr=0x%04x value=%u", hdr->cluster_id, attr->attr_id, value);
        }
    }
}

/* ---------------- Serial command input ------------------------------------- */

/* Take the next whitespace-delimited token; returns NULL at end of line.
 * Advances *pp past the token. */
static char *next_tok(char **pp)
{
    char *p = *pp;
    while (*p == ' ' || *p == '\t') {
        p++;
    }
    if (*p == '\0' || *p == '\n' || *p == '\r') {
        return NULL;
    }
    char *start = p;
    while (*p && *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') {
        p++;
    }
    if (*p) {
        *p = '\0';
        *pp = p + 1;
    } else {
        *pp = p;
    }
    return start;
}

static const char *const state_names[] = {
    [ST_IDLE] = "IDLE", [ST_RUN] = "RUN", [ST_DONE] = "DONE",
    [ST_ATTN] = "ATTN", [ST_ERR] = "ERR",
};

static void handle_line(char *line)
{
    /* only the command word is case-folded; session titles keep their case */
    char  cmd[16] = {0};
    char *rest    = line;
    char *raw     = next_tok(&rest);
    if (!raw) {
        return;
    }
    snprintf(cmd, sizeof(cmd), "%s", raw);
    for (char *p = cmd; *p; p++) {
        *p = (char)toupper((unsigned char)*p);
    }

    bool is_new  = strcmp(cmd, "NEW") == 0;
    bool is_row  = strcmp(cmd, "ROW") == 0;
    bool is_run  = strcmp(cmd, "RUN") == 0;
    bool is_done = strcmp(cmd, "DONE") == 0;
    bool is_attn = strcmp(cmd, "ATTN") == 0;
    bool is_err  = strcmp(cmd, "ERR") == 0;
    bool is_drop = strcmp(cmd, "DROP") == 0;

    if (is_new || is_row || is_run || is_done || is_attn || is_err || is_drop) {
        char *rid   = next_tok(&rest);
        char  id[ASL_ID_LEN + 1];
        snprintf(id, sizeof(id), "%s", rid ? rid : ASL_LEGACY_ID);
        for (char *p = id; *p; p++) {
            *p = (char)toupper((unsigned char)*p);
        }
        if (is_new || is_row) {
            agent_state_t state = ST_RUN;
            if (is_row) {
                const char *name = next_tok(&rest);
                int index = ST_IDLE;
                for (; name && index <= ST_ERR; index++) {
                    if (strcmp(name, state_names[index]) == 0) {
                        break;
                    }
                }
                if (!rid || strlen(rid) > ASL_ID_LEN || !name || index > ST_ERR) {
                    ESP_LOGW(TAG, "ROW wants: <id> <IDLE|RUN|DONE|ATTN|ERR> <title>");
                    return;
                }
                state = (agent_state_t)index;
            }
            char *title = rest;
            while (*title == ' ' || *title == '\t') {
                title++;
            }
            size_t n = strlen(title);
            while (n && (title[n - 1] == '\n' || title[n - 1] == '\r' || title[n - 1] == ' ')) {
                title[--n] = '\0';
            }
            session_touch(id, state, title);
        } else if (is_drop) {
            session_drop(id);
        } else {
            session_touch(id, is_attn ? ST_ATTN : (is_err ? ST_ERR : (is_done ? ST_DONE : ST_RUN)), NULL);
            if (is_done) {
                bulb_flash(LAMP_GREEN);
            }
        }
        render_screen();
    } else if (strcmp(cmd, "PULSE") == 0) {
        const char *color = next_tok(&rest);
        if (color && !strcmp(color, "GREEN")) {
            bulb_flash(LAMP_GREEN);
        } else if (color && !strcmp(color, "RED")) {
            bulb_flash(LAMP_RED);
        }
    } else if (strcmp(cmd, "IDLE") == 0 || strcmp(cmd, "CLEAR") == 0) {
        g_nsessions = 0;
        render_screen();
    } else if (strcmp(cmd, "USAGE") == 0) {
        // Older daemons still send token totals. The tower does not show them.
        return;
    } else if (strcmp(cmd, "WHITE") == 0) {
        if (bulb_lock()) {
            send_level(g_base_level ? g_base_level : 1, 3);
            send_white(3);
            esp_zigbee_lock_release();
        }
    } else if (strcmp(cmd, "XY") == 0) {
        const long x = parse_int(next_tok(&rest));
        const long y = parse_int(next_tok(&rest));
        if (!valid_base_xy(x, y) || next_tok(&rest)) {
            ESP_LOGW(TAG, "XY wants: <x> <y> as Zigbee coordinates");
            return;
        }
        g_base_xy = ((uint32_t)x << 16) | (uint32_t)y;
        apply_deferred(0);
        cfg_save();
        ESP_LOGI(TAG, "Baseline color: XY %ld %ld", x, y);
    } else if (strcmp(cmd, "RGBWHITE") == 0 && !next_tok(&rest)) {
        g_base_mireds = RGB_WHITE_MIREDS;
        g_base_xy = 0;
        apply_deferred(0);
        cfg_save();
        ESP_LOGI(TAG, "Baseline color: RGB white");
    } else if (strcmp(cmd, "CT") == 0) {
        int v = (int)parse_int(next_tok(&rest));
        if (v >= 140 && v <= 600) {
            g_base_mireds = (uint16_t)v;
            g_base_xy = 0;
            apply_deferred(0); /* bulb first, then the slower flash write */
            cfg_save();
            ESP_LOGI(TAG, "Baseline color temperature: %d mired (%d K)", v, 1000000 / v);
        } else {
            ESP_LOGW(TAG, "CT wants: <140-600 mired>");
        }
    } else if (strcmp(cmd, "LVL") == 0) {
        int v = (int)parse_int(next_tok(&rest));
        if (v >= 0 && v <= 254) {
            g_base_level = (uint8_t)v;
            apply_deferred(0);
            cfg_save();
            ESP_LOGI(TAG, "Baseline level: %d/254", v);
        } else {
            ESP_LOGW(TAG, "LVL wants: <0-254>");
        }
    } else if (strcmp(cmd, "ALERT") == 0) {
        char *a = next_tok(&rest), *b = next_tok(&rest), *c = next_tok(&rest);
        int h = (int)parse_int(a), s = (int)parse_int(b), ms = (int)parse_int(c);
        if (h >= 0 && h <= 254 && s >= 0 && s <= 254 && ms >= 100 && ms <= 60000) {
            g_alert_hue = (uint8_t)h;
            g_alert_sat = (uint8_t)s;
            g_alert_ms  = (uint16_t)ms;
            apply_deferred(0);
            cfg_save();
            ESP_LOGI(TAG, "Alert: hue %d/254 sat %d/254 for %d ms (hue: 0 red, 21 orange, 85 green, 170 blue, 210 purple)",
                     h, s, ms);
        } else {
            ESP_LOGW(TAG, "ALERT wants: <hue 0-254> <sat 0-254> <ms 100-60000>");
        }
    } else if (strcmp(cmd, "PAIR") == 0) {
        if (esp_zigbee_lock_acquire(portMAX_DELAY)) {
            ezb_err_t err = ezb_bdb_open_network(180);
            esp_zigbee_lock_release();
            if (err == EZB_ERR_NONE) {
                ESP_LOGI(TAG, "Network open for joining: 180 s");
            } else {
                ESP_LOGW(TAG, "Could not open network for joining: 0x%x", err);
            }
        }
    } else if (strcmp(cmd, "SCAN") == 0) {
        if (esp_zigbee_lock_acquire(portMAX_DELAY)) {
            g_bulb_target = 0;
            g_bulb_rescan = false;
            zdo_find_bulb();
            esp_timer_start_once(g_retry_timer, BULB_RETRY_US);
            esp_zigbee_lock_release();
        }
    } else if (strcmp(cmd, "BULB") == 0) {
        bulb_read_state();
    } else if (strcmp(cmd, "ROWS") == 0) {
        for (int i = 0; i < g_nsessions; i++) {
            const asl_session_t *s = &g_sessions[i];
            ESP_LOGI(TAG, "ROW %s %s %s", s->id, state_names[s->st], s->title);
        }
        tower_counts_t counts = display_count(g_sessions, g_nsessions);
        ESP_LOGI(TAG, "TOWER attention=%u done=%u working=%u",
                 (unsigned)counts.band[TOWER_ATTENTION], (unsigned)counts.band[TOWER_DONE],
                 (unsigned)counts.band[TOWER_WORKING]);
        ESP_LOGI(TAG, "BACKLIGHT %u%%", display_backlight_percent());
        ESP_LOGI(TAG, "ROWS %d", g_nsessions);
    } else if (strcmp(cmd, "HELP") == 0) {
        ESP_LOGI(TAG, "Commands: NEW <id> <title> | RUN|DONE|ATTN|ERR <id> | DROP <id> | CLEAR "
                       "| ROW <id> <state> <title> | ROWS | USAGE <tok24h> <rate_x10> "
                       "| WHITE | RGBWHITE | XY <x> <y> | CT<mired> | LVL<0-254> | ALERT <hue> <sat> <ms> | PAIR | SCAN | BULB | PULSE RED|GREEN");
    } else {
        ESP_LOGW(TAG, "Unknown command: %s", cmd);
    }
}

/* Native USB-Serial/JTAG is the board's only console (see sdkconfig.defaults).
 * The console VFS defaults to non-blocking reads, which make fgets() return EOF
 * the moment the RX FIFO is empty and would kill serial_task at boot. Installing
 * the interrupt-driven driver and pointing the VFS at it gives stdin blocking,
 * character-at-a-time reads (driver/usb_serial_jtag.h, IDF v5.5). */
static void serial_init(void)
{
    usb_serial_jtag_driver_config_t cfg = {
        .rx_buffer_size = 1024,
        .tx_buffer_size = 1024,
    };
    esp_err_t err = usb_serial_jtag_driver_install(&cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "USB-Serial/JTAG driver install failed: %s", esp_err_to_name(err));
        return;
    }
    usb_serial_jtag_vfs_use_driver();
    ESP_LOGI(TAG, "Serial commands on USB-Serial/JTAG (blocking driver)");
}

static void serial_task(void *arg)
{
    (void)arg;
    char line[128];
    for (;;) {
        if (fgets(line, sizeof(line), stdin) != NULL) {
            handle_line(line);
        } else {
            /* Blocking reads only fail here on a real error; keep the task
             * alive and retry instead of dropping the command channel. */
            vTaskDelay(pdMS_TO_TICKS(100));
        }
    }
}

/* ---------------- Zigbee signal handling ------------------------------------ */

static void zigbee_network_ready(void)
{
    ESP_LOGI(TAG, "Network ready: PAN 0x%04hx, channel %d, short addr 0x%04hx", ezb_nwk_get_panid(),
             ezb_nwk_get_current_channel(), ezb_nwk_get_short_address());
    esp_timer_start_once(g_retry_timer, 2 * 1000 * 1000);
}

static bool signal_handler(const ezb_app_signal_t *app_signal)
{
    ezb_app_signal_type_t type = ezb_app_signal_get_type(app_signal);

    switch (type) {
    case EZB_ZDO_SIGNAL_SKIP_STARTUP:
        ESP_LOGI(TAG, "Initializing Zigbee stack");
        ezb_bdb_start_top_level_commissioning(EZB_BDB_MODE_INITIALIZATION);
        break;
    case EZB_BDB_SIGNAL_DEVICE_FIRST_START:
    case EZB_BDB_SIGNAL_DEVICE_REBOOT: {
        ezb_bdb_comm_status_t status = *(ezb_bdb_comm_status_t *)ezb_app_signal_get_params(app_signal);
        if (status == EZB_BDB_STATUS_SUCCESS) {
            if (ezb_bdb_is_factory_new()) {
                ESP_LOGI(TAG, "Forming a new Zigbee network");
                ezb_bdb_start_top_level_commissioning(EZB_BDB_MODE_NETWORK_FORMATION);
            } else {
                zigbee_network_ready();
            }
        } else {
            ESP_LOGW(TAG, "Initialization failed (0x%02x)", status);
        }
    } break;
    case EZB_BDB_SIGNAL_FORMATION:
    case EZB_BDB_SIGNAL_STEERING: {
        ezb_bdb_comm_status_t status = *(ezb_bdb_comm_status_t *)ezb_app_signal_get_params(app_signal);
        if (status == EZB_BDB_STATUS_SUCCESS) {
            zigbee_network_ready();
        } else {
            ESP_LOGW(TAG, "Network formation failed (0x%02x)", status);
        }
    } break;
    default:
        break;
    }
    return true;
}

/* ---------------- Device creation + startup --------------------------------- */

static esp_err_t create_switch_device(void)
{
    ezb_af_device_desc_t                 dev_desc = ezb_af_create_device_desc();
    ezb_zha_color_dimmer_switch_config_t sw_cfg   = EZB_ZHA_COLOR_DIMMER_SWITCH_CONFIG();
    ezb_af_ep_desc_t ep_desc = ezb_zha_create_color_dimmer_switch(ASL_ENDPOINT_ID, &sw_cfg);

    ezb_zcl_cluster_desc_t basic_desc = ezb_af_endpoint_get_cluster_desc(ep_desc, EZB_ZCL_CLUSTER_ID_BASIC,
                                                                        EZB_ZCL_CLUSTER_SERVER);
    ezb_zcl_basic_cluster_desc_add_attr(basic_desc, EZB_ZCL_ATTR_BASIC_MANUFACTURER_NAME_ID, (void *)ASL_MANUFACTURER_NAME);
    ezb_zcl_basic_cluster_desc_add_attr(basic_desc, EZB_ZCL_ATTR_BASIC_MODEL_IDENTIFIER_ID, (void *)ASL_MODEL_IDENTIFIER);

    ESP_RETURN_ON_ERROR(ezb_af_device_add_endpoint_desc(dev_desc, ep_desc), TAG, "add endpoint");
    ESP_RETURN_ON_ERROR(ezb_af_device_desc_register(dev_desc), TAG, "register device");
    return ESP_OK;
}

static void zigbee_task(void *arg)
{
    (void)arg;
    esp_zigbee_config_t config = {
        .device_config =
            {
                .device_type         = EZB_NWK_DEVICE_TYPE_COORDINATOR,
                .install_code_policy = false,
                .zczr_config =
                    {
                        .max_children = 10,
                    },
            },
        .platform_config =
            {
                .storage_partition_name = "nvs",
                .radio_config =
                    {
                        .radio_mode = ESP_ZIGBEE_RADIO_MODE_NATIVE,
                    },
            },
    };

    ESP_ERROR_CHECK(esp_zigbee_init(&config));
    ezb_aps_secur_enable_distributed_security(false);
    ESP_ERROR_CHECK(ezb_bdb_set_primary_channel_set(ASL_CHANNEL_MASK_ALL));
    ESP_ERROR_CHECK(ezb_bdb_set_secondary_channel_set(0));
    ESP_ERROR_CHECK(ezb_app_signal_add_handler(signal_handler));
    ESP_ERROR_CHECK(create_switch_device());
    ezb_zcl_core_action_handler_register(bulb_action_handler);
    ESP_ERROR_CHECK(esp_zigbee_start(false));
    esp_zigbee_launch_mainloop();
    esp_zigbee_deinit();
    vTaskDelete(NULL);
}

void app_main(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());
    cfg_load();

    const esp_timer_create_args_t retry_args = { .callback = retry_cb, .name = "retry" };
    ESP_ERROR_CHECK(esp_timer_create(&retry_args, &g_retry_timer));
    const esp_timer_create_args_t apply_args = { .callback = apply_timer_cb, .name = "bulb_apply" };
    ESP_ERROR_CHECK(esp_timer_create(&apply_args, &g_apply_timer));
    const esp_timer_create_args_t lamp_args = { .callback = bulb_tick, .name = "bulb_tick" };
    ESP_ERROR_CHECK(esp_timer_create(&lamp_args, &g_lamp_timer));
    ESP_ERROR_CHECK(esp_timer_start_periodic(g_lamp_timer, 100 * 1000));
    const esp_timer_create_args_t read_args = { .callback = bulb_read_timeout, .name = "bulb_read" };
    ESP_ERROR_CHECK(esp_timer_create(&read_args, &g_bulb_read_timer));

    display_init();
    render_screen();

    ESP_LOGI(TAG, "agent-status-light pass 4: session board + bulb baseline");
    serial_init();
    xTaskCreate(zigbee_task, "Zigbee_main", 4096, NULL, 5, NULL);
    xTaskCreate(serial_task, "serial_cmd", 4096, NULL, 6, NULL);
}
