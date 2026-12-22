#include "usb/usb_cdc.h"
#ifndef TOWER_HOST_TEST
#include "usb/system.h"
#endif
#include "protocol.h"
SBIT(DIN,0x90,5);
SBIT(EN_N,0x90,4);
static uint8_t powered;
static uint8_t opted_in, periods, red_note;
#if !defined(TOWER_HOST_TEST) && F_CPU != 16000000UL
#error Sound and pixel clocks require 16 MHz
#endif
static void sound_clock_init(void) {
    T2MOD=bT0_CLK|bT1_CLK|bT2_CLK; /* All three timers at Fsys/4. */
    T2CON=0; RCAP2=(uint16_t)(0u-64000u);
}

static uint8_t port_ready(void) {
    return USB_ENUM_OK && CDC_getDTR() && !UIF_BUS_RST && !UIF_SUSPEND && !(USB_MIS_ST & bUMS_SUSPEND);
}
void sound_stop(void) {
    PWM_CTRL=bPWM_CLR_ALL;
    PWM2_=0;
    TR2=0; TF2=0; periods=0; red_note=0;
}
void sound_mode(uint8_t enabled) {
    opted_in=enabled && port_ready();
    if(!opted_in) sound_stop();
}
void sound_play(uint16_t hz, uint16_t ms) {
    uint8_t div;
    if(!opted_in || !port_ready() || hz<400 || hz>5000 || ms<10 || ms>1000) return;
    div=(62500UL+hz/2)/hz;
    sound_stop();
    /* First partial period, then fixed 16 ms hardware reloads. */
    periods=1+((ms-1)>>4);
    T2COUNT=0u-(1+((ms-1)&15))*4000u;
    PWM_CK_SE=div; PWM_CTRL=0; /* Release counter clear with outputs disconnected. */
    PWM_DATA2=128;
    PWM_CTRL=bPWM2_OUT_EN; TR2=1;
}
void sound_pulse(uint8_t attention) {
    if(attention) {
        sound_play(3900,80);
        red_note=TR2;
    } else if(!red_note) sound_play(2000,140);
}
static void sound_poll(void) {
    if(TF2) {
        TF2=0;
        if(!periods || !--periods) sound_stop();
    }
}

/* First application hook, before the C runtime clears memory. */
uint8_t _sdcc_external_startup(void) {
    DIN=0;
    EN_N=1;
    P1_DIR_PU &= ~0x10;
    P1_MOD_OC=(P1_MOD_OC & ~0x20) | 0x10;
    P1_DIR_PU |= 0x20;
    PWM_CTRL=bPWM_CLR_ALL;
    PWM2_=0;
    P3_MOD_OC &= ~bPWM2_;
    P3_DIR_PU |= bPWM2_;
    PIN_FUNC |= bPWM2_PIN_X;
    return 0;
}

static void off(void) {
    DIN=0;                       /* no current into an unpowered DIN */
    EN_N=1;                      /* release open drain */
    powered=0;
}
void session_end(void) {
    sound_mode(0);
    off();
    CDC_readByteCount=0;
    UEP2_CTRL=(UEP2_CTRL & ~MASK_UEP_R_RES) | UEP_R_RES_ACK;
    CDC_controlLineState=0;
    clear_state();
}
void sound_boundary(void) {
    uint8_t n=CDC_readByteCount;
    sound_stop();
    break_stream(n,n && EP2_buffer[CDC_readPointer+n-1]=='\n');
    CDC_readByteCount=0;
    UEP2_CTRL=(UEP2_CTRL & ~MASK_UEP_R_RES) | UEP_R_RES_ACK;
}
void tower_suspend(void) {
    off();
    dirty=1; /* USB suspend preserves the open stream and slot table. */
    if((USB_MIS_ST & bUMS_SUSPEND) && !UIF_BUS_RST) PCON |= PD;
}
/* One uninterrupted frame. Only the low interval varies at byte boundaries. */
static void send_frame(void) {
#ifdef TOWER_HOST_TEST
    ++test_frames;
#else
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
#endif
}
static void wait_low(uint16_t ticks) {
    TR1=0; TF1=0;
    TH1=(uint8_t)((0u-ticks)>>8); TL1=(uint8_t)(0u-ticks);
    TR1=1;
}
static void display(void) {
    uint8_t i;
    if(!USB_ENUM_OK || !CDC_getDTR() || UIF_BUS_RST || UIF_SUSPEND || (USB_MIS_ST & bUMS_SUSPEND)) {
        if(powered) { off(); dirty=1; }
        return;
    }
    if(!dirty) return;
    for(i=0;i<12 && !frame[i];i++);
    if(i==12) { off(); dirty=0; return; }
    if(!powered) { EN_N=0; powered=1; wait_low(4000); return; }
    if(!TF1) return;
    send_frame();
    wait_low(1200);              /* 300 us latch */
    dirty=0;
}
void main(void) {
    EA=0;

    CLK_config();
    sound_clock_init();
    TMOD=0x11;                    /* 16-bit timers at 4 MHz */
    TF0=1;
    clear_state();
    USB_init();
    for(;;) {
        USB_interrupt();         /* service before each received byte */
        sound_poll();
        if(TF0) {
            TR0=0; TH0=(65536u-40000u)>>8; TL0=(uint8_t)(65536u-40000u);
            TF0=0; TR0=1; tick();
        }
        if(port_ready() && CDC_available()) feed(CDC_read());
        display();
    }
}
