#pragma once

#define USB_VENDOR_ID       0xffff
#define USB_PRODUCT_ID      0x0126
#define USB_DEVICE_VERSION  0x0100
#define USB_MAX_POWER_mA    250

#define MANUFACTURER_STR    'w','o','k','h','o','u','s','e'
#define PRODUCT_STR         'A','g','e','n','t',' ','T','o','w','e','r',' ','L','i','g','h','t'
#define SERIAL_STR          '1'
#define INTERFACE_STR       'T','o','w','e','r'

void session_end(void);
void sound_boundary(void);
void tower_suspend(void);
void CDC_reset_buffers(void);

#define USB_SUSPEND_handler tower_suspend
#define USB_RESET_handler   session_end
