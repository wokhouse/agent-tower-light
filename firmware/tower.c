#include "usb_cdc.h"
#include "system.h"
#include <string.h>

/* No IRQ except Timer2 is enabled; USB stays polled in the foreground. */
#define CHIME_LOCK() (ET2 ? (ET2 = 0, 1) : 0)
#define CHIME_UNLOCK(was_enabled) (ET2 = (was_enabled))
#include "chime.h"

#if F_CPU != 16000000UL
#error "Tower firmware timing requires 16 MHz F_CPU"
#endif

SBIT(DIN,  0x90, 5);
SBIT(EN_N, 0x90, 4);

/* Hardware limits & frame layout (SKC6812RGBW GRBW x 3 pixels = 12 bytes) */
#define FRAME_BYTES            12
#define PIX_D1_BLUE            2
#define PIX_D1_WHITE           3
#define PIX_D2_GREEN           4
#define PIX_D2_WHITE           7
#define PIX_D3_RED             9
#define PIX_D3_WHITE           11
#define MAX_CHANNEL_LEVEL      63
#define LAMP_WHITE_LEVEL       24

/* Piezo bounds & chirp definitions (Murata PKLCS1212E4001-R1, 4 kHz peak) */
#define TONE_MIN_HZ            400u
#define TONE_MAX_HZ            5000u
#define TONE_MIN_MS            10u
#define TONE_MAX_MS            1000u
#define PWM_CLOCK_DIV_BASE     62500UL
#define PWM_HALF_DUTY          128

/* Blocked: B10 Inquisitive Hop (E6 -> G6 -> F#6 -> A6, unresolved question) */
#define CHIRP_BLOCKED_HZ1      1330u
#define CHIRP_BLOCKED_HZ2      1563u
#define CHIRP_BLOCKED_HZ3      1488u
#define CHIRP_BLOCKED_HZ4      1736u
#define CHIRP_BLOCKED_STEP_MS  55u
#define CHIRP_BLOCKED_GAP_MS   18u
#define CHIRP_BLOCKED_TAIL_MS  230u

/* Finished: F3a-long lower octave (C6 -> E6 -> G6 -> C7, warm C-major arp) */
#define CHIRP_FINISHED_HZ1     1042u
#define CHIRP_FINISHED_HZ2     1330u
#define CHIRP_FINISHED_HZ3     1563u
#define CHIRP_FINISHED_HZ4     2083u
#define CHIRP_FINISHED_STEP_MS 35u
#define CHIRP_FINISHED_GAP_MS  8u
#define CHIRP_FINISHED_TAIL_MS 230u

/* Timing constants (Timer0/Timer1 run at F_CPU/4 = 4 MHz -> 4000 ticks/ms) */
#define TICKS_PER_MS           4000u
#define USB_DETACH_MS          60u
#define BOOT_SETTLE_MS         120u
#define BOOTLOADER_DETACH_MS   40u
#define VPIX_SETTLE_MS         25u
#define LATCH_DELAY_MS         1u
#define HOST_TIMEOUT_MS        8000u
#define BOOT_SWEEP_LEVEL       36
#define BOOT_SWEEP_STEP_MS     130u
#define BOOT_SWEEP_ALL_MS      120u
#define BOOT_SWEEP_HZ1         2200u
#define BOOT_SWEEP_MS1         50u
#define BOOT_SWEEP_GAP_MS      30u
#define BOOT_SWEEP_HZ2         3200u
#define BOOT_SWEEP_MS2         65u

/* Protocol parser limits */
#define LINE_BUF_SIZE          40
#define PARSE_MAX_VALUE        6000u
#define ASCII_PRINTABLE_MIN    32
#define ASCII_PRINTABLE_MAX    126
#define WCH_BOOTLOADER_ADDR    0x3800u

__xdata uint8_t frame[FRAME_BYTES];
static __xdata char line_buf[LINE_BUF_SIZE];
static uint8_t line_len = 0;
static uint8_t line_discard = 0;
static uint8_t powered = 0;
static uint8_t in_boot_sweep = 0;
static uint8_t host_connected = 0;
static uint8_t lamp_pending = 0;
static uint8_t resume_restore = 0;
static uint16_t host_idle_ms = 0;

static void init_pins(void) {
  DIN = 0;
  EN_N = 1;
  P1_DIR_PU &= ~0x10;
  P1_MOD_OC = (P1_MOD_OC & ~0x20) | 0x10;
  P1_DIR_PU |= 0x20;

  PWM_CTRL = bPWM_CLR_ALL;
  PWM2_ = 0;
  P3_MOD_OC &= ~bPWM2_;
  P3_DIR_PU |= bPWM2_;
  PIN_FUNC |= bPWM2_PIN_X;
}

unsigned char __sdcc_external_startup(void) {
  init_pins();
  return 0;
}

static void start_t1_1ms(void) {
  TR1 = 0;
  TF1 = 0;
  TH1 = (uint8_t)((65536u - TICKS_PER_MS) >> 8);
  TL1 = (uint8_t)(65536u - TICKS_PER_MS);
  TR1 = 1;
}

static void delay_ms_raw(uint16_t ms) {
  while (ms--) {
    TR0 = 0;
    TF0 = 0;
    TH0 = (uint8_t)((65536u - TICKS_PER_MS) >> 8);
    TL0 = (uint8_t)(65536u - TICKS_PER_MS);
    TR0 = 1;
    while (!TF0);
    TR0 = 0;
    TF0 = 0;
  }
}

static void delay_ms_usb(uint16_t ms) {
  while (ms--) {
    TR0 = 0;
    TF0 = 0;
    TH0 = (uint8_t)((65536u - TICKS_PER_MS) >> 8);
    TL0 = (uint8_t)(65536u - TICKS_PER_MS);
    TR0 = 1;
    while (!TF0) {
      USB_interrupt();
    }
    TR0 = 0;
    TF0 = 0;
  }
}

static void send_frame(void) {
  /* A Timer2 ISR inside the bit-banged frame would corrupt the LEDs. */
  uint8_t enabled = CHIME_LOCK();
  __asm
  mov dptr,#_frame
  mov r5,#12
00001$:
  movx a,@dptr
  inc dptr
  mov r6,#8
00002$:
  rlc a
  setb _DIN
  .rept 3
  nop
  .endm
  mov _DIN,c
  .rept 5
  nop
  .endm
  clr _DIN
  .rept 7
  nop
  .endm
  djnz r6,00002$
  djnz r5,00001$
  __endasm;
  CHIME_UNLOCK(enabled);
}

static void stop_pwm(void) {
  PWM_CTRL = bPWM_CLR_ALL;
  PWM2_ = 0;
}

static void sound_stop(void) {
  ET2 = 0;
  TR2 = 0;
  TF2 = 0;
  chime_reset();
  stop_pwm();
}

/* Fsys/4 = 4 MHz. Timer2 reloads every 256 clocks, once per four
 * PWM cycles at Fsys/256 = 62.5 kHz. Only this ISR writes the mix. */
void chime_sample_tick(void) __interrupt (INT_NO_TMR2) __using (1) {
  uint8_t duty;
  TF2 = 0;
  duty = chime_tick();
  if (chime_state == 'p') {
    PWM_DATA2 = duty;
  } else {
    ET2 = 0;
    TR2 = 0;
    PWM_CTRL = bPWM_CLR_ALL;
    PWM2_ = 0;
  }
}

static void chime_start_pwm(void) {
  T2CON = 0;
  RCAP2H = TH2 = 0xff;
  RCAP2L = TL2 = 0x00;
  PWM_CTRL = bPWM_CLR_ALL;
  PWM_CK_SE = 1;
  PWM_CTRL = 0;
  PWM_DATA2 = 128;
  PWM_CTRL = bPWM2_OUT_EN;
  ET2 = 1;
  TR2 = 1;
  EA = 1;
}

static void rail_off(void) {
  DIN = 0;
  EN_N = 1;
  powered = 0;
}

static void pixels_off(void) {
  memset(frame, 0, sizeof(frame));
  if (powered) {
    send_frame();
    delay_ms_raw(LATCH_DELAY_MS);
  }
  rail_off();
}

static void show_frame(void) {
  uint8_t i;
  uint8_t any = 0;
  for (i = 0; i < FRAME_BYTES; i++) {
    if (frame[i]) {
      any = 1;
      break;
    }
  }
  if (!any) {
    pixels_off();
    return;
  }
  if (!powered) {
    DIN = 0;
    EN_N = 0;
    powered = 1;
    delay_ms_usb(VPIX_SETTLE_MS);
    send_frame();
    delay_ms_usb(LATCH_DELAY_MS);
  }
  send_frame();
  delay_ms_usb(LATCH_DELAY_MS);
}

static void show_lamp(uint8_t level) {
  if (level > MAX_CHANNEL_LEVEL) level = MAX_CHANNEL_LEVEL;
  if (level == 0) {
    pixels_off();
    return;
  }
  memset(frame, 0, sizeof(frame));
  frame[PIX_D1_WHITE] = level;
  frame[PIX_D2_WHITE] = level;
  frame[PIX_D3_WHITE] = level;
  show_frame();
}

static void mark_host_active(void) {
  host_connected = 1;
  host_idle_ms = 0;
  lamp_pending = 0;
  resume_restore = 0;
}

static void beep(uint16_t hz, uint16_t ms) {
  uint8_t div;
  if (hz < TONE_MIN_HZ || hz > TONE_MAX_HZ || ms < TONE_MIN_MS || ms > TONE_MAX_MS) return;
  div = (uint8_t)((PWM_CLOCK_DIV_BASE + hz / 2) / hz);
  sound_stop();
  PWM_CK_SE = div;
  PWM_CTRL = 0;
  PWM_DATA2 = PWM_HALF_DUTY;
  PWM_CTRL = bPWM2_OUT_EN;
  delay_ms_usb(ms);
  sound_stop();
}

static void play_chirp(uint8_t blocked) {
  if (blocked) {
    beep(CHIRP_BLOCKED_HZ1, CHIRP_BLOCKED_STEP_MS);
    delay_ms_usb(CHIRP_BLOCKED_GAP_MS);
    beep(CHIRP_BLOCKED_HZ2, CHIRP_BLOCKED_STEP_MS);
    delay_ms_usb(CHIRP_BLOCKED_GAP_MS);
    beep(CHIRP_BLOCKED_HZ3, CHIRP_BLOCKED_STEP_MS);
    delay_ms_usb(CHIRP_BLOCKED_GAP_MS);
    beep(CHIRP_BLOCKED_HZ4, CHIRP_BLOCKED_TAIL_MS);
  } else {
    beep(CHIRP_FINISHED_HZ1, CHIRP_FINISHED_STEP_MS);
    delay_ms_usb(CHIRP_FINISHED_GAP_MS);
    beep(CHIRP_FINISHED_HZ2, CHIRP_FINISHED_STEP_MS);
    delay_ms_usb(CHIRP_FINISHED_GAP_MS);
    beep(CHIRP_FINISHED_HZ3, CHIRP_FINISHED_STEP_MS);
    delay_ms_usb(CHIRP_FINISHED_GAP_MS);
    beep(CHIRP_FINISHED_HZ4, CHIRP_FINISHED_TAIL_MS);
  }
}

void session_end(void) {
  line_len = 0;
  line_discard = 0;
  CDC_reset_buffers();
  /* Never abort the power-on self-test when macOS enumerates during boot_sweep(). */
  if (in_boot_sweep) {
    return;
  }
  sound_stop();
  host_connected = 0;
  host_idle_ms = 0;
  lamp_pending = 1;
}

void sound_boundary(void) {
  if (!in_boot_sweep && USB_ENUM_OK) {
    sound_stop();
  }
}

void tower_suspend(void) {
  /* Only power down LEDs when an enumerated host actually suspends the bus.
   * On dumb USB chargers or pre-enumeration cold plug-ins (USB_ENUM_OK == 0),
   * stay lit so the boot sweep and standalone lamp mode always work. */
  if (!USB_ENUM_OK || in_boot_sweep) {
    return;
  }
  sound_stop();
  rail_off();
  resume_restore = 1;
}

static void put_hex(uint8_t v) {
  static const __code char hx[] = "0123456789ABCDEF";
  CDC_write(hx[v >> 4]);
  CDC_write(hx[v & 0x0F]);
}

static uint8_t parse_u16(uint8_t *pos, uint16_t *out) {
  uint16_t v = 0;
  uint8_t digits = 0;
  char c;
  while ((c = line_buf[*pos]) >= '0' && c <= '9') {
    if (v > PARSE_MAX_VALUE) return 0;
    v = v * 10u + (uint8_t)(c - '0');
    (*pos)++;
    digits = 1;
  }
  if (!digits) return 0;
  *out = v;
  return 1;
}

static void enter_bootloader(void) {
  EA = 0;
  sound_stop();
  rail_off();
  USB_CTRL = 0;
  UDEV_CTRL = 0;
  delay_ms_raw(BOOTLOADER_DETACH_MS);
  TR0 = 0;
  TR1 = 0;
  TR2 = 0;
  T2MOD = 0;
  TMOD = 0;
  ((void (*)(void))WCH_BOOTLOADER_ADDR)();
}

static void handle_chime(void) {
  uint8_t result = chime_command(line_buf);
  char op = line_buf[2] ? line_buf[2] : '?';
  uint8_t queued = chime_queued;
  char state = chime_state;
  if (result == CHIME_OK && op == 'G') chime_start_pwm();
  if (result == CHIME_OK && op == 'S') sound_stop();
  CDC_print(result == CHIME_OK ? "OK X " : "ERR X ");
  CDC_write(op);
  CDC_write(' ');
  if (result == CHIME_OK) {
    if (queued >= 10) CDC_write('1');
    CDC_write('0' + (queued >= 10 ? queued - 10 : queued));
    CDC_write(' ');
    CDC_write(state);
    CDC_println("");
  } else if (result == CHIME_FULL) CDC_println("full");
  else if (result == CHIME_STATE) CDC_println("state");
  else CDC_println("format");
}

static void handle_line(void) {
  uint8_t pos;
  uint16_t a, b, c;

  /* Only explicit P and X requests reply. Legacy write-only hosts stay silent. */
  if (!strcmp(line_buf, "P")) {
    CDC_print("OK P v4 ");
    put_hex(USB_ENUM_OK ? 1 : 0);
    CDC_write(' ');
    put_hex(USB_MIS_ST);
    CDC_write(' ');
    put_hex(USB_INT_FG);
    CDC_write(' ');
    put_hex(host_connected);
    CDC_println(CHIME_PING_SUFFIX);
    return;
  }
  if (line_buf[0] == 'X' && line_buf[1] == ' ') {
    handle_chime();
    return;
  }
  if (!strcmp(line_buf, "K")) {
    mark_host_active();
    return;
  }
  if (!strcmp(line_buf, "L")) {
    sound_stop();
    host_connected = 0;
    host_idle_ms = 0;
    lamp_pending = 0;
    resume_restore = 0;
    show_lamp(LAMP_WHITE_LEVEL);
    return;
  }
  if (line_buf[0] == 'L' && line_buf[1] == ' ') {
    pos = 2;
    if (!parse_u16(&pos, &a) || line_buf[pos] != 0) return;
    sound_stop();
    host_connected = 0;
    host_idle_ms = 0;
    lamp_pending = 0;
    resume_restore = 0;
    show_lamp(a > MAX_CHANNEL_LEVEL ? MAX_CHANNEL_LEVEL : (uint8_t)a);
    return;
  }
  if (!strcmp(line_buf, "O")) {
    mark_host_active();
    sound_stop();
    pixels_off();
    return;
  }
  if (!strcmp(line_buf, "C B")) {
    mark_host_active();
    play_chirp(1);
    return;
  }
  if (!strcmp(line_buf, "C F")) {
    mark_host_active();
    play_chirp(0);
    return;
  }
  if (!strcmp(line_buf, "BOOT")) {
    enter_bootloader();
    return;
  }
  if (line_buf[0] == 'S' && line_buf[1] == ' ') {
    pos = 2;
    if (!parse_u16(&pos, &a) || line_buf[pos++] != ' ') return;
    if (!parse_u16(&pos, &b) || line_buf[pos++] != ' ') return;
    if (!parse_u16(&pos, &c) || line_buf[pos] != 0)     return;
    mark_host_active();
    if (a > MAX_CHANNEL_LEVEL) a = MAX_CHANNEL_LEVEL;
    if (b > MAX_CHANNEL_LEVEL) b = MAX_CHANNEL_LEVEL;
    if (c > MAX_CHANNEL_LEVEL) c = MAX_CHANNEL_LEVEL;
    memset(frame, 0, sizeof(frame));
    frame[PIX_D1_BLUE]  = (uint8_t)c;
    frame[PIX_D2_GREEN] = (uint8_t)b;
    frame[PIX_D3_RED]   = (uint8_t)a;
    show_frame();
    return;
  }
  if (line_buf[0] == 'T' && line_buf[1] == ' ') {
    pos = 2;
    if (!parse_u16(&pos, &a) || line_buf[pos++] != ' ') return;
    if (!parse_u16(&pos, &b) || line_buf[pos] != 0)     return;
    mark_host_active();
    beep(a, b);
    return;
  }
}

static void feed_char(char c) {
  if (c == '\r') return;
  if (c == '\n') {
    if (!line_discard && line_len > 0) {
      line_buf[line_len] = 0;
      handle_line();
    }
    line_len = 0;
    line_discard = 0;
    return;
  }
  if (line_discard || c < ASCII_PRINTABLE_MIN || c > ASCII_PRINTABLE_MAX || line_len >= LINE_BUF_SIZE - 1) {
    line_discard = 1;
    return;
  }
  line_buf[line_len++] = c;
}

static void boot_sweep(void) {
  in_boot_sweep = 1;
  delay_ms_usb(BOOT_SETTLE_MS);

  memset(frame, 0, sizeof(frame));
  frame[PIX_D1_BLUE] = BOOT_SWEEP_LEVEL;
  show_frame();
  delay_ms_usb(BOOT_SWEEP_STEP_MS);

  memset(frame, 0, sizeof(frame));
  frame[PIX_D2_GREEN] = BOOT_SWEEP_LEVEL;
  show_frame();
  delay_ms_usb(BOOT_SWEEP_STEP_MS);

  memset(frame, 0, sizeof(frame));
  frame[PIX_D3_RED] = BOOT_SWEEP_LEVEL;
  show_frame();
  delay_ms_usb(BOOT_SWEEP_STEP_MS);

  memset(frame, 0, sizeof(frame));
  frame[PIX_D1_BLUE] = BOOT_SWEEP_LEVEL;
  frame[PIX_D2_GREEN] = BOOT_SWEEP_LEVEL;
  frame[PIX_D3_RED] = BOOT_SWEEP_LEVEL;
  show_frame();
  beep(BOOT_SWEEP_HZ1, BOOT_SWEEP_MS1);
  delay_ms_usb(BOOT_SWEEP_GAP_MS);
  beep(BOOT_SWEEP_HZ2, BOOT_SWEEP_MS2);
  delay_ms_usb(BOOT_SWEEP_ALL_MS);

  in_boot_sweep = 0;
  /* Enter soft white lamp mode until a host connects and sends status. */
  show_lamp(LAMP_WHITE_LEVEL);
}

void main(void) {
  EA = 0;
  init_pins();
  CLK_config();
  T2MOD = bT0_CLK | bT1_CLK | bT2_CLK;
  TMOD = 0x11;

  /* Force a clean >50 ms SE0 USB detach so soft-reboots always re-enumerate on macOS. */
  USB_CTRL = 0;
  UDEV_CTRL = bUD_PD_DIS;
  delay_ms_raw(USB_DETACH_MS);

  memset(frame, 0, sizeof(frame));
  USB_init();
  IE_USB = 0;
  boot_sweep();
  start_t1_1ms();

  for (;;) {
    USB_interrupt();
    if (CDC_available()) {
      feed_char(CDC_read());
    }
    if (resume_restore && (!USB_ENUM_OK || !(USB_MIS_ST & bUMS_SUSPEND))) {
      resume_restore = 0;
      if (host_connected) {
        show_frame();
      } else {
        show_lamp(LAMP_WHITE_LEVEL);
      }
    }
    if (lamp_pending && (!USB_ENUM_OK || !(USB_MIS_ST & bUMS_SUSPEND))) {
      lamp_pending = 0;
      if (!host_connected) {
        show_lamp(LAMP_WHITE_LEVEL);
      }
    }
    if (TF1) {
      start_t1_1ms();
      if (host_connected) {
        if (++host_idle_ms >= HOST_TIMEOUT_MS) {
          host_connected = 0;
          host_idle_ms = 0;
          if (!USB_ENUM_OK || !(USB_MIS_ST & bUMS_SUSPEND)) {
            show_lamp(LAMP_WHITE_LEVEL);
          }
        }
      }
    }
  }
}
