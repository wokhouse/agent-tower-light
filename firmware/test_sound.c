#include "test_usb.c"
#define quiet() assert(!(PWM_CTRL & bPWM2_OUT_EN) && !PWM2_ && !TR2)
static const char *on="SOUND ON\nTONE 400 10\n";
int main(void) {
    const char *bad[]={"399 10","5001 10","400 9","400 1001","400 +10","+400 10","-400 20","400  20","400 20 ","400 10x","400.0 10","0x190 10","400\t10","400 65546","65936 10","99999999999999999 10","400"," 400 10"};
    unsigned i;
    uint8_t red_div;
    legacy_usb_tests(); UIF_BUS_RST=0; USB_init(); _sdcc_external_startup();
    packet(on); quiet(); setup(0,9,1); packet(on); quiet(); setup(0x21,0x22,1);
    packet("TONE 400 10\nPULSE RED\n"); quiet(); assert(frame[9]==63);
    packet("SOUND ON\r\n"); quiet(); packet("TONE 4"); quiet(); packet("00 10\n");
    assert(PWM_CTRL==bPWM2_OUT_EN && PWM_CK_SE==156 && PWM_DATA2==128);
    assert((PIN_FUNC & bPWM2_PIN_X) && !(P3_MOD_OC & 2) && (P3_DIR_PU & 2));
    packet("TONE STOP\n"); quiet();
    for(i=0;i<sizeof(bad)/sizeof(*bad);i++) {char s[48]; snprintf(s,sizeof s,"TONE %s\n",bad[i]); packet(s); quiet();}
    packet("TONE 5000 1000\n"); assert(PWM_CK_SE==13 && TR2);
    sound_clock_init();
    assert(T2MOD==0x70 && RCAP2==1536);
    for(i=10;i<=1000;i++) {
        unsigned counts, wraps=0;
        sound_play(440,i); assert(TR2 && PWM_CK_SE==142);
        counts=65536u-T2COUNT;
        while(TR2 && wraps++<64) {
            TF2=1; sound_poll(); assert(!TF2);
            if(TR2) counts+=65536u-RCAP2;
        }
        quiet(); assert(counts==4000u*i);
    }
    for(i=400;i<=5000;i++) {
        sound_play(i,1000);
        assert(TR2 && PWM_CK_SE==(unsigned)(62500.0/i+0.5));
    }
    puts("Timer 2: every duration 10..1000 ms expired. PWM2: every divider 400..5000 Hz passed.");
    packet("SOUND OFF\nPULSE RED\n"); quiet();
    packet("SOUND ON\nCLEAR\nROW T3 ATTN\nPIX 1 FF000000\n"); quiet();
    packet("PULSE RED\n"); red_div=PWM_CK_SE; assert(TR2 && frame[9]==63);
    packet("PULSE GREEN\n"); assert(TR2 && PWM_CK_SE==red_div && frame[4]==63);
    while(TR2) { TF2=1; sound_poll(); }
    packet("PULSE GREEN\n"); assert(TR2 && PWM_CK_SE==31);
    packet("PULSE RED\n"); assert(TR2 && PWM_CK_SE==red_div);
    packet("TONE 440 100\n"); assert(TR2 && PWM_CK_SE==142);
    packet("CLEAR\n"); quiet(); packet("TONE 440 100\n"); assert(TR2);
    packet("IDLE\n"); quiet(); packet("TONE 440 100\n"); assert(TR2);
    packet("TONE 440 ");
    { const char queued[]="100\nSOUND ON\nTONE 440 100\n";
      USB_RX_LEN=sizeof queued-1; memcpy(EP2_buffer,queued,USB_RX_LEN); CDC_EP2_OUT(); }
    USB_MIS_ST=bUMS_SUSPEND; UIF_SUSPEND=1; USB_interrupt(); quiet(); assert(!CDC_available());
    USB_MIS_ST=0; UIF_SUSPEND=1; USB_interrupt(); display(); quiet();
    packet("100\n"); quiet(); packet("TONE 440 10\n"); assert(TR2);
    packet("X"); UIF_SUSPEND=1; USB_interrupt(); quiet();
    packet("TONE 400 10\n"); quiet(); /* Reject a pre-wake line suffix. */
    packet("TONE 440 10\n"); assert(TR2);
    { const char queued[]="TONE 400 10\nX";
      USB_RX_LEN=sizeof queued-1; memcpy(EP2_buffer,queued,USB_RX_LEN); CDC_EP2_OUT(); }
    USB_MIS_ST=bUMS_SUSPEND; UIF_SUSPEND=1; USB_interrupt(); quiet(); assert(!CDC_available());
    USB_MIS_ST=0; UIF_SUSPEND=1; USB_interrupt(); quiet();
    packet("TONE 400 10\n"); quiet(); /* Tail of the discarded packet lacked LF. */
    packet("TONE 440 10\n"); assert(TR2);
    packet("SOUND OFF\nX"); UIF_SUSPEND=1; USB_interrupt();
    packet("SOUND ON\nTONE 440 10\n"); quiet();
    packet("SOUND O"); setup(0x21,0x22,0); setup(0x21,0x22,1); packet("N\nPULSE RED\n"); quiet();
    packet(on); assert(TR2); setup(0x21,0x22,0); quiet(); setup(0x21,0x22,1); packet("PULSE RED\n"); quiet();
    packet(on); assert(TR2); setup(0,9,0); quiet(); setup(0,9,1); setup(0x21,0x22,1); packet("PULSE GREEN\n"); quiet();
    packet(on); assert(TR2); UIF_BUS_RST=1; USB_interrupt(); quiet(); UIF_BUS_RST=0; setup(0,9,1); setup(0x21,0x22,1); packet("PULSE RED\n"); quiet();
    puts("Sound: register setup, parser, limits, attention, completion, mute, stop, lifecycle and stale input passed");
    puts("Native: suspend stopped PWM2 and Timer 2, discarded queued and partial lines, and preserved permission only. Resume did not replay.");
    puts("Native: close, deconfigure and reset revoked permission. CLEAR and IDLE stopped output but kept permission.");
    puts("Native: red beat green in both orders, green LED stayed on, green audio worked after expiry, and manual TONE replaced red.");
    return 0;
}
