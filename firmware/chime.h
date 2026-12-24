#ifndef TOWER_CHIME_H
#define TOWER_CHIME_H

#include <stdint.h>

#define CHIME_HZ 15625u
#define CHIME_QUEUE 16u
#define CHIME_LEASE 12500u  /* 800 ms at the Timer2 sample rate */
#define CHIME_MIN_HZ 200u
#define CHIME_MAX_HZ 5300
#define CHIME_STRINGIFY_VALUE(value) #value
#define CHIME_STRINGIFY(value) CHIME_STRINGIFY_VALUE(value)
#define CHIME_PING_SUFFIX " X1 H" CHIME_STRINGIFY(CHIME_MAX_HZ) " V1"
#define CHIME_MAX_MS 4000u
#define CHIME_FULL_GAIN 128u
/* At fs/4 the square lead's folded third harmonic reaches the fundamental.
 * Above it, use a sine to suppress that harmonic below the melody. */
#define CHIME_SINE_CHORD_STEP 0x4000u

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
  uint8_t gain;
} chime_event;

static CHIME_QUEUE_RAM chime_event chime_queue[CHIME_QUEUE];
static CHIME_RAM volatile uint8_t chime_state = 'i'; /* idle, load, play, done, underrun, expired */
static CHIME_RAM volatile uint8_t chime_queued;
static CHIME_RAM uint8_t chime_head, chime_tail, chime_sealed;
static CHIME_RAM uint16_t chime_lease, chime_left;
static CHIME_RAM uint8_t chime_age, lead_swing, lead_gain;
#ifdef __SDCC
static CHIME_RAM uint8_t lead_sample;
#endif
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

/* One period: round(128 + 112*sin(2*pi*i/256)). Keep it in code memory. */
static const
#ifdef __SDCC
__code
#endif
uint8_t lead_sine[256] = {
  128, 131, 133, 136, 139, 142, 144, 147, 150, 153, 155, 158, 161, 163, 166, 168,
  171, 173, 176, 178, 181, 183, 186, 188, 190, 192, 195, 197, 199, 201, 203, 205,
  207, 209, 211, 213, 215, 216, 218, 220, 221, 223, 224, 225, 227, 228, 229, 230,
  231, 232, 233, 234, 235, 236, 237, 237, 238, 238, 239, 239, 239, 240, 240, 240,
  240, 240, 240, 240, 239, 239, 239, 238, 238, 237, 237, 236, 235, 234, 233, 232,
  231, 230, 229, 228, 227, 225, 224, 223, 221, 220, 218, 216, 215, 213, 211, 209,
  207, 205, 203, 201, 199, 197, 195, 192, 190, 188, 186, 183, 181, 178, 176, 173,
  171, 168, 166, 163, 161, 158, 155, 153, 150, 147, 144, 142, 139, 136, 133, 131,
  128, 125, 123, 120, 117, 114, 112, 109, 106, 103, 101, 98, 95, 93, 90, 88,
  85, 83, 80, 78, 75, 73, 70, 68, 66, 64, 61, 59, 57, 55, 53, 51,
  49, 47, 45, 43, 41, 40, 38, 36, 35, 33, 32, 31, 29, 28, 27, 26,
  25, 24, 23, 22, 21, 20, 19, 19, 18, 18, 17, 17, 17, 16, 16, 16,
  16, 16, 16, 16, 17, 17, 17, 18, 18, 19, 19, 20, 21, 22, 23, 24,
  25, 26, 27, 28, 29, 31, 32, 33, 35, 36, 38, 40, 41, 43, 45, 47,
  49, 51, 53, 55, 57, 59, 61, 64, 66, 68, 70, 73, 75, 78, 80, 83,
  85, 88, 90, 93, 95, 98, 101, 103, 106, 109, 112, 114, 117, 120, 123, 125,
};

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
    lead_gain = event->gain;
    // Give unused harmony headroom to the melody, staying within ±112 counts.
    lead_swing = accent_step ? 64 : harmony_step ? 80 : 112;
    chime_age = 0;
    lead_phase = harmony_phase = accent_phase = 0x4000;
    chime_head = (chime_head + 1u) & (CHIME_QUEUE - 1u);
    --chime_queued;
  }
  /* The ordinary chord lead keeps its square timbre; solo and high chord
   * leads use a sine. The accompanying triangle voices stay unchanged. */
  if (lead_step) {
    lead_phase += lead_step;
    if (harmony_step && lead_step < CHIME_SINE_CHORD_STEP) {
      mix = (uint8_t)((lead_phase & 0x8000u) ? (128u - lead_swing) : (128u + lead_swing));
    } else {
      mix = lead_sine[(uint8_t)(lead_phase >> 8)];
      if (lead_gain != CHIME_FULL_GAIN) {
        /* Attenuate around the midpoint. Do not call SDCC's shared
         * 16-bit multiply helper from an ISR. */
#ifdef __SDCC
        lead_sample = mix;
        __asm
          push b
          mov a,_lead_sample
          mov b,_lead_gain
          mul ab
          add a,#0x40
          xch a,b
          addc a,#0
          xch a,b
          mov c,acc.7
          mov a,b
          rlc a
          add a,#0x80
          clr c
          subb a,_lead_gain
          mov _lead_sample,a
          pop b
        __endasm;
        mix = lead_sample;
#else
        mix = (uint8_t)((((uint16_t)mix * lead_gain + 64u) >> 7) + (128u - lead_gain));
#endif
      }
    }
  }
  CHIME_VOICE(harmony_phase, harmony_step, 1, 32)
  CHIME_VOICE(accent_phase, accent_step, 2, 16)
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
  uint16_t ms, a, b, c, gain = CHIME_FULL_GAIN;
  CHIME_QUEUE_RAM chime_event *event;
  if (!chime_number(s, &pos, &ms) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &a) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &b) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &c) ||
      !ms || ms > CHIME_MAX_MS || !chime_pitch_valid(a) ||
      !chime_pitch_valid(b) || !chime_pitch_valid(c) ||
      (!a && b) || (!b && c) || (b && b == a) || (c && (c == a || c == b))) return CHIME_BAD;
  if (s[pos] && (s[pos++] != ' ' || !a || b ||
      !chime_number(s, &pos, &gain) || s[pos] || !gain || gain > CHIME_FULL_GAIN)) return CHIME_BAD;
  if ((chime_state != 'l' && chime_state != 'p') || chime_sealed) return CHIME_STATE;
  if (chime_queued == CHIME_QUEUE) return CHIME_FULL;

  /* Only the foreground writes tail. Compute the event with Timer2 enabled,
   * then briefly lock it to publish; the ISR can consume, but not add slots. */
  event = &chime_queue[chime_tail];
  event->samples = (uint16_t)(((uint32_t)ms * 125u + 4u) / 8u);
  event->lead = chime_phase_step(a);
  event->harmony = chime_phase_step(b);
  event->accent = chime_phase_step(c);
  /* A 112-count sine at these gains peaks at the same 64/80 counts as
   * the low square lead. Reserve the rest of the mix for the other voices. */
  if (b && event->lead >= CHIME_SINE_CHORD_STEP) gain = c ? 73u : 91u;
  event->gain = (uint8_t)gain;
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
