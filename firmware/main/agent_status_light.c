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
#include <string.h>
#include <ctype.h>

#include "esp_check.h"
#include "esp_err.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "nvs_flash.h"

#include "esp_zigbee.h"
#include "ezbee/zha.h"

#include "agent_status_light.h"
#include "display.h"

static const char *TAG = "AGENT-LIGHT";

/* ZCL hue is 0..254 over 0..360 degrees. */
#define HUE_CYAN   127 /* 180 deg: the agent is working */
#define HUE_GREEN  85  /* 120 deg: the run is finished  */
#define HUE_AMBER  21  /*  30 deg: needs attention      */
#define SAT_FULL   254

static volatile agent_state_t g_state       = ST_IDLE;
static volatile bool          g_bulb_bound  = false;
static volatile bool          g_join_open   = false;
static bool                   g_blink_level = false;
static esp_timer_handle_t     g_blink_timer = NULL;
static esp_timer_handle_t     g_retry_timer = NULL;
static esp_timer_handle_t     g_apply_timer = NULL;

/* ---------- ZCL command senders (call with the zigbee lock held) ---------- */

static void send_off(void)
{
    ezb_zcl_on_off_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
    };
    ezb_zcl_on_off_off_cmd_req(&cmd);
}

static void send_on_full(void)
{
    ezb_zcl_level_move_to_level_with_on_off_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
        .payload  = { .level = 0xFE, .transition_time = 0 },
    };
    ezb_zcl_level_move_to_level_with_on_off_cmd_req(&cmd);
}

static void send_hue(uint8_t hue)
{
    ezb_zcl_color_control_move_to_hue_and_saturation_cmd_t cmd = {
        .cmd_ctrl = { .dst_addr.addr_mode = EZB_ADDR_MODE_NONE, .src_ep = ASL_ENDPOINT_ID },
        .payload  = { .hue = hue, .saturation = SAT_FULL, .transition_time = 2 },
    };
    ezb_zcl_color_control_move_to_hue_and_saturation_cmd_req(&cmd);
}

/* Sends the Zigbee commands that encode a state. Safe from any task except the
 * zigbee main-loop context (takes the stack lock itself). */
static void apply_state(agent_state_t st)
{
    if (!g_bulb_bound) {
        ESP_LOGI(TAG, "No bulb bound yet: state %d queued", (int)st);
        return;
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    switch (st) {
    case ST_IDLE:
        send_off();
        break;
    case ST_RUN:
        send_on_full();
        send_hue(HUE_CYAN);
        break;
    case ST_DONE:
        send_on_full();
        send_hue(HUE_GREEN);
        break;
    case ST_ATTN:
        send_on_full();
        send_hue(HUE_AMBER);
        break;
    }
    esp_zigbee_lock_release();
    ESP_LOGI(TAG, "Applied state %d to bulb", (int)st);
}

/* Repaint the LCD from current globals. Safe from any task (display_render
 * locks internally). */
static void render_screen(void)
{
    display_render(g_state, NULL, g_bulb_bound, g_join_open);
}

/* ---------------- ATTN blink: on/off toggle every 800 ms ------------------- */

static void blink_cb(void *arg)
{
    (void)arg;
    if (!g_bulb_bound || g_state != ST_ATTN) {
        return;
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (g_blink_level) {
        send_off();
    } else {
        send_on_full();
    }
    g_blink_level = !g_blink_level;
    esp_zigbee_lock_release();
}

static void blink_start(void)
{
    if (g_blink_timer == NULL) {
        const esp_timer_create_args_t args = { .callback = blink_cb, .name = "blink" };
        if (esp_timer_create(&args, &g_blink_timer) != ESP_OK) {
            g_blink_timer = NULL;
            return;
        }
    }
    g_blink_level = true; /* next blink sends Off, so the visible edge is a gap */
    esp_timer_start_periodic(g_blink_timer, 800 * 1000);
}

static void blink_stop(void)
{
    if (g_blink_timer != NULL) {
        esp_timer_stop(g_blink_timer);
    }
}

/* Apply the current state from a timer context (safe with the lock). */
static void apply_timer_cb(void *arg)
{
    (void)arg;
    apply_state(g_state);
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
    apply_deferred(1000 * 1000); /* let the binds land, then show current state */
    if (g_state == ST_ATTN) {
        blink_start();
    }
    render_screen();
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

static void set_state(agent_state_t st)
{
    g_state = st;
    if (st == ST_ATTN) {
        blink_start();
        apply_state(st); /* set amber immediately; blink adds the gaps */
    } else {
        blink_stop();
        apply_state(st);
    }
    render_screen();
}

static void handle_line(char *line)
{
    /* trim whitespace, uppercase */
    char cmd[16];
    int  n = 0;
    while (*line && n < (int)sizeof(cmd) - 1) {
        if (!isspace((unsigned char)*line)) {
            cmd[n++] = (char)toupper((unsigned char)*line);
        }
        line++;
    }
    cmd[n] = '\0';
    if (n == 0) {
        return;
    }
    if (strcmp(cmd, "RUN") == 0) {
        set_state(ST_RUN);
    } else if (strcmp(cmd, "DONE") == 0) {
        set_state(ST_DONE);
    } else if (strcmp(cmd, "ATTN") == 0) {
        set_state(ST_ATTN);
    } else if (strcmp(cmd, "IDLE") == 0) {
        set_state(ST_IDLE);
    } else if (strcmp(cmd, "PAIR") == 0) {
        esp_zigbee_lock_acquire(portMAX_DELAY);
        ezb_bdb_open_network(180);
        esp_zigbee_lock_release();
        g_join_open = true;
        render_screen();
        ESP_LOGI(TAG, "Network open for joining: 180 s");
    } else if (strcmp(cmd, "SCAN") == 0) {
        esp_zigbee_lock_acquire(portMAX_DELAY);
        g_bulb_bound = false;
        zdo_find_bulb();
        esp_zigbee_lock_release();
    } else if (strcmp(cmd, "HELP") == 0) {
        ESP_LOGI(TAG, "Commands: RUN DONE ATTN IDLE PAIR SCAN");
    } else {
        ESP_LOGW(TAG, "Unknown command: %s", cmd);
    }
}

static void serial_task(void *arg)
{
    (void)arg;
    char line[64];
    while (fgets(line, sizeof(line), stdin) != NULL) {
        handle_line(line);
    }
    vTaskDelete(NULL);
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
            g_join_open = true;
            if (g_retry_timer != NULL) {
                esp_timer_start_once(g_retry_timer, 2 * 1000 * 1000);
            }
            render_screen();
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

    const esp_timer_create_args_t retry_args = { .callback = retry_cb, .name = "retry" };
    ESP_ERROR_CHECK(esp_timer_create(&retry_args, &g_retry_timer));

    display_init();
    render_screen();

    ESP_LOGI(TAG, "agent-status-light pass 2: coordinator + bulb + LCD");
    xTaskCreate(zigbee_task, "Zigbee_main", 4096, NULL, 5, NULL);
    xTaskCreate(serial_task, "serial_cmd", 4096, NULL, 6, NULL);
}
