#include "test_usb.c"
int main(void) {
    int c;
    USB_init(); setup(0,9,1); setup(0x21,0x22,1);
    while((c=getchar())!=EOF) {
        /* A NUL in the test transport denotes a bus event, not serial data. */
        if(!c) {
            USB_MIS_ST=bUMS_SUSPEND; UIF_SUSPEND=1; USB_interrupt();
            assert(!TR2 && !(PWM_CTRL & bPWM2_OUT_EN));
            USB_MIS_ST=0; UIF_SUSPEND=1; USB_interrupt();
            assert(!TR2 && !(PWM_CTRL & bPWM2_OUT_EN));
            continue;
        }
        feed(c);
        if(c=='\n') {
            fwrite(frame,1,sizeof(frame),stdout);
            putchar(TR2 ? PWM_CK_SE : 0);
            fflush(stdout);
        }
    }
    return 0;
}
