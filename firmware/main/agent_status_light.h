/* agent-status-light: ESP32-C6 Zigbee coordinator driving one RGB bulb from agent state.
 * SPDX-License-Identifier: MIT */
#pragma once

#define ASL_ENDPOINT_ID (1)

/* Scan all 2.4 GHz Zigbee channels during formation. */
#define ASL_CHANNEL_MASK_ALL (0x07FFF800U)

#define ASL_MANUFACTURER_NAME "\x09" "JADEFUNG"
#define ASL_MODEL_IDENTIFIER  "\x12" "agent-status-light"

/* Serial protocol (one line per command):
 *   NEW <id> <title>   add/rename a session, state = running
 *   RUN|DONE|ATTN|ERR <id> set a session's state (bare forms act on id "main")
 *   DROP <id>          remove a session
 *   CLEAR | IDLE       drop all sessions
 *   USAGE <tokens_24h> <rate_x10> header row: all-session tokens for the
 *                    last 24 h, and current tokens/s x10. The daemon
 *                    derives both from per-session TOK reports.
 *   WHITE | CT <mired> | LVL <0-254>   lamp baseline
 *   ALERT <hue 0-254> <sat 0-254> <ms 100-60000>
 *                    alert color and hold time (flash + error hold).
 *                    hue: 0 red, 21 orange, 85 green, 170 blue, 210 purple.
 *                    CT/LVL/ALERT settings persist in NVS ("asl").
 *   PAIR | SCAN | HELP
 *
 * Screen colour code: white = idle/finished, blue = running,
 * green = needs attention, red = error.
 */

/* The agent state the light mirrors. Shared with display.c. */
typedef enum {
    ST_IDLE,
    ST_RUN,
    ST_DONE,
    ST_ATTN,
    ST_ERR,
} agent_state_t;

/* One tracked agent session. Shared with display.c. */
#define ASL_MAX_SESSIONS 12
#define ASL_ID_LEN       8
#define ASL_TITLE_LEN    32

typedef struct {
    char          id[ASL_ID_LEN + 1];
    char          title[ASL_TITLE_LEN + 1];
    agent_state_t st;
    uint32_t      seq; /* bumped on every state change; the sort key */
} asl_session_t;
