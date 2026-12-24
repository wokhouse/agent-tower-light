#ifdef NDEBUG
#undef NDEBUG
#endif
#include <assert.h>
#include <stdio.h>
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

int main(void) {
  completion();
  solo_drive();
  solo_level();
  simultaneous();
  bounds();
  high_solo_pitch();
  high_chord_pitch();
  lease_and_underrun();
  cancel();
  puts("9 firmware host checks passed");
  return 0;
}
