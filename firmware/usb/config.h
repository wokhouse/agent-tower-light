#pragma once
/* Bench placeholders, not an allocation. */
#ifndef USB_VENDOR_ID
#define USB_VENDOR_ID 0xffff
#define USB_PRODUCT_ID 0x0126
#endif
#define USB_DEVICE_VERSION 0x0001
#define USB_MAX_POWER_mA 250
#define MANUFACTURER_STR 'P','r','o','t','o','t','y','p','e'
#define PRODUCT_STR 'U','S','B','-','D','A','T','A','-','1','2','6'
#define SERIAL_STR '0'
#define INTERFACE_STR 'T','o','w','e','r'
void session_end(void);
void tower_suspend(void);
#define USB_SUSPEND_handler tower_suspend
#define USB_RESET_handler session_end
