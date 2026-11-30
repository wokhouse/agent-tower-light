idf_component_register(SRC_DIRS "."
                       PRIV_INCLUDE_DIRS "."
                       PRIV_REQUIRES vfs nvs_flash esp_timer esp_hw_support esp_lcd driver
                                     esp_driver_ledc esp_driver_usb_serial_jtag)
