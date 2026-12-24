#ifdef NDEBUG
#undef NDEBUG
#endif
#include <assert.h>
#include <stdio.h>
#include <string.h>
static unsigned last_direct_divider, direct_attacks;
#define CHIME_SET_DIRECT(divider) do { last_direct_divider = (divider); ++direct_attacks; } while (0)
#include "../chime.h"

static void begin(void) {
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_command("X B") == CHIME_OK);
  assert(chime_state == 'l');
}

static void completion(void) {
  begin();
  assert(chime_command("X N 10 1047 0 0") == CHIME_OK);
  assert(chime_command("X N 5 0 0 0") == CHIME_OK);
  assert(chime_command("X F") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  unsigned audible = 0;
  for (int i = 0; i < 156; i++) audible |= chime_tick() != 128;
  assert(audible);
  for (int i = 0; i < 78; i++) {
    assert(chime_tick() == 128);
    assert(chime_state == 'p');
  }
  assert(chime_tick() == 128);
  assert(chime_state == 'd');
}

static double power(const uint8_t *signal, unsigned n, double hz) {
  extern double cos(double), sin(double);
  double re = 0, im = 0;
  for (unsigned i = 0; i < n; i++) {
    double x = (int)signal[i] - 128;
    double a = 6.283185307179586 * i * hz / CHIME_HZ;
    re += x * cos(a);
    im += x * sin(a);
  }
  return (re * re + im * im) / (n * n);
}

static void simultaneous(void) {
  begin();
  assert(chime_command("X N 250 784 1047 1319") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  uint8_t signal[3072];
  for (unsigned i = 0; i < 384; i++) chime_tick();
  for (unsigned i = 0; i < sizeof(signal); i++) {
    signal[i] = chime_tick();
    assert(signal[i] >= 16 && signal[i] <= 240);
  }
  double lead = power(signal, sizeof(signal), 784);
  double harmony = power(signal, sizeof(signal), 1047);
  double accent = power(signal, sizeof(signal), 1319);
  /* The square lead stays above the two triangle voices. */
  assert(lead > 1500.0 && harmony > 150.0 && accent > 35.0);
  assert(lead > harmony * 3 && harmony > accent * 3);
  assert(power(signal, sizeof(signal), 905) < 1.0);
  printf("simultaneous 784/1047/1319 Hz; spectral power %.2f/%.2f/%.2f duty-count²\n", lead, harmony, accent);
}

static void solo_drive(void) {
  begin();
  assert(chime_command("X N 250 1330 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned i = 0; i < 256; ++i) chime_tick();
  uint8_t signal[3072], square[3072];
  uint16_t phase = 0;
  uint16_t step = chime_phase_step(1330);
  for (unsigned i = 0; i < sizeof(signal); ++i) {
    signal[i] = chime_tick();
    assert(signal[i] >= 16 && signal[i] <= 240);
    phase += step;
    square[i] = (phase & 0x8000u) ? 0 : 255;
  }
  double ratio = power(signal, sizeof(signal), 1330) / power(square, sizeof(square), 1330);
  assert(ratio > 0.45 && ratio < 0.52);
  assert(power(signal, sizeof(signal), 3990) < 1.0);
  printf("solo 1330 Hz: %.3f of ideal 8-bit square-wave fundamental power\n", ratio);
}

static void bounds(void) {
  begin();
  const char *invalid[] = {"X N 0 784 0 0", "X N 4001 784 0 0", "X N 10 199 0 0", "X N 10 5301 0 0",
    "X N 10 0 784 0", "X N 10 784 0 1047", "X N 10 784 784 0", "X N 10 784 0 0 trailing",
    "X N 10 784 0", "X N 60000000 784 0 0", "X N 10 784 -1 0", "X N 10 784 0 0 ",
    "X N 10 784 0 0 0", "X N 10 784 0 0 129", "X N 10 784 0 0 64 64",
    "X N 10 0 0 0 64", "X N 10 784 1047 0 64"};
  for (unsigned i = 0; i < sizeof(invalid) / sizeof(invalid[0]); i++) {
    assert(chime_command(invalid[i]) == CHIME_BAD);
    assert(chime_queued == 0);
  }
  assert(chime_command("X G") == CHIME_STATE);
  for (unsigned i = 0; i < CHIME_QUEUE; i++) assert(chime_command("X N 1 784 0 0") == CHIME_OK);
  assert(chime_command("X N 1 784 0 0") == CHIME_FULL);
  assert(chime_queued == CHIME_QUEUE);
  assert(chime_command("X G") == CHIME_OK);
  chime_tick();
  assert(chime_command("X N 1 784 0 0") == CHIME_OK);
  assert(chime_queued == CHIME_QUEUE);
  assert(chime_command("X F") == CHIME_OK);
  assert(chime_command("X N 1 784 0 0") == CHIME_STATE);
}

static void solo_level(void) {
  uint8_t full[3072], half[3072], next[3072];
  begin();
  assert(chime_command("X N 250 3952 0 0 128") == CHIME_OK);
  assert(chime_command("X N 250 3952 0 0 64") == CHIME_OK);
  assert(chime_command("X N 250 3952 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned j = 0; j < 3; ++j) {
    uint8_t *signal = j == 0 ? full : j == 1 ? half : next;
    for (unsigned i = 0; i < 3906; ++i) {
      uint8_t sample = chime_tick();
      if (i < sizeof(full)) signal[i] = sample;
    }
  }
  double ratio = power(half, sizeof(half), 3952) / power(full, sizeof(full), 3952);
  assert(ratio > .245 && ratio < .255);
  for (unsigned i = 0; i < sizeof(full); ++i) {
    assert(half[i] >= 72 && half[i] <= 184);
    assert(next[i] == full[i]);
  }
  printf("per-event gain at 3952 Hz: half drive power ratio %.3f; next note restored\n", ratio);
}

static void high_solo_pitch(void) {
  begin();
  assert(chime_command("X N 250 5274 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned i = 0; i < 64; ++i) chime_tick();
  uint8_t signal[3072];
  for (unsigned i = 0; i < sizeof(signal); ++i) signal[i] = chime_tick();
  assert(power(signal, sizeof(signal), 5274) > 3000.0);
  assert(power(signal, sizeof(signal), 197) < 1.0);
  assert(power(signal, sizeof(signal), 5077) < 1.0);
}

static void high_chord_pitch(void) {
  const char *chords[] = {"X N 250 5274 2300 0", "X N 250 5274 2300 1650"};
  for (unsigned j = 0; j < sizeof(chords) / sizeof(chords[0]); ++j) {
    begin();
    assert(chime_command(chords[j]) == CHIME_OK);
    assert(chime_command("X G") == CHIME_OK);
    for (unsigned i = 0; i < 128; ++i) chime_tick();
    uint8_t signal[3125];
    for (unsigned i = 0; i < sizeof(signal); ++i) {
      signal[i] = chime_tick();
      assert(signal[i] >= 16 && signal[i] <= 240);
    }
    double lead = power(signal, sizeof(signal), 5274);
    double folded = power(signal, sizeof(signal), 197);
    /* 3 * 5274 Hz folds back to 197 Hz at the 15,625 Hz sample rate. */
    assert(folded < lead * .0001);
    assert(lead > (j ? 950 : 1500));
    assert(power(signal, sizeof(signal), 2300) > 150);
    if (j) assert(power(signal, sizeof(signal), 1650) > 35);
  }
}

static void lease_and_underrun(void) {
  begin();
  assert(chime_command("X N 4000 784 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  assert(chime_command("X B") == CHIME_STATE);
  for (unsigned i = 0; i < CHIME_LEASE; i++) {
    assert(chime_command("X K junk") == CHIME_BAD);
    chime_tick();
    assert(chime_state == 'p');
  }
  assert(chime_tick() == 128);
  assert(chime_state == 'e');
  assert(chime_command("X K") == CHIME_OK);
  assert(chime_tick() == 128);
  assert(chime_state == 'e');
  assert(chime_queued == 0);

  begin();
  assert(chime_command("X N 1 784 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (int i = 0; i < 16; i++) chime_tick();
  assert(chime_tick() == 128);
  assert(chime_state == 'u');
  assert(chime_command("X N 1 784 0 0") == CHIME_STATE);
}

static void cancel(void) {
  begin();
  assert(chime_command("X N 10 784 0 0") == CHIME_OK);
  assert(chime_command("X N 10 1047 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  chime_tick();
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_state == 'i');
  assert(chime_queued == 0);
  assert(chime_tick() == 128);
  assert(chime_command("X G") == CHIME_STATE);
}

static void square_solo(void) {
  const unsigned samples_per_event = (250u * 125u + 4u) / 8u;
  uint8_t full[3072], half[3072];
  assert(strstr(CHIME_PING_SUFFIX, " Q1") != NULL);
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_command("X Q junk") == CHIME_BAD);
  assert(chime_command("X Q") == CHIME_OK);
  assert(chime_command("X N 250 1330 0 0") == CHIME_OK);
  assert(chime_command("X N 250 1330 0 0 64") == CHIME_OK);
  assert(chime_command("X F") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  assert(chime_command("X Q") == CHIME_STATE);
  assert(chime_command("X B") == CHIME_STATE);
  unsigned low = 0, high = 0;
  for (unsigned i = 0; i < samples_per_event; ++i) {
    uint8_t sample = chime_tick();
    if (i >= 32 && i < sizeof(full) + 32) {
      full[i - 32] = sample;
      assert(sample == 16 || sample == 240);
      low += sample == 16;
      high += sample == 240;
    }
  }
  assert(low > 1000 && high > 1000);
  for (unsigned i = 0; i < samples_per_event; ++i) {
    uint8_t sample = chime_tick();
    if (i >= 32 && i < sizeof(half) + 32) {
      half[i - 32] = sample;
      assert(sample == (full[i - 32] + 128u) / 2u);
    }
  }
  assert(chime_tick() == 128 && chime_state == 'd');
  const double fundamental = power(full, sizeof(full), 1330);
  const double third = power(full, sizeof(full), 3990);
  assert(third > .10 * fundamental && third < .13 * fundamental);
  printf("square 1330 Hz: third harmonic/fundamental power %.3f, half gain preserved\n", third / fundamental);
}

static void square_keeps_high_pitches_and_chords(void) {
  const char *events[] = {"X N 250 3907 0 0", "X N 250 5274 0 0", "X N 250 5274 2300 1650", "X N 250 784 1047 1319"};
  uint8_t old[3072];
  for (unsigned j = 0; j < sizeof(events) / sizeof(events[0]); ++j) {
    assert(chime_command("X S") == CHIME_OK);
    assert(chime_command("X Q") == CHIME_OK);
    assert(chime_command(events[j]) == CHIME_OK);
    assert(chime_command("X G") == CHIME_OK);
    for (unsigned i = 0; i < sizeof(old); ++i) old[i] = chime_tick();
    begin();
    assert(chime_command(events[j]) == CHIME_OK);
    assert(chime_command("X G") == CHIME_OK);
    for (unsigned i = 0; i < sizeof(old); ++i) assert(chime_tick() == old[i]);
  }
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_command("X Q") == CHIME_OK);
  assert(chime_command("X N 250 3906 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned i = 0; i < 32; ++i) chime_tick();
  for (unsigned i = 0; i < sizeof(old); ++i) {
    uint8_t sample = chime_tick();
    assert(sample == 16 || sample == 240);
  }
}

static void direct_drive(void) {
  assert(strstr(CHIME_PING_SUFFIX, " D1") != NULL);
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_command("X D extra") == CHIME_BAD);
  assert(chime_command("X D") == CHIME_OK);
  assert(chime_command("X N 30 399 0 0") == CHIME_BAD);
  assert(chime_command("X N 30 5001 0 0") == CHIME_BAD);
  assert(chime_command("X N 30 1330 0 0 128") == CHIME_BAD);
  assert(chime_command("X N 30 1330 1700 0") == CHIME_BAD);
  assert(chime_queued == 0);
  assert(chime_command("X N 16 1330 0 0") == CHIME_OK);
  assert(chime_command("X N 16 0 0 0") == CHIME_OK);
  assert(chime_command("X N 16 1661 0 0") == CHIME_OK);
  assert(chime_command("X N 16 1661 0 0") == CHIME_OK);
  assert(chime_command("X F") == CHIME_OK);
  direct_attacks = 0;
  assert(chime_command("X G") == CHIME_OK);
  assert(chime_command("X D") == CHIME_STATE);
  const unsigned dividers[] = {47, 0, 38, 38};
  for (unsigned event = 0; event < sizeof(dividers) / sizeof(dividers[0]); ++event) {
    for (unsigned i = 0; i < 250; ++i) {
      assert(chime_tick() == 128);
      assert(last_direct_divider == dividers[event]);
      assert(direct_attacks == event + 1);
    }
  }
  assert(chime_tick() == 128 && chime_state == 'd');
  assert(chime_command("X D") == CHIME_OK);
  assert(chime_command("X N 1000 400 0 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned i = 0; i < CHIME_LEASE; ++i) assert(chime_tick() == 128);
  assert(last_direct_divider == 156);
  assert(chime_tick() == 128 && chime_state == 'e');
  assert(chime_command("X B") == CHIME_OK);
  assert(chime_command("X N 10 200 400 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  unsigned attacks = direct_attacks;
  chime_tick();
  assert(direct_attacks == attacks);
  assert(chime_command("X S") == CHIME_OK);
}

static void hardware_solos_with_mixed_chord(void) {
  uint8_t chord[250];
  assert(strstr(CHIME_PING_SUFFIX, " M1") != NULL);
  assert(chime_command("X S") == CHIME_OK);
  assert(chime_command("X M") == CHIME_OK);
  assert(chime_command("X N 16 1396 1046 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned i = 0; i < sizeof(chord); ++i) chord[i] = chime_tick();
  assert(chime_command("X S") == CHIME_OK);

  assert(chime_command("X M") == CHIME_OK);
  assert(chime_command("X N 16 399 0 0") == CHIME_BAD);
  assert(chime_command("X N 16 5001 0 0") == CHIME_BAD);
  assert(chime_command("X N 16 4700 0 0 64") == CHIME_BAD);
  assert(chime_command("X N 16 1330 0 0") == CHIME_OK);
  assert(chime_command("X N 16 4700 0 0") == CHIME_OK);
  assert(chime_command("X N 16 1396 1046 0") == CHIME_OK);
  assert(chime_command("X N 16 0 0 0") == CHIME_OK);
  assert(chime_command("X N 16 1661 0 0") == CHIME_OK);
  assert(chime_command("X F") == CHIME_OK);
  direct_attacks = 0;
  assert(chime_command("X G") == CHIME_OK);
  assert(chime_command("X M") == CHIME_STATE);
  const unsigned dividers[] = {47, 13, 1, 0, 38};
  for (unsigned event = 0; event < sizeof(dividers) / sizeof(dividers[0]); ++event) {
    for (unsigned i = 0; i < sizeof(chord); ++i) {
      assert(chime_tick() == (event == 2 ? chord[i] : 128));
      assert(last_direct_divider == dividers[event]);
      assert(direct_attacks == event + 1);
    }
  }
  assert(chime_tick() == 128 && chime_state == 'd');
  assert(chime_command("X M") == CHIME_OK);
  assert(chime_command("X N 16 1396 1046 0") == CHIME_OK);
  assert(chime_command("X G") == CHIME_OK);
  for (unsigned i = 0; i < sizeof(chord); ++i) assert(chime_tick() == chord[i]);
  assert(chime_tick() == 128 && chime_state == 'u');
  assert(chime_command("X S") == CHIME_OK);
}

static void hybrid_chord_balance(void) {
  /* All five stored endings, plus one that exercises the high sine lead. */
  static const uint16_t pairs[][2] = {
    {3520, 2216}, {932, 1396}, {1396, 1046}, {3136, 2636}, {880, 740}, {5274, 2300},
  };
  for (unsigned j = 0; j < sizeof(pairs) / sizeof(pairs[0]); ++j) {
    uint8_t signal[4096];
    char note[32];
    const unsigned lead = pairs[j][0], harmony = pairs[j][1];
    snprintf(note, sizeof(note), "X N 360 %u %u 0", lead, harmony);
    double a[2], b[2];
    for (unsigned m = 0; m < 2; ++m) {
      assert(chime_command("X S") == CHIME_OK);
      assert(chime_command(m == 0 ? "X Q" : "X M") == CHIME_OK);
      assert(chime_command(note) == CHIME_OK);
      assert(chime_command("X G") == CHIME_OK);
      for (unsigned i = 0; i < 64u; ++i) chime_tick();
      for (unsigned i = 0; i < sizeof(signal); ++i) {
        signal[i] = chime_tick();
        assert(signal[i] >= 16 && signal[i] <= 240);
      }
      a[m] = power(signal, sizeof(signal), lead);
      b[m] = power(signal, sizeof(signal), harmony);
    }
    assert(b[1] > b[0] * 3.8 && b[1] < b[0] * 4.3);
    assert(a[1] > a[0] * .33 && a[1] < a[0] * .40);
    assert(b[1] > a[1] * .68 && b[1] < a[1] * 1.30);
  }
}

int main(void) {
  hybrid_chord_balance();
  hardware_solos_with_mixed_chord();
  direct_drive();
  square_solo();
  square_keeps_high_pitches_and_chords();
  completion();
  solo_drive();
  solo_level();
  simultaneous();
  bounds();
  high_solo_pitch();
  high_chord_pitch();
  lease_and_underrun();
  cancel();
  puts("14 firmware host checks passed");
  return 0;
}
