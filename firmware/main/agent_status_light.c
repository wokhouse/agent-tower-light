/* agent-status-light firmware (pass 1: bulb only, no LCD).
 *
 * Role: Zigbee coordinator. Forms a network, waits for one RGB bulb to join,
 * discovers it with ZDO Match_Desc, binds On/Off + Level + ColorControl
 * clusters, then drives it from serial-line commands sent by a daemon on the
 * host:
 *
 *   RUN  -> on, full brightness, cyan
 *   DONE -> on, full brightness, green
 *   ATTN -> on, full brightness, amber, blinking
 *   IDLE -> off
 *   PAIR -> re-open the network for joining (180 s)
 *   SCAN -> re-run device discovery + binding
 *   HELP -> print the command list
 *
 * Based on the esp-zigbee-sdk color_dimmer_switch example (Espressif,
 * LicenseRef-Included); serial input and blink logic are ours (MIT).
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

#include "esp_check.h"
#include "esp_err.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "freertos/FreeRTOS.h"
#include "nvs_flash.h"

#include "esp_zigbee.h"
#include "ezbee/zha.h"

#include "agent_status_light.h"
#include "display.h"

static const char *TAG = "AGENT-LIGHT";

/* ZCL hue is 0..254 over 0..360 degrees. */
/* Baseline lamp: fixed white the bulb holds whenever no agent needs attention.
 * Tune with the CT / LVL serial commands; defaults live here. */
#define BASE_MIREDS 370  /* 2700 K warm white            */
#define BASE_LEVEL  200  /* ZCL 0..254 (~78% brightness) */
#define HUE_RED    0     /* attention flash              */
#define SAT_FULL   254
#define ALERT_MS   1000  /* attention flash hold, ms     */

static volatile uint16_t g_base_mireds = BASE_MIREDS;
static volatile uint8_t  g_base_level  = BASE_LEVEL;
static volatile uint8_t  g_alert_hue   = HUE_RED;
static volatile uint8_t  g_alert_sat   = SAT_FULL;
static volatile uint16_t g_alert_ms    = ALERT_MS;

/* Settings live in NVS namespace "asl" so they survive reboots and reflashes.
 * The zigbee lock is held nowhere around these globals: the serial task writes,
 * esp_timer callbacks read. Every field is an aligned u8/u16 (single lbu/sh on
 * RV32), each is range-checked on both paths, and a mixed old/new tuple across
 * fields is harmless. */
typedef struct { uint16_t mireds, ms; uint8_t level, hue, sat; } cfg_t;
static cfg_t g_last_saved = { .mireds = BASE_MIREDS, .ms = ALERT_MS,
                              .level = BASE_LEVEL, .hue = HUE_RED, .sat = SAT_FULL };

static void cfg_save(void)
{
    const cfg_t now = { .mireds = g_base_mireds, .level = g_base_level,
                        .hue = g_alert_hue, .sat = g_alert_sat, .ms = g_alert_ms };
    if (memcmp(&now, &g_last_saved, sizeof(now)) == 0) {
        return; /* no-op saves (reconnect replays) never touch flash */
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open("asl", NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = nvs_set_u16(h, "mireds", now.mireds);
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
    uint16_t v;
    uint8_t  b;
    if (nvs_get_u16(h, "mireds", &v) == ESP_OK && v >= 140 && v <= 600) g_base_mireds = v;
    if (nvs_get_u8(h, "level", &b) == ESP_OK && b <= 254) g_base_level = b;
    if (nvs_get_u8(h, "a_hue", &b) == ESP_OK && b <= 254) g_alert_hue = b;
    if (nvs_get_u8(h, "a_sat", &b) == ESP_OK && b <= 254) g_alert_sat = b;
    if (nvs_get_u16(h, "a_ms", &v) == ESP_OK && v >= 100 && v <= 60000) g_alert_ms = v;
    nvs_close(h);
    g_last_saved = (cfg_t){ .mireds = g_base_mireds, .level = g_base_level,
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

static volatile bool      g_bulb_bound = false;
static esp_timer_handle_t g_retry_timer = NULL;
static esp_timer_handle_t g_apply_timer = NULL;
static esp_timer_handle_t g_red_timer   = NULL;

/* ---------- ZCL command senders (call with the zigbee lock held) ---------- */

static void send_off(void)
{
    ezb_zcl_on_off_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
    };
    ezb_zcl_on_off_off_cmd_req(&cmd);
}

static void send_on_base(void)
{
    ezb_zcl_level_move_to_level_with_on_off_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
        .payload  = { .level = g_base_level, .transition_time = 0 },
    };
    ezb_zcl_level_move_to_level_with_on_off_cmd_req(&cmd);
}

static void send_white(uint16_t transition_ds)
{
    ezb_zcl_color_control_move_to_color_temperature_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
        .payload  = { .color_temperature_mireds = g_base_mireds, .transition_time = transition_ds },
    };
    ezb_zcl_color_control_move_to_color_temperature_cmd_req(&cmd);
}

static void send_alert(uint16_t transition_ds)
{
    ezb_zcl_color_control_move_to_hue_and_saturation_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
        .payload  = { .hue = g_alert_hue, .saturation = g_alert_sat, .transition_time = transition_ds },
    };
    ezb_zcl_color_control_move_to_hue_and_saturation_cmd_req(&cmd);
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

/* Idle rows stay visible without keeping the bulb on. */
static bool any_non_idle(void)
{
    for (int i = 0; i < g_nsessions; i++) {
        if (g_sessions[i].st != ST_IDLE) {
            return true;
        }
    }
    return false;
}

/* The bulb holds red if a row failed and white for other non-idle rows. */
static bool any_error(void)
{
    for (int i = 0; i < g_nsessions; i++) {
        if (g_sessions[i].st == ST_ERR) {
            return true;
        }
    }
    return false;
}

static void bulb_apply(void)
{
    if (!g_bulb_bound) {
        return;
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (!any_non_idle()) {
        send_off();
    } else if (any_error()) {
        send_on_base();
        send_alert(2); /* hold the alert color while an error row is live */
    } else {
        send_on_base();
        send_white(2);
    }
    esp_zigbee_lock_release();
}

/* ---------------- Attention flash: red for 1 s, then back to white --------- */

static void red_restore_cb(void *arg)
{
    (void)arg;
    if (!g_bulb_bound) {
        return;
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (!any_non_idle()) {
        send_off();
    } else if (any_error()) {
        send_alert(3); /* an error row is live: back to the alert color, not white */
    } else {
        send_white(3); /* fade back over 0.3 s */
    }
    esp_zigbee_lock_release();
}

static void attention_flash(void)
{
    if (!g_bulb_bound) {
        return;
    }
    if (g_red_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = red_restore_cb, .name = "red" };
        if (esp_timer_create(&args, &g_red_timer) != ESP_OK) {
            g_red_timer = NULL;
            return;
        }
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    send_on_base(); /* works from a cold (off) bulb too */
    send_alert(1);    /* fade to the alert color over 0.1 s */
    esp_zigbee_lock_release();
    esp_timer_stop(g_red_timer); /* ignore NOT_RUNNING; restarts the hold */
    esp_timer_start_once(g_red_timer, (uint64_t)g_alert_ms * 1000);
}

static void render_screen(void)
{
    display_render(display_count(g_sessions, g_nsessions));
}

/* Re-assert the bulb state from a timer context (safe with the lock). */
static void apply_timer_cb(void *arg)
{
    (void)arg;
    bulb_apply();
}

static void apply_deferred(uint64_t delay_us)
{
    if (g_apply_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = apply_timer_cb, .name = "apply" };
        if (esp_timer_create(&args, &g_apply_timer) != ESP_OK) {
            return;
        }
    }
    esp_timer_stop(g_apply_timer); /* ignore NOT_RUNNING */
    esp_timer_start_once(g_apply_timer, delay_us);
}

/* ---------------- Discovery + binding (from the SDK example) --------------- */

static void zdo_bind_result_cb(const ezb_zdp_bind_req_result_t *result, void *user_ctx)
{
    if (result->error == EZB_ERR_NONE && result->rsp && result->rsp->status == EZB_ZDP_STATUS_SUCCESS) {
        ESP_LOGI(TAG, "Bound cluster for color bulb");
    } else {
        ESP_LOGW(TAG, "Bind failed (err 0x%04x)", result->error);
    }
}

static void zdo_bind_bulb(uint16_t dst_short_addr, uint8_t dst_ep)
{
    ezb_zdo_bind_req_t bind_req = {
        .dst_nwk_addr = ezb_get_short_address(),
        .field =
            {
                .src_ep        = ASL_ENDPOINT_ID,
                .dst_addr_mode = EZB_ADDR_MODE_EXT,
                .dst_ep        = dst_ep,
            },
        .cb       = zdo_bind_result_cb,
        .user_ctx = NULL,
    };
    ezb_get_extended_address(&bind_req.field.src_addr);
    if (ezb_address_extended_by_short(dst_short_addr, &bind_req.field.dst_addr.extended_addr) != EZB_ERR_NONE) {
        ESP_LOGE(TAG, "No ext address for bulb 0x%04x", dst_short_addr);
        return;
    }
    bind_req.field.cluster_id = EZB_ZCL_CLUSTER_ID_ON_OFF;
    ezb_zdo_bind_req(&bind_req);
    bind_req.field.cluster_id = EZB_ZCL_CLUSTER_ID_LEVEL;
    ezb_zdo_bind_req(&bind_req);
    bind_req.field.cluster_id = EZB_ZCL_CLUSTER_ID_COLOR_CONTROL;
    ezb_zdo_bind_req(&bind_req);

    g_bulb_bound = true;
    apply_deferred(1000 * 1000); /* let the binds land, then apply the current bulb state */
}

static void zdo_match_result_cb(const ezb_zdo_match_desc_req_result_t *result, void *user_ctx)
{
    if (result->error == EZB_ERR_NONE && result->rsp && result->rsp->status == EZB_ZDP_STATUS_SUCCESS &&
        result->rsp->match_length > 0 && result->rsp->match_list) {
        ESP_LOGI(TAG, "Found color bulb at 0x%04x ep %u", result->rsp->nwk_addr_of_interest, result->rsp->match_list[0]);
        zdo_bind_bulb(result->rsp->nwk_addr_of_interest, result->rsp->match_list[0]);
    }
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

/* Retry discovery every 5 s until one bulb is bound. Runs in esp_timer
 * context, so take the stack lock around the ZDO request. */
static void retry_cb(void *arg)
{
    (void)arg;
    if (g_bulb_bound) {
        return;
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    zdo_find_bulb();
    esp_zigbee_lock_release();
    esp_timer_start_once(g_retry_timer, 5 * 1000 * 1000);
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
            asl_session_t *previous = session_find(id);
            bool enters_attention = state == ST_ATTN && (!previous || previous->st != ST_ATTN);
            session_touch(id, state, title);
            if (enters_attention) {
                attention_flash();
            } else if (state != ST_ATTN) {
                bulb_apply();
            }
        } else if (is_drop) {
            session_drop(id);
            bulb_apply();
        } else {
            session_touch(id, is_attn ? ST_ATTN : (is_err ? ST_ERR : (is_done ? ST_DONE : ST_RUN)), NULL);
            if (is_attn) {
                attention_flash();
            } else {
                bulb_apply();
            }
        }
        render_screen();
    } else if (strcmp(cmd, "IDLE") == 0 || strcmp(cmd, "CLEAR") == 0) {
        g_nsessions = 0;
        bulb_apply();
        render_screen();
    } else if (strcmp(cmd, "USAGE") == 0) {
        // Older daemons still send token totals. The tower does not show them.
        return;
    } else if (strcmp(cmd, "WHITE") == 0) {
        if (g_bulb_bound) {
            esp_zigbee_lock_acquire(portMAX_DELAY);
            send_on_base();
            send_white(0);
            esp_zigbee_lock_release();
        }
    } else if (strcmp(cmd, "CT") == 0) {
        int v = (int)parse_int(next_tok(&rest));
        if (v >= 140 && v <= 600) {
            g_base_mireds = (uint16_t)v;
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
            apply_deferred(0); /* an error hold repaints now; no wait for the next event */
            cfg_save();
            ESP_LOGI(TAG, "Alert: hue %d/254 sat %d/254 for %d ms (hue: 0 red, 21 orange, 85 green, 170 blue, 210 purple)",
                     h, s, ms);
        } else {
            ESP_LOGW(TAG, "ALERT wants: <hue 0-254> <sat 0-254> <ms 100-60000>");
        }
    } else if (strcmp(cmd, "PAIR") == 0) {
        esp_zigbee_lock_acquire(portMAX_DELAY);
        ezb_bdb_open_network(180);
        esp_zigbee_lock_release();
        ESP_LOGI(TAG, "Network open for joining: 180 s");
    } else if (strcmp(cmd, "SCAN") == 0) {
        esp_zigbee_lock_acquire(portMAX_DELAY);
        g_bulb_bound = false;
        zdo_find_bulb();
        esp_zigbee_lock_release();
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
                       "| WHITE | CT<mired> | LVL<0-254> | ALERT <hue> <sat> <ms> | PAIR | SCAN");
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
            ESP_LOGI(TAG, "Forming a network (coordinator, factory-new: %d)", ezb_bdb_is_factory_new());
            ezb_bdb_start_top_level_commissioning(EZB_BDB_MODE_NETWORK_FORMATION);
        } else {
            ESP_LOGW(TAG, "Initialization failed (0x%02x)", status);
        }
    } break;
    case EZB_BDB_SIGNAL_FORMATION:
    case EZB_BDB_SIGNAL_STEERING: {
        ezb_bdb_comm_status_t status = *(ezb_bdb_comm_status_t *)ezb_app_signal_get_params(app_signal);
        if (status == EZB_BDB_STATUS_SUCCESS) {
            ESP_LOGI(TAG, "Network ready: PAN 0x%04hx, channel %d, short addr 0x%04hx", ezb_nwk_get_panid(),
                     ezb_nwk_get_current_channel(), ezb_nwk_get_short_address());
            /* open the network for bulb joins and keep retrying discovery */
            ezb_bdb_open_network(180);
            if (g_retry_timer != NULL) {
                esp_timer_start_once(g_retry_timer, 2 * 1000 * 1000);
            }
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

    display_init();
    render_screen();

    ESP_LOGI(TAG, "agent-status-light pass 4: session board + bulb baseline");
    serial_init();
    xTaskCreate(zigbee_task, "Zigbee_main", 4096, NULL, 5, NULL);
    xTaskCreate(serial_task, "serial_cmd", 4096, NULL, 6, NULL);
}
