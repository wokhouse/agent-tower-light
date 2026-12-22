import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  BRIGHTNESS_RANGE,
  DEFAULT_BRIGHTNESS,
  SETTINGS_ID,
  SETTINGS_VERSION,
} from "./constants";

export const TowerSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  soundEnabled: z.boolean().default(true),
  chirpOnBlocked: z.boolean().default(true),
  chirpOnFinished: z.boolean().default(true),
  brightness: z
    .number()
    .int()
    .min(BRIGHTNESS_RANGE.min)
    .max(BRIGHTNESS_RANGE.max)
    .default(DEFAULT_BRIGHTNESS),
  includeBackground: z.boolean().default(false),
});

export type TowerSettingsValues = z.infer<typeof TowerSettingsSchema>;

export const DEFAULT_TOWER_SETTINGS: TowerSettingsValues = TowerSettingsSchema.parse({});

export const towerSettings = defineSettings({
  id: SETTINGS_ID,
  scope: "host",
  version: SETTINGS_VERSION,
  schema: TowerSettingsSchema,
});

export const TowerLightsSchema = z.object({
  blocked: z.boolean(),
  finished: z.boolean(),
  working: z.boolean(),
});

export type TowerLights = z.infer<typeof TowerLightsSchema>;

export const TowerCountsSchema = z.object({
  blocked: z.number().int().nonnegative(),
  finished: z.number().int().nonnegative(),
  working: z.number().int().nonnegative(),
});

export type TowerCounts = z.infer<typeof TowerCountsSchema>;

export const TowerStatusSchema = z.object({
  connected: z.boolean(),
  port: z.string().nullable(),
  lastError: z.string().nullable(),
  lights: TowerLightsSchema,
  counts: TowerCountsSchema,
});

export type TowerStatus = z.infer<typeof TowerStatusSchema>;

export const TowerTestActionSchema = z.enum([
  "blocked",
  "finished",
  "working",
  "chirp_blocked",
  "chirp_finished",
  "off",
  "sync",
]);

export type TowerTestAction = z.infer<typeof TowerTestActionSchema>;

export const towerStatusRpc = defineRpc({
  name: "tower.status",
  input: z.object({}),
  output: TowerStatusSchema,
});

export const towerTestRpc = defineRpc({
  name: "tower.test",
  input: z.object({
    action: TowerTestActionSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
  }),
});
