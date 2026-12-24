#ifndef TOWER_LED_FRAME_H
#define TOWER_LED_FRAME_H

#include <stdint.h>
#include <string.h>

/* SKC6812RGBW: GRBW x 3 pixels. Status uses one color per pixel. */
#define FRAME_BYTES        12
#define PIX_D1_RED          1
#define PIX_D1_BLUE         2
#define PIX_D1_WHITE        3
#define PIX_D2_GREEN        4
#define PIX_D2_WHITE        7
#define PIX_D3_RED          9
#define PIX_D3_BLUE        10
#define PIX_D3_WHITE       11
#define MAX_STATUS_LEVEL  128
#define MAX_LAMP_LEVEL     63
#define PARSE_MAX_VALUE  6000u

static uint8_t parse_u16(const char *line, uint8_t *pos, uint16_t *out) {
  uint16_t v = 0;
  uint8_t digits = 0;
  char c;
  while ((c = line[*pos]) >= '0' && c <= '9') {
    if (v > PARSE_MAX_VALUE) return 0;
    v = v * 10u + (uint8_t)(c - '0');
    (*pos)++;
    digits = 1;
  }
  if (!digits) return 0;
  *out = v;
  return 1;
}

static uint8_t parse_status_frame(uint8_t *frame, const char *line) {
  uint8_t pos = 2, inverted = 0;
  uint16_t r, g, b;
  if (!parse_u16(line, &pos, &r) || line[pos++] != ' ') return 0;
  if (!parse_u16(line, &pos, &g) || line[pos++] != ' ') return 0;
  if (!parse_u16(line, &pos, &b)) return 0;
  if (line[pos]) {
    if (line[pos++] != ' ' || (line[pos] != '0' && line[pos] != '1') || line[pos + 1]) return 0;
    inverted = line[pos] == '1';
  }
  memset(frame, 0, FRAME_BYTES);
  frame[inverted ? PIX_D1_RED : PIX_D3_RED] = r > MAX_STATUS_LEVEL ? MAX_STATUS_LEVEL : (uint8_t)r;
  frame[PIX_D2_GREEN] = g > MAX_STATUS_LEVEL ? MAX_STATUS_LEVEL : (uint8_t)g;
  frame[inverted ? PIX_D3_BLUE : PIX_D1_BLUE] = b > MAX_STATUS_LEVEL ? MAX_STATUS_LEVEL : (uint8_t)b;
  return 1;
}

static void parse_lamp_frame(uint8_t *frame, uint16_t level) {
  uint8_t white = level > MAX_LAMP_LEVEL ? MAX_LAMP_LEVEL : (uint8_t)level;
  memset(frame, 0, FRAME_BYTES);
  frame[PIX_D1_WHITE] = frame[PIX_D2_WHITE] = frame[PIX_D3_WHITE] = white;
}

#endif
