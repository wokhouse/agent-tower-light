#ifdef NDEBUG
#undef NDEBUG
#endif
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../led_frame.h"

int main(void) {
  uint8_t frame[FRAME_BYTES];
  assert(parse_status_frame(frame, "S 200 52 28"));
  const uint8_t upright[] = {0, 0, 28, 0, 52, 0, 0, 0, 0, 128, 0, 0};
  assert(memcmp(frame, upright, sizeof(frame)) == 0);
  assert(parse_status_frame(frame, "S 200 52 28 0"));
  assert(memcmp(frame, upright, sizeof(frame)) == 0);
  assert(parse_status_frame(frame, "S 200 52 28 1"));
  const uint8_t inverted[] = {0, 128, 0, 0, 52, 0, 0, 0, 0, 0, 28, 0};
  assert(memcmp(frame, inverted, sizeof(frame)) == 0);
  assert(!parse_status_frame(frame, "S 0 0 0 2"));
  assert(!parse_status_frame(frame, "S 0 0 0 1 extra"));
  assert(!parse_status_frame(frame, "S 0 0 0 "));
  assert(!parse_status_frame(frame, "S 0 0 99999999999 1"));
  assert(memcmp(frame, inverted, sizeof(frame)) == 0);
  parse_lamp_frame(frame, 255);
  const uint8_t white[] = {0, 0, 0, 63, 0, 0, 0, 63, 0, 0, 0, 63};
  assert(memcmp(frame, white, sizeof(frame)) == 0);
  puts("status brightness, reversed color positions, malformed input and white limit verified");
  return 0;
}
