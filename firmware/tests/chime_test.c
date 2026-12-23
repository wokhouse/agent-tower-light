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
    assert(signal[i] >= 100 && signal[i] <= 156);
  }
  double lead = power(signal, sizeof(signal), 784);
  double harmony = power(signal, sizeof(signal), 1047);
  double accent = power(signal, sizeof(signal), 1319);
  assert(lead > harmony && harmony > accent && accent > 1.0);
  assert(power(signal, sizeof(signal), 905) < 0.1);
  printf("simultaneous 784/1047/1319 Hz; spectral power %.2f/%.2f/%.2f duty-count²\n", lead, harmony, accent);
}

static void bounds(void) {
  begin();
  const char *invalid[] = {"X N 0 784 0 0", "X N 4001 784 0 0", "X N 10 199 0 0", "X N 10 5001 0 0",
    "X N 10 0 784 0", "X N 10 784 0 1047", "X N 10 784 784 0", "X N 10 784 0 0 trailing",
    "X N 10 784 0", "X N 60000000 784 0 0", "X N 10 784 -1 0", "X N 10 784 0 0 "};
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
  simultaneous();
  bounds();
  lease_and_underrun();
  cancel();
  puts("5 firmware host checks passed");
  return 0;
}
