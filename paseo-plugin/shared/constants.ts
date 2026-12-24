export const TOWER_USB_VENDOR_ID = 0xffff;
export const TOWER_USB_PRODUCT_ID = 0x0126;

export const BRIGHTNESS_RANGE = {
  min: 4,
  max: 128,
} as const;
export const MAX_LAMP_BRIGHTNESS = 63;

export const BRIGHTNESS_PRESETS = [
  { label: "Low", value: 28 },
  { label: "Medium", value: 52 },
  { label: "High", value: BRIGHTNESS_RANGE.max },
] as const;

export const DEFAULT_BRIGHTNESS = 28;
export const OFF_CHANNEL_LEVEL = 0;

export const POLL_INTERVAL_MS = 600;
export const CLI_TIMEOUT_MS = 5000;
export const IOREG_TIMEOUT_MS = 3000;
export const IOREG_MAX_BUFFER_BYTES = 1024 * 1024;
export const CHIRP_COOLDOWN_MS = 1200;
export const COLD_WAKE_RESEND_MS = 30;
export const CLIENT_SYNC_TTL_MS = 15000;
export const CLIENT_HEARTBEAT_MS = 5000;
export const KEEPALIVE_INTERVAL_MS = 3000;
export const TEST_HOLD_MS = 5000;
export const CLOSE_WRITE_TIMEOUT_MS = 300;
export const STATUS_REFETCH_INTERVAL_MS = 2000;

export const IOREG_PATH = "/usr/sbin/ioreg";
export const STTY_PATH = "/bin/stty";
export const STTY_TIMEOUT_MS = 3000;
export const TOWER_BAUD_RATE = 115200;
export const PASEO_APP_BIN_PATH = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
export const HOMEBREW_PASEO_BIN_PATH = "/opt/homebrew/bin/paseo";
export const USR_LOCAL_PASEO_BIN_PATH = "/usr/local/bin/paseo";

export const SETTINGS_ID = "agent-tower-light-settings";
export const SETTINGS_VERSION = 1;
