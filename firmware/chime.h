#ifndef TOWER_CHIME_H
#define TOWER_CHIME_H

#include <stdint.h>

#define CHIME_HZ 15625u
#define CHIME_QUEUE 16u
#define CHIME_LEASE 12500u  /* 800 ms at the Timer2 sample rate */
#define CHIME_MIN_HZ 200u
#define CHIME_MAX_HZ 5000u
#define CHIME_MAX_MS 4000u

#ifdef __SDCC
#define CHIME_RAM __data
#define CHIME_QUEUE_RAM __xdata
#else
#define CHIME_RAM
#define CHIME_QUEUE_RAM
#define CHIME_LOCK() 0
#define CHIME_UNLOCK(was_enabled) ((void)(was_enabled))
#endif

enum { CHIME_OK, CHIME_BAD, CHIME_STATE, CHIME_FULL };

typedef struct {
  uint16_t samples;
  uint16_t lead, harmony, accent;
} chime_event;

static CHIME_QUEUE_RAM chime_event chime_queue[CHIME_QUEUE];
static CHIME_RAM volatile uint8_t chime_state = 'i'; /* idle, load, play, done, underrun, expired */
static CHIME_RAM volatile uint8_t chime_queued;
static CHIME_RAM uint8_t chime_head, chime_tail, chime_sealed;
static CHIME_RAM uint16_t chime_lease, chime_left;
static CHIME_RAM uint8_t chime_age;
static CHIME_RAM uint16_t lead_step, harmony_step, accent_step;
static CHIME_RAM uint16_t lead_phase, harmony_phase, accent_phase;

/* Called under the Timer2 lock, or after disabling the timer. */
static void chime_reset(void) {
  chime_state = 'i';
  chime_queued = chime_head = chime_tail = chime_sealed = 0;
  chime_left = 0;
}

/* Fold the high byte of a phase accumulator into a triangle. Each voice is
 * scaled separately so the first score voice stays in front of the accents. */
#define CHIME_VOICE(phase, step, shift, center) \
  if (step) { \
    phase += step; \
    wave = (uint8_t)(phase >> 8); \
    if (wave & 128u) wave ^= 255u; \
    mix += (wave >> shift) - center; \
  }

/* ISR hot path: no division, library calls, indefinite loop or USB calls. */
static inline uint8_t chime_tick(void) {
  CHIME_RAM uint8_t mix = 128, wave, edge;
  const CHIME_QUEUE_RAM chime_event *event;
  if (chime_state != 'p') return 128;
  if (!chime_left && !chime_queued) {
    chime_state = chime_sealed ? 'd' : 'u';
    return 128;
  }
  if (!chime_lease) {
    chime_state = 'e';
    chime_queued = 0;
    return 128;
  }
  --chime_lease;
  if (!chime_left) {
    event = &chime_queue[chime_head];
    chime_left = event->samples;
    lead_step = event->lead;
    harmony_step = event->harmony;
    accent_step = event->accent;
    chime_age = 0;
    lead_phase = harmony_phase = accent_phase = 0x4000;
    chime_head = (chime_head + 1u) & (CHIME_QUEUE - 1u);
    --chime_queued;
  }
  CHIME_VOICE(lead_phase, lead_step, 2, 16)
  CHIME_VOICE(harmony_phase, harmony_step, 3, 8)
  CHIME_VOICE(accent_phase, accent_step, 4, 4)
  /* Soft steps at both ends: midpoint, 1/4, 1/2, then the capped mix. */
  edge = chime_age;
  if (chime_left <= edge) edge = (uint8_t)(chime_left - 1u);
  --chime_left;
  if (chime_age < 32) ++chime_age;
  if (edge < 8) return 128;
  if (edge < 16) return 96 + (mix >> 2);
  if (edge < 32) return 64 + (mix >> 1);
  return mix;
}
#undef CHIME_VOICE

static uint16_t chime_phase_step(uint16_t hz) {
  return (uint16_t)(((uint32_t)hz * 65536UL + CHIME_HZ / 2u) / CHIME_HZ);
}

static uint8_t chime_number(const char *s, uint8_t *pos, uint16_t *out) {
  uint8_t digits = 0;
  char c;
  *out = 0;
  while ((c = s[*pos]) >= '0' && c <= '9') {
    if (++digits > 4) return 0;
    *out = *out * 10u + (uint8_t)(c - '0');
    ++*pos;
  }
  return digits != 0;
}

static uint8_t chime_pitch_valid(uint16_t hz) {
  return !hz || (hz >= CHIME_MIN_HZ && hz <= CHIME_MAX_HZ);
}

static uint8_t chime_add(const char *s) {
  uint8_t pos = 4, enabled;
  uint16_t ms, a, b, c;
  CHIME_QUEUE_RAM chime_event *event;
  if (!chime_number(s, &pos, &ms) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &a) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &b) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &c) || s[pos] ||
      !ms || ms > CHIME_MAX_MS || !chime_pitch_valid(a) ||
      !chime_pitch_valid(b) || !chime_pitch_valid(c) ||
      (!a && b) || (!b && c) || (b && b == a) || (c && (c == a || c == b))) return CHIME_BAD;
  if ((chime_state != 'l' && chime_state != 'p') || chime_sealed) return CHIME_STATE;
  if (chime_queued == CHIME_QUEUE) return CHIME_FULL;

  /* Only the foreground writes tail. Compute the event with Timer2 enabled,
   * then briefly lock it to publish; the ISR can consume, but not add slots. */
  event = &chime_queue[chime_tail];
  event->samples = (uint16_t)(((uint32_t)ms * 125u + 4u) / 8u);
  event->lead = chime_phase_step(a);
  event->harmony = chime_phase_step(b);
  event->accent = chime_phase_step(c);
  enabled = CHIME_LOCK();
  if (chime_state != 'l' && chime_state != 'p') {
    CHIME_UNLOCK(enabled);
    return CHIME_STATE;
  }
  chime_tail = (chime_tail + 1u) & (CHIME_QUEUE - 1u);
  ++chime_queued;
  CHIME_UNLOCK(enabled);
  return CHIME_OK;
}

static uint8_t chime_command(const char *s) {
  uint8_t enabled, result = CHIME_OK;
  if (s[0] != 'X' || s[1] != ' ' || !s[2]) return CHIME_BAD;
  if (s[2] == 'N' && s[3] == ' ') return chime_add(s);
  if (s[3]) return CHIME_BAD;
  enabled = CHIME_LOCK();
  switch (s[2]) {
    case 'B':
      if (chime_state == 'p') result = CHIME_STATE;
      else {
        chime_reset();
        chime_state = 'l';
      }
      break;
    case 'F':
      if (chime_state != 'p' && chime_state != 'l') result = CHIME_STATE;
      else chime_sealed = 1;
      break;
    case 'G':
      if (chime_state != 'l' || !chime_queued) result = CHIME_STATE;
      else {
        chime_lease = CHIME_LEASE;
        chime_state = 'p';
      }
      break;
    case 'K':
      if (chime_state == 'p') chime_lease = CHIME_LEASE;
      break;
    case 'S':
      chime_reset();
      break;
    default:
      result = CHIME_BAD;
  }
  CHIME_UNLOCK(enabled);
  return result;
}

#endif
