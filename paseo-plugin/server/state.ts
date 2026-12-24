import { z } from "zod";
import { BRIGHTNESS_RANGE, MAX_LAMP_BRIGHTNESS, OFF_CHANNEL_LEVEL } from "../shared/constants";
import type { TowerCounts, TowerLights, TowerSettingsValues } from "../shared/contracts";

export const WorkspaceEntrySchema = z
  .object({
    id: z.string().optional(),
    workspaceId: z.string().optional(),
    status: z.string().optional(),
    indicator: z.string().nullable().optional(),
    background: z.boolean().optional(),
    archivedAt: z.string().nullable().optional(),
  })
  .transform((entry) => ({
    id: entry.workspaceId ?? entry.id ?? "",
    status: entry.indicator ?? entry.status ?? "done",
    background: entry.background ?? false,
    archived: entry.archivedAt !== undefined && entry.archivedAt !== null,
  }))
  .refine((entry) => entry.id.length > 0, {
    message: "Workspace entry must have an id or workspaceId",
  });

export type NormalizedWorkspace = z.infer<typeof WorkspaceEntrySchema>;

export const WorkspaceCliOutputSchema = z.array(WorkspaceEntrySchema);

export type ParseWorkspacesResult =
  | { readonly ok: true; readonly workspaces: readonly NormalizedWorkspace[] }
  | { readonly ok: false; readonly error: string };

const parseJsonUnknown = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

export const parseWorkspaceCliOutput = (stdout: string): ParseWorkspacesResult => {
  const json = parseJsonUnknown(stdout);
  if (!json.ok) {
    return { ok: false, error: "paseo CLI returned invalid JSON" };
  }
  const parsed = WorkspaceCliOutputSchema.safeParse(json.value);
  if (!parsed.success) {
    return { ok: false, error: `paseo CLI JSON schema mismatch: ${parsed.error.message}` };
  }
  return { ok: true, workspaces: parsed.data };
};

export interface TowerSnapshot {
  readonly blockedIds: ReadonlySet<string>;
  readonly finishedIds: ReadonlySet<string>;
  readonly workingIds: ReadonlySet<string>;
  readonly lights: TowerLights;
  readonly counts: TowerCounts;
}

export type TowerChirpKind = "blocked" | "finished" | null;

export interface TowerTransition {
  readonly snapshot: TowerSnapshot;
  readonly chirp: TowerChirpKind;
}

const BLOCKED_STATUSES: ReadonlySet<string> = new Set(["needs_input", "failed"]);
const FINISHED_STATUSES: ReadonlySet<string> = new Set(["attention"]);
const WORKING_STATUSES: ReadonlySet<string> = new Set(["running", "waiting"]);

export const EMPTY_LIGHTS: TowerLights = {
  blocked: false,
  finished: false,
  working: false,
};

export const EMPTY_COUNTS: TowerCounts = {
  blocked: 0,
  finished: 0,
  working: 0,
};

const hasNewId = (current: ReadonlySet<string>, previous: ReadonlySet<string>): boolean =>
  Array.from(current).some((id) => !previous.has(id));

export const summarizeWorkspaces = (
  workspaces: readonly NormalizedWorkspace[],
  includeBackground: boolean,
): TowerSnapshot => {
  const visible = workspaces.filter(
    (workspace) => !workspace.archived && (includeBackground || !workspace.background),
  );
  const blockedIds = new Set(
    visible
      .filter((workspace) => BLOCKED_STATUSES.has(workspace.status))
      .map((workspace) => workspace.id),
  );
  const finishedIds = new Set(
    visible
      .filter((workspace) => FINISHED_STATUSES.has(workspace.status))
      .map((workspace) => workspace.id),
  );
  const workingIds = new Set(
    visible
      .filter((workspace) => WORKING_STATUSES.has(workspace.status))
      .map((workspace) => workspace.id),
  );

  return {
    blockedIds,
    finishedIds,
    workingIds,
    lights: {
      blocked: blockedIds.size > 0,
      finished: finishedIds.size > 0,
      working: workingIds.size > 0,
    },
    counts: {
      blocked: blockedIds.size,
      finished: finishedIds.size,
      working: workingIds.size,
    },
  };
};

export const computeTowerTransition = (
  previous: TowerSnapshot | null,
  workspaces: readonly NormalizedWorkspace[],
  settings: TowerSettingsValues,
): TowerTransition => {
  const snapshot = summarizeWorkspaces(workspaces, settings.includeBackground);

  if (previous === null || !settings.enabled || !settings.soundEnabled) {
    return { snapshot, chirp: null };
  }

  if (settings.chirpOnBlocked && hasNewId(snapshot.blockedIds, previous.blockedIds)) {
    return { snapshot, chirp: "blocked" };
  }

  if (settings.chirpOnFinished && hasNewId(snapshot.finishedIds, previous.finishedIds)) {
    return { snapshot, chirp: "finished" };
  }

  return { snapshot, chirp: null };
};

export const clampBrightness = (value: number): number =>
  Math.min(BRIGHTNESS_RANGE.max, Math.max(BRIGHTNESS_RANGE.min, Math.round(value)));

export const formatStateCommand = (lights: TowerLights, brightness: number, invertLedOrder = false): string => {
  if (!lights.blocked && !lights.finished && !lights.working) {
    return "O\n";
  }
  const level = clampBrightness(brightness);
  // Scale from the High balance, based on OPSCO SKC6812RGBW Rev B/1, p. 8.
  const scale = level / BRIGHTNESS_RANGE.max;
  const red = lights.blocked ? Math.round(105 * scale) : OFF_CHANNEL_LEVEL;
  const green = lights.finished ? Math.round(42 * scale) : OFF_CHANNEL_LEVEL;
  const blue = lights.working ? level : OFF_CHANNEL_LEVEL;
  return `S ${red} ${green} ${blue}${invertLedOrder ? " 1" : ""}\n`;
};

export const formatChirpCommand = (kind: Exclude<TowerChirpKind, null>): string =>
  kind === "blocked" ? "C B\n" : "C F\n";

/**
 * Lamp frames are the white channels only; the firmware clears them on the next
 * `S`/`O`, so resuming mirroring needs no extra command beyond a state re-render.
 */
export const formatLampCommand = (brightness: number): string =>
  `L ${Math.min(clampBrightness(brightness), MAX_LAMP_BRIGHTNESS)}\n`;

export const lightsEqual = (left: TowerLights | null, right: TowerLights): boolean =>
  left !== null &&
  left.blocked === right.blocked &&
  left.finished === right.finished &&
  left.working === right.working;
