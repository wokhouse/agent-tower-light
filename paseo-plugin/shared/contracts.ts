import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  BRIGHTNESS_RANGE,
  DEFAULT_BRIGHTNESS,
  SETTINGS_ID,
  SETTINGS_VERSION,
} from "./constants";
import { DEFAULT_MILESTONE_TUNE, MILESTONE_TUNE_IDS } from "./milestones";

export const MilestoneTuneSchema = z.enum(MILESTONE_TUNE_IDS);

export const TowerSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  soundEnabled: z.boolean().default(true),
  chirpOnBlocked: z.boolean().default(true),
  chirpOnFinished: z.boolean().default(true),
  milestoneTune: MilestoneTuneSchema.default(DEFAULT_MILESTONE_TUNE),
  brightness: z
    .number()
    .int()
    .min(BRIGHTNESS_RANGE.min)
    .max(BRIGHTNESS_RANGE.max)
    .default(DEFAULT_BRIGHTNESS),
  includeBackground: z.boolean().default(false),
  includeRemoteHosts: z.boolean().default(true),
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

export const SyncSourceSchema = z.enum(["client", "cli", "none"]);

export type SyncSource = z.infer<typeof SyncSourceSchema>;

export const TowerStatusSchema = z.object({
  connected: z.boolean(),
  port: z.string().nullable(),
  lastError: z.string().nullable(),
  lights: TowerLightsSchema,
  counts: TowerCountsSchema,
  syncSource: SyncSourceSchema,
  syncedHosts: z.number().int().nonnegative(),
  lamp: z.boolean(),
});

export type TowerStatus = z.infer<typeof TowerStatusSchema>;

export const TowerTestActionSchema = z.enum([
  "blocked",
  "finished",
  "working",
  "all_on",
  "chirp_blocked",
  "chirp_finished",
  "preview_tune",
  "stop_preview",
  "off",
  "sync",
  "lamp_on",
  "lamp_off",
]);

export type TowerTestAction = z.infer<typeof TowerTestActionSchema>;

export const SyncedWorkspaceInputSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  background: z.boolean().default(false),
});

export type SyncedWorkspaceInput = z.infer<typeof SyncedWorkspaceInputSchema>;

export const towerStatusRpc = defineRpc({
  name: "tower.status",
  input: z.object({}),
  output: TowerStatusSchema,
});

export const towerTestRpc = defineRpc({
  name: "tower.test",
  input: z.object({
    action: TowerTestActionSchema,
    tune: MilestoneTuneSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
  }),
});

export const towerSyncWorkspacesRpc = defineRpc({
  name: "tower.sync_workspaces",
  input: z.object({
    workspaces: z.array(SyncedWorkspaceInputSchema),
    hostCount: z.number().int().positive(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});
