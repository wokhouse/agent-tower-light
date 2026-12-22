/* Read the real host stream using the firmware's USB register test harness. */
#include "test_usb.c"
int main(void) {
    char line[64];
    _sdcc_external_startup(); sound_clock_init(); USB_init();
    setup(0, 9, 1); setup(0x21, 0x22, 1);
    while (fgets(line, sizeof line, stdin)) {
        packet(line);
        printf("%u %u %u\n", (PWM_CTRL & bPWM2_OUT_EN) ? PWM_CK_SE : 0, frame[9], frame[4]);
    }
    return 0;
}
