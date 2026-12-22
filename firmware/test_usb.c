/* Run production USB handlers against register storage, not a USB bus. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#define __code
#define __xdata
#define __pdata
#define __at(x)
#define __sbit uint8_t
#define __bit uint8_t
#define __sfr uint8_t
#define __sfr16 uint16_t
#define __sfr32 uint32_t
#define TOWER_HOST_TEST
#define CLK_config() ((void)0)
static unsigned test_frames;
#define main tower_entry
#include "tower.c"
#undef main
#include "usb/usb_handler.c"
#include "usb/usb_cdc.c"
USB_DEV_DESCR DevDescr;
USB_CFG_DESCR_CDC CfgDescr;
uint16_t LangDescr[2], ManufDescr[2], ProdDescr[2], SerDescr[2], InterfDescr[2];

static void setup(uint8_t type,uint8_t req,uint8_t value) {
    memset(EP0_buffer,0,8); EP0_buffer[0]=type; EP0_buffer[1]=req; EP0_buffer[2]=value;
    USB_EP0_SETUP();
}
static void packet(const char *data) {
    USB_RX_LEN=strlen(data); memcpy(EP2_buffer,data,USB_RX_LEN);
    U_TOG_OK=1; CDC_EP2_OUT();
    while(CDC_available()) feed(CDC_read());
    display();
}
static void active(void) {
    setup(0,9,1); setup(0x21,0x22,1);
    packet("ROW T1 RUN\n"); assert(powered && !EN_N && !TF1);
    TF1=1; display(); assert(!dirty && !TF1);
}
int legacy_usb_tests(void) {
    off(); USB_init(); packet("ROW T1 RUN\n"); assert(!powered && !test_frames);
    setup(0,9,2); assert(!USB_ENUM_OK);
    setup(0,9,1); packet("ROW T1 RUN\n"); assert(!powered);
    active(); assert(test_frames==1);
    USB_MIS_ST=bUMS_SUSPEND; UIF_SUSPEND=1; USB_interrupt(); display();
    assert(EN_N && !DIN && !powered && (PCON & PD));
    USB_MIS_ST=0; display(); assert(powered); TF1=1; display(); assert(test_frames==2);
    packet("ROW T2 DO"); memcpy(EP2_buffer,"NE\n",3); USB_RX_LEN=3; CDC_EP2_OUT();
    setup(0x21,0x22,0); assert(!powered && !CDC_available() && !frame[2]);
    setup(0x21,0x22,1); packet("NE\n"); assert(!frame[4] && !powered);
    active(); setup(0,9,0); display(); assert(EN_N && !DIN && !USB_ENUM_OK && !powered);
    active(); UIF_BUS_RST=1; USB_interrupt(); assert(EN_N && !DIN && !USB_ENUM_OK && !USB_Config && !CDC_getDTR());
    puts("USB register harness: configuration, DTR, suspend/resume, deconfiguration and bus reset passed");
    return 0;
}
