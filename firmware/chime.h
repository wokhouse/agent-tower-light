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
#define CHIME_PING_SUFFIX " X1 H" CHIME_STRINGIFY(CHIME_MAX_HZ) " V1 Q1 D1 M1"
#define CHIME_MAX_MS 4000u
#define CHIME_FULL_GAIN 128u
#define TONE_MIN_HZ 400u
#define TONE_MAX_HZ 5000u
#define PWM_CLOCK_DIV_BASE 62500UL
/* At fs/4 the square lead's folded third harmonic reaches the fundamental.
 * Above it, use a sine to suppress that harmonic below the melody. */
#define CHIME_SINE_STEP 0x4000u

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
  uint8_t drive;  /* hardware divider in D, otherwise square swing or sine gain */
} chime_event;

static CHIME_QUEUE_RAM chime_event chime_queue[CHIME_QUEUE];
static CHIME_RAM volatile uint8_t chime_state = 'i'; /* idle, load, play, done, underrun, expired */
static CHIME_RAM volatile uint8_t chime_queued;
static CHIME_RAM uint8_t chime_head, chime_tail, chime_sealed, chime_mode;
static CHIME_RAM uint16_t chime_lease, chime_left;
static CHIME_RAM uint8_t chime_age, lead_square, lead_drive, chime_direct;
#ifdef __SDCC
static CHIME_RAM uint8_t lead_sample;
#endif
static CHIME_RAM uint16_t lead_step, harmony_step, accent_step;
static CHIME_RAM uint16_t lead_phase, harmony_phase, accent_phase;

/* Called under the Timer2 lock, or after disabling the timer. */
static void chime_reset(void) {
  chime_state = 'i';
  chime_queued = chime_head = chime_tail = chime_sealed = chime_mode = 0;
  chime_direct = 0;
  chime_left = 0;
}

/* Fold the high byte into a triangle in the range 0–127. */
#define CHIME_TRIANGLE(phase, step) do { \
  phase += step; \
  wave = (uint8_t)(phase >> 8); \
  if (wave & 128u) wave ^= 255u; \
} while (0)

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
    if (chime_mode == 'D' || (chime_mode == 'M' && !event->lead)) {
      CHIME_SET_DIRECT(event->drive);
      chime_direct = 1;
      chime_head = (chime_head + 1u) & (CHIME_QUEUE - 1u);
      --chime_queued;
      --chime_left;
      return 128;
    }
    if (chime_direct) {
      CHIME_SET_DIRECT(1);
      chime_direct = 0;
    }
    lead_step = event->lead;
    harmony_step = event->harmony;
    accent_step = event->accent;
    lead_drive = event->drive;
    lead_square = (chime_mode == 'Q' || harmony_step) && lead_step < CHIME_SINE_STEP;
    chime_age = 0;
    lead_phase = harmony_phase = accent_phase = 0x4000;
    chime_head = (chime_head + 1u) & (CHIME_QUEUE - 1u);
    --chime_queued;
  } else if (chime_direct) {
    --chime_left;
    return 128;
  }
  /* Q1 extends the ordinary chord timbre to solos below the same cutoff. */
  if (lead_step) {
    lead_phase += lead_step;
    if (lead_square) {
      mix = (uint8_t)((lead_phase & 0x8000u) ? (128u - lead_drive) : (128u + lead_drive));
    } else {
      mix = lead_sine[(uint8_t)(lead_phase >> 8)];
      if (lead_drive != CHIME_FULL_GAIN) {
        /* Attenuate around the midpoint. Do not call SDCC's shared
         * 16-bit multiply helper from an ISR. */
#ifdef __SDCC
        lead_sample = mix;
        __asm
          push b
          mov a,_lead_sample
          mov b,_lead_drive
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
          subb a,_lead_drive
          mov _lead_sample,a
          pop b
        __endasm;
        mix = lead_sample;
#else
        mix = (uint8_t)((((uint16_t)mix * lead_drive + 64u) >> 7) + (128u - lead_drive));
#endif
      }
    }
  }
  if (harmony_step) {
    CHIME_TRIANGLE(harmony_phase, harmony_step);
    if (chime_mode == 'M' && !accent_step) mix += wave - 64u;
    else mix += (wave >> 1) - 32u;
  }
  if (accent_step) {
    CHIME_TRIANGLE(accent_phase, accent_step);
    mix += (wave >> 2) - 16u;
  }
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
#undef CHIME_TRIANGLE

static uint16_t chime_phase_step(uint16_t hz) {
  return (uint16_t)(((uint32_t)hz * 65536UL + CHIME_HZ / 2u) / CHIME_HZ);
}

/* The stock beep and queued direct playback use the same rounded divider. */
static uint8_t tone_divider(uint16_t hz) {
  return (uint8_t)((PWM_CLOCK_DIV_BASE + hz / 2u) / hz);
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
  uint8_t pos = 4, enabled, direct;
  uint16_t ms, a, b, c, gain = CHIME_FULL_GAIN;
  CHIME_QUEUE_RAM chime_event *event;
  if (!chime_number(s, &pos, &ms) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &a) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &b) || s[pos++] != ' ' ||
      !chime_number(s, &pos, &c) ||
      !ms || ms > CHIME_MAX_MS || !chime_pitch_valid(a) ||
      !chime_pitch_valid(b) || !chime_pitch_valid(c) ||
      (!a && b) || (!b && c) || (b && b == a) || (c && (c == a || c == b))) return CHIME_BAD;
  if (chime_mode == 'D' && b) return CHIME_BAD;
  direct = chime_mode == 'D' || (chime_mode == 'M' && !b);
  if (direct && (s[pos] || (a && (a < TONE_MIN_HZ || a > TONE_MAX_HZ)))) return CHIME_BAD;
  if (s[pos] && (s[pos++] != ' ' || !a || b ||
      !chime_number(s, &pos, &gain) || s[pos] || !gain || gain > CHIME_FULL_GAIN)) return CHIME_BAD;
  if ((chime_state != 'l' && chime_state != 'p') || chime_sealed) return CHIME_STATE;
  if (chime_queued == CHIME_QUEUE) return CHIME_FULL;

  /* Only the foreground writes tail. Compute the event with Timer2 enabled,
   * then briefly lock it to publish; the ISR can consume, but not add slots. */
  event = &chime_queue[chime_tail];
  event->samples = (uint16_t)(((uint32_t)ms * 125u + 4u) / 8u);
  if (direct) {
    /* In hybrid mode a zero phase step marks a hardware solo or rest. */
    event->lead = 0;
    event->drive = a ? tone_divider(a) : 0;
  } else {
    event->lead = chime_phase_step(a);
    event->harmony = chime_phase_step(b);
    event->accent = chime_phase_step(c);
    /* Reserve headroom for harmony. Gains 73/91 give the 112-count sine
     * the same 64/80-count swing as the low square lead. Scale square solos
     * here so the ISR only does addition and subtraction for them. */
    if (b) {
      if (chime_mode == 'M' && !c) {
        /* Bring the two fundamentals closer in level: 48 counts for the
         * lead (sine gain 55) plus 64 for the triangle. */
        gain = event->lead < CHIME_SINE_STEP ? 48u : 55u;
      } else {
        gain = event->lead < CHIME_SINE_STEP ? (c ? 64u : 80u) : (c ? 73u : 91u);
      }
    } else if (chime_mode == 'Q' && event->lead < CHIME_SINE_STEP) gain = (112u * gain + 64u) >> 7;
    event->drive = (uint8_t)gain;
  }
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
    case 'Q':
    case 'D':
    case 'M':
      if (chime_state == 'p') result = CHIME_STATE;
      else {
        chime_reset();
        chime_mode = s[2];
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
        chime_direct = chime_mode == 'D' || chime_mode == 'M';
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
