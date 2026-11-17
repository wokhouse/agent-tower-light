/* agent-status-light: ESP32-C6 Zigbee coordinator driving one RGB bulb from agent state.
 * SPDX-License-Identifier: MIT */
#pragma once

#define ASL_ENDPOINT_ID (1)

/* Scan all 2.4 GHz Zigbee channels during formation. */
#define ASL_CHANNEL_MASK_ALL (0x07FFF800U)

#define ASL_MANUFACTURER_NAME "\x09" "JADEFUNG"
#define ASL_MODEL_IDENTIFIER  "\x12" "agent-status-light"

/* Serial protocol (line per command): RUN DONE ATTN IDLE SCAN PAIR HELP */

/* The agent state the light mirrors. Shared with display.c. */
typedef enum {
    ST_IDLE,
    ST_RUN,
    ST_DONE,
    ST_ATTN,
} agent_state_t;
