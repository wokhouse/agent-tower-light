#include <math.h>
#include <stdbool.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "agent_status_light.h"
#include "display.h"

#define ESP_LOGI(tag, ...)
#define ESP_LOGW(tag, ...)
#define ESP_LOGE(tag, ...)
#define portMAX_DELAY 0
#define EZB_ERR_NONE 0
#define EZB_ZDP_STATUS_SUCCESS 0
#define EZB_AF_HA_PROFILE_ID 0x0104
#define EZB_ADDR_MODE_SHORT 2
#define EZB_ADDRESS_SHORT(addr) ((ezb_address_t){ .addr_mode = EZB_ADDR_MODE_SHORT, .u.short_addr = (addr) })
#define EZB_ZCL_CLUSTER_ID_ON_OFF 6
#define EZB_ZCL_CLUSTER_ID_LEVEL 8
#define EZB_ZCL_CLUSTER_ID_COLOR_CONTROL 0x0300

typedef int ezb_err_t;
typedef uint16_t ezb_shortaddr_t;
typedef void *esp_timer_handle_t;
typedef struct { int addr_mode; union { uint16_t short_addr; } u; } ezb_address_t;
static bool ezb_address_is_short(const ezb_address_t *addr, ezb_shortaddr_t value)
{ return addr->addr_mode == EZB_ADDR_MODE_SHORT && addr->u.short_addr == value; }
typedef struct { ezb_address_t dst_addr; uint8_t dst_ep, src_ep; } ezb_zcl_cluster_cmd_ctrl_t;
typedef int ezb_zcl_core_action_callback_id_t;
#define EZB_ZCL_CORE_READ_ATTR_RSP_CB_ID 1
#define EZB_ZCL_STATUS_SUCCESS 0
#define EZB_ZCL_ATTR_ON_OFF_ON_OFF_ID 0
#define EZB_ZCL_ATTR_LEVEL_CURRENT_LEVEL_ID 0
#define EZB_ZCL_ATTR_COLOR_CONTROL_COLOR_MODE_ID 8
#define EZB_ZCL_ATTR_COLOR_CONTROL_CURRENT_X_ID 3
#define EZB_ZCL_ATTR_COLOR_CONTROL_CURRENT_Y_ID 4
#define EZB_ZCL_ATTR_COLOR_CONTROL_COLOR_TEMPERATURE_MIREDS_ID 7
#define EZB_ZCL_ATTR_TYPE_BOOL 0x10
#define EZB_ZCL_ATTR_TYPE_UINT8 0x20
#define EZB_ZCL_ATTR_TYPE_UINT16 0x21
#define EZB_ZCL_ATTR_TYPE_ENUM8 0x30

typedef struct {
    struct { ezb_address_t dst_addr; uint8_t dst_ep, src_ep; uint16_t cluster_id; } cmd_ctrl;
    struct { uint8_t attr_number; uint16_t *attr_field; } payload;
} ezb_zcl_read_attr_cmd_t;
typedef struct { ezb_address_t src_addr; uint8_t src_ep, dst_ep; uint16_t cluster_id; } ezb_zcl_cmd_hdr_t;
typedef struct read_var {
    uint16_t attr_id;
    uint8_t status, attr_type;
    const void *attr_value;
    struct read_var *next;
} ezb_zcl_read_attr_rsp_variable_t;
typedef struct {
    struct { const ezb_zcl_cmd_hdr_t *header; ezb_zcl_read_attr_rsp_variable_t *variables; } in;
} ezb_zcl_cmd_read_attr_rsp_message_t;
static int ezb_zcl_read_attr_cmd_req(const ezb_zcl_read_attr_cmd_t *cmd)
{
    printf("read short=%04x ep=%u cluster=%04x\n", cmd->cmd_ctrl.dst_addr.u.short_addr,
           cmd->cmd_ctrl.dst_ep, cmd->cmd_ctrl.cluster_id);
    return EZB_ERR_NONE;
}
typedef struct {
    ezb_zcl_cluster_cmd_ctrl_t cmd_ctrl;
    struct { uint8_t level; uint16_t transition_time; } payload;
} ezb_zcl_level_move_to_level_with_on_off_cmd_t;
typedef struct {
    ezb_zcl_cluster_cmd_ctrl_t cmd_ctrl;
    struct { uint16_t color_temperature_mireds, transition_time; } payload;
} ezb_zcl_color_control_move_to_color_temperature_cmd_t;
typedef struct {
    ezb_zcl_cluster_cmd_ctrl_t cmd_ctrl;
    struct { uint16_t color_x, color_y, transition_time; } payload;
} ezb_zcl_color_control_move_to_color_cmd_t;

static void record(const char *name, ezb_zcl_cluster_cmd_ctrl_t ctrl)
{
    if (ctrl.dst_addr.addr_mode == EZB_ADDR_MODE_SHORT && ctrl.src_ep == ASL_ENDPOINT_ID) {
        printf("%s short=%04x ep=%u\n", name, ctrl.dst_addr.u.short_addr, ctrl.dst_ep);
    } else {
        printf("%s not unicast\n", name);
    }
}

typedef struct { ezb_zcl_cluster_cmd_ctrl_t cmd_ctrl; } ezb_zcl_on_off_cmd_t;
static int ezb_zcl_on_off_off_cmd_req(const ezb_zcl_on_off_cmd_t *cmd)
{
    record("off", cmd->cmd_ctrl);
    return EZB_ERR_NONE;
}

static int send_error;
static int ezb_zcl_level_move_to_level_with_on_off_cmd_req(const ezb_zcl_level_move_to_level_with_on_off_cmd_t *cmd)
{
    record("level", cmd->cmd_ctrl);
    printf("level=%u transition=%u\n", cmd->payload.level, cmd->payload.transition_time);
    return send_error;
}
static int ezb_zcl_color_control_move_to_color_temperature_cmd_req(
    const ezb_zcl_color_control_move_to_color_temperature_cmd_t *cmd)
{ record("white", cmd->cmd_ctrl); return EZB_ERR_NONE; }
static int ezb_zcl_color_control_move_to_color_cmd_req(const ezb_zcl_color_control_move_to_color_cmd_t *cmd)
{
    record("xy alert", cmd->cmd_ctrl);
    printf("x=%u y=%u transition=%u\n", cmd->payload.color_x, cmd->payload.color_y, cmd->payload.transition_time);
    return EZB_ERR_NONE;
}

typedef struct {
    uint16_t status, nwk_addr_of_interest;
    uint8_t match_length, *match_list;
} match_response_t;
typedef struct { int error; match_response_t *rsp; } ezb_zdo_match_desc_req_result_t;
typedef struct {
    uint16_t dst_nwk_addr;
    struct { uint16_t nwk_addr_of_interest, profile_id, num_in_clusters, num_out_clusters, *cluster_list; } field;
    void (*cb)(const ezb_zdo_match_desc_req_result_t *, void *);
    void *user_ctx;
} ezb_zdo_match_desc_req_t;
static int ezb_zdo_match_desc_req(const ezb_zdo_match_desc_req_t *req) { puts("scan"); return EZB_ERR_NONE; }

#define EZB_ZDO_SIGNAL_SKIP_STARTUP 1
#define EZB_BDB_SIGNAL_DEVICE_FIRST_START 2
#define EZB_BDB_SIGNAL_DEVICE_REBOOT 3
#define EZB_BDB_SIGNAL_FORMATION 4
#define EZB_BDB_SIGNAL_STEERING 5
#define EZB_BDB_STATUS_SUCCESS 0
#define EZB_BDB_MODE_INITIALIZATION 1
#define EZB_BDB_MODE_NETWORK_FORMATION 2
typedef int ezb_app_signal_type_t;
typedef int ezb_bdb_comm_status_t;
typedef struct { ezb_app_signal_type_t type; ezb_bdb_comm_status_t status; } ezb_app_signal_t;
static ezb_app_signal_type_t ezb_app_signal_get_type(const ezb_app_signal_t *s) { return s->type; }
static const void *ezb_app_signal_get_params(const ezb_app_signal_t *s) { return &s->status; }
static bool ezb_bdb_is_factory_new(void) { return false; }
static int ezb_bdb_start_top_level_commissioning(int mode) { puts("commission"); return EZB_ERR_NONE; }
static bool retry_armed, read_armed;
static int64_t fake_now;
static int64_t esp_timer_get_time(void) { return fake_now; }
static int esp_timer_stop(esp_timer_handle_t timer)
{
    *(bool *)timer = false;
    return 0;
}
static int esp_timer_start_once(esp_timer_handle_t timer, uint64_t delay)
{
    bool *armed = timer;
    if (!*armed) {
        *armed = true;
        puts(armed == &retry_armed ? "timer-start" : "read-timeout-start");
    }
    return 0;
}
static bool lock_available = true, lock_held;
static bool esp_zigbee_lock_acquire(int timeout)
{
    if (!lock_available || lock_held) {
        return false;
    }
    lock_held = true;
    return true;
}
static void esp_zigbee_lock_release(void)
{
    if (!lock_held) {
        puts("lock released without acquisition");
    }
    lock_held = false;
}
#define BREATHE_US (2 * 1000 * 1000)
#define BREATHE_STEP_US (200 * 1000)
#define SAT_FULL 254
static bool apply_due;
static void apply_deferred(uint64_t delay) { apply_due = true; }
static uint8_t g_base_level = 64, g_alert_hue, g_alert_sat = SAT_FULL;
static uint16_t g_base_mireds = 370, g_alert_ms = 5000;
static _Atomic uint32_t g_base_xy;

static asl_session_t g_sessions[ASL_MAX_SESSIONS];
static int g_nsessions;

tower_counts_t display_count(const asl_session_t *sessions, int count)
{
    tower_counts_t counts = {0};
    for (int i = 0; i < count; ++i) {
        counts.band[TOWER_WORKING] += sessions[i].st == ST_RUN;
    }
    return counts;
}

void display_render(tower_counts_t counts) { (void)counts; }

#include "bulb_under_test.h"

int main(int argc, char **argv)
{
    if (argc != 2) {
        return 2;
    }
    bool recover = !strcmp(argv[1], "recover");
    bool recover_poll = !strcmp(argv[1], "recover-poll");
    bool candle = !strcmp(argv[1], "candle");
    bool rgb_white = !strcmp(argv[1], "rgb-white");
    bool custom_xy = !strcmp(argv[1], "custom-xy");
    bool error_repeat = !strcmp(argv[1], "error-repeat");
    bool green_three = !strcmp(argv[1], "green-three");
    if (candle || rgb_white || custom_xy || error_repeat || green_three || !strcmp(argv[1], "control") || !strcmp(argv[1], "lock-failed") || recover || recover_poll) {
        bulb_apply();
        uint8_t endpoint = 3;
        match_response_t response = { .nwk_addr_of_interest = 0x94f8, .match_length = 1, .match_list = &endpoint };
        const ezb_zdo_match_desc_req_result_t result = { .rsp = &response };
        zdo_match_result_cb(&result, NULL);
        if (green_three) {
            bulb_flash(LAMP_GREEN);
            const int64_t boundaries[] = {2000000, 3000000, 5000000, 6000000, 8000000, 9000000};
            for (size_t i = 0; i < sizeof(boundaries) / sizeof(*boundaries); ++i) {
                fake_now = boundaries[i] - 1;
                bulb_tick(NULL);
                fake_now = boundaries[i];
                printf("t=%lld\n", (long long)fake_now);
                bulb_tick(NULL);
            }
            fake_now = 12000000;
            bulb_tick(NULL);
            return 0;
        }
        if (error_repeat) {
            g_sessions[0].st = ST_ATTN;
            g_sessions[1].st = ST_ERR;
            g_nsessions = 2;
            puts("red start");
            render_screen();
            bulb_flash(LAMP_RED); /* daemon notification after the row update */
            fake_now = 1999999;
            bulb_tick(NULL);
            ++fake_now;
            puts("off gap");
            bulb_tick(NULL);
            fake_now = 2500000;
            g_nsessions = 1; /* The error clears, but attention remains. */
            render_screen();
            bulb_flash(LAMP_GREEN);
            fake_now = 2999999;
            bulb_tick(NULL);
            ++fake_now;
            puts("red repeat");
            bulb_tick(NULL);
            fake_now = 17000000;
            puts("still repeats");
            bulb_tick(NULL);
            puts("last alert cleared");
            g_nsessions = 0;
            render_screen();
            fake_now += 13000000;
            bulb_tick(NULL);
            return 0;
        }
        if (custom_xy) {
            g_base_xy = (20336u << 16) | 24939u;
            g_base_level = 13;
            bulb_apply();
            bulb_flash(LAMP_GREEN);
            fake_now += 9000000;
            bulb_tick(NULL);
            return 0;
        }
        if (rgb_white) {
            g_base_mireds = 0;
            g_base_level = 1;
            bulb_apply();
            bulb_flash(LAMP_GREEN);
            fake_now += 9000000;
            bulb_tick(NULL);
            return 0;
        }
        if (candle) {
            g_base_mireds = 556;
            bulb_apply();
            return 0;
        }
        if (!strcmp(argv[1], "lock-failed")) {
            lock_available = false;
            bulb_apply();
            return 0;
        }
        if (recover || recover_poll) {
            g_retry_timer = &retry_armed;
            g_bulb_read_timer = &read_armed;
            if (recover) {
                send_error = 1;
                bulb_apply();
            } else {
                retry_cb(NULL);
                uint8_t power = 1;
                ezb_zcl_read_attr_rsp_variable_t attr = {
                    .attr_type = EZB_ZCL_ATTR_TYPE_BOOL, .attr_value = &power,
                };
                ezb_zcl_cmd_hdr_t hdr = {
                    .src_addr = EZB_ADDRESS_SHORT(0x8888), .src_ep = 3,
                    .dst_ep = ASL_ENDPOINT_ID, .cluster_id = EZB_ZCL_CLUSTER_ID_ON_OFF,
                };
                ezb_zcl_cmd_read_attr_rsp_message_t message = { .in = { .header = &hdr, .variables = &attr } };
                bulb_action_handler(EZB_ZCL_CORE_READ_ATTR_RSP_CB_ID, &message);
                fake_now += BULB_READ_TIMEOUT_US;
                bulb_read_timeout(NULL);
            }
            if (retry_armed) {
                retry_cb(NULL);
            }
            send_error = 0;
            response.nwk_addr_of_interest = 0x6234;
            zdo_match_result_cb(&result, NULL);
            apply_timer_cb(NULL);
            return 0;
        }
        if (!apply_due) {
            puts("no target selected after successful discovery");
        }
        bulb_apply();
        g_bulb_flags = BULB_WORKING;
        bulb_apply();
        fake_now += BREATHE_US / 2;
        bulb_apply();
        fake_now += BREATHE_US / 2;
        bulb_apply();
        fake_now += BREATHE_US / 2;
        bulb_apply();
        bulb_flash(LAMP_GREEN);
        bulb_flash(LAMP_RED);
        g_bulb_flags = 0;
        fake_now += 1200000;
        bulb_apply();
        fake_now += 3800000;
        bulb_apply();
        return 0;
    }
    if (!strcmp(argv[1], "reboot")) {
        g_retry_timer = &retry_armed;
        const ezb_app_signal_t signal = { .type = EZB_BDB_SIGNAL_DEVICE_REBOOT };
        signal_handler(&signal);
        if (retry_armed) {
            retry_cb(NULL);
        }
        return 0;
    }
    return 2;
}
