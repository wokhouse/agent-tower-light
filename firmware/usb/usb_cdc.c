#include "usb_cdc.h"

__xdata CDC_LINE_CODING_TYPE CDC_lineCoding = {
  .baudrate = 115200,
  .stopbits = 0,
  .parity   = 0,
  .databits = 8
};

volatile __xdata uint8_t CDC_controlLineState = 0;
volatile __xdata uint8_t CDC_readByteCount    = 0;
volatile __xdata uint8_t CDC_readPointer      = 0;
volatile __xdata uint8_t CDC_writePointer     = 0;
volatile __bit           CDC_writeBusyFlag    = 0;

#define SET_LINE_CODING         0x20
#define GET_LINE_CODING         0x21
#define SET_CONTROL_LINE_STATE  0x22
#define CDC_TX_WAIT_GUARD       8000u

static uint8_t cdc_wait_tx_ready(void) {
  uint16_t guard = CDC_TX_WAIT_GUARD;
  while (CDC_writeBusyFlag && --guard) {
    USB_interrupt();
  }
  return !CDC_writeBusyFlag;
}

void CDC_flush(void) {
  if (!CDC_writeBusyFlag && CDC_writePointer) {
    CDC_writeBusyFlag = 1;
    UEP2_T_LEN = CDC_writePointer;
    UEP2_CTRL  = (UEP2_CTRL & ~MASK_UEP_T_RES) | UEP_T_RES_ACK;
    CDC_writePointer = 0;
  }
}

void CDC_write(char c) {
  if (!cdc_wait_tx_ready()) return;
  EP2_buffer[EP2_SIZE + CDC_writePointer++] = c;
  if (CDC_writePointer == EP2_SIZE) CDC_flush();
}

void CDC_print(char* str) {
  if (!cdc_wait_tx_ready()) return;
  while (*str) {
    if (!cdc_wait_tx_ready()) return;
    EP2_buffer[EP2_SIZE + CDC_writePointer++] = *str++;
    if (CDC_writePointer == EP2_SIZE) CDC_flush();
  }
}

void CDC_println(char* str) {
  if (!cdc_wait_tx_ready()) return;
  CDC_print(str);
  CDC_write('\n');
  CDC_flush();
}

char CDC_read(void) {
  char data;
  while (!CDC_readByteCount);
  data = EP2_buffer[CDC_readPointer++];
  if (--CDC_readByteCount == 0) {
    UEP2_CTRL = (UEP2_CTRL & ~MASK_UEP_R_RES) | UEP_R_RES_ACK;
  }
  return data;
}

void CDC_reset_buffers(void) {
  CDC_readByteCount = 0;
  CDC_readPointer   = 0;
  CDC_writePointer  = 0;
  CDC_writeBusyFlag = 0;
  CDC_controlLineState = 0;
  UEP2_CTRL = (UEP2_CTRL & ~MASK_UEP_R_RES) | UEP_R_RES_ACK;
}

void CDC_EP_init(void) {
  UEP1_DMA    = (uint16_t)(uintptr_t)EP1_buffer;
  UEP2_DMA    = (uint16_t)(uintptr_t)EP2_buffer;
  UEP1_CTRL   = bUEP_AUTO_TOG | UEP_T_RES_NAK;
  UEP2_CTRL   = bUEP_AUTO_TOG | UEP_T_RES_NAK | UEP_R_RES_ACK;
  UEP2_3_MOD  = bUEP2_RX_EN | bUEP2_TX_EN;
  UEP4_1_MOD  = bUEP1_TX_EN;
  UEP1_T_LEN  = 0;
  UEP2_T_LEN  = 0;
  CDC_readByteCount = 0;
  CDC_readPointer   = 0;
  CDC_writePointer  = 0;
  CDC_writeBusyFlag = 0;
}

uint8_t CDC_control(void) {
  uint8_t i;
  switch (USB_SetupReq) {
    case GET_LINE_CODING:
      if (USB_SetupTyp != 0xa1 || USB_SetupLen != sizeof(CDC_lineCoding)) return 0xff;
      for (i = 0; i < sizeof(CDC_lineCoding); i++) {
        EP0_buffer[i] = ((uint8_t*)&CDC_lineCoding)[i];
      }
      return sizeof(CDC_lineCoding);
    case SET_CONTROL_LINE_STATE:
      if (USB_SetupTyp != 0x21 || USB_SetupLen) return 0xff;
      CDC_controlLineState = EP0_buffer[2];
      return 0;
    case SET_LINE_CODING:
      if (USB_SetupTyp != 0x21 || USB_SetupLen != sizeof(CDC_lineCoding)) return 0xff;
      return 0;
    default:
      return 0xff;
  }
}

void CDC_EP0_OUT(void) {
  uint8_t i;
  if (USB_SetupReq == SET_LINE_CODING) {
    uint8_t n = sizeof(CDC_lineCoding) <= USB_RX_LEN ? sizeof(CDC_lineCoding) : USB_RX_LEN;
    for (i = 0; i < n; i++) {
      ((uint8_t*)&CDC_lineCoding)[i] = EP0_buffer[i];
    }
  }
  UEP0_CTRL = bUEP_T_TOG | UEP_T_RES_ACK | UEP_R_RES_ACK;
}

void CDC_EP2_IN(void) {
  UEP2_CTRL = (UEP2_CTRL & ~MASK_UEP_T_RES) | UEP_T_RES_NAK;
  CDC_writeBusyFlag = 0;
}

void CDC_EP2_OUT(void) {
  if (USB_ENUM_OK && USB_RX_LEN && USB_RX_LEN <= EP2_SIZE) {
    UEP2_CTRL = (UEP2_CTRL & ~MASK_UEP_R_RES) | UEP_R_RES_NAK;
    CDC_readByteCount = USB_RX_LEN;
    CDC_readPointer   = 0;
  }
}
