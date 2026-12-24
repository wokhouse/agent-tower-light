export const DEFAULT_MILESTONE_MINUTES = 30;
export const MIN_MILESTONE_MINUTES = 5;
export const MAX_MILESTONE_MINUTES = 1440;

export const SUCCESS_CHIME_IDS = ["stock", "rise", "bloom", "spark", "glint", "skip", "doorbell", "fanfare"] as const;
export const BLOCKED_CHIME_IDS = ["stock", "drop", "question", "minor", "knock", "detour", "sigh", "stumble"] as const;

export type SuccessChimeId = (typeof SUCCESS_CHIME_IDS)[number];
export type BlockedChimeId = (typeof BLOCKED_CHIME_IDS)[number];

const labels = { stock: "Default", minor: "Minor fall" } as const;
const options = <T extends string>(ids: readonly T[]) => ids.map((id) => ({
  id,
  label: labels[id as keyof typeof labels] ?? id.charAt(0).toUpperCase() + id.slice(1),
}));

export const SUCCESS_CHIME_OPTIONS = options(SUCCESS_CHIME_IDS);
export const BLOCKED_CHIME_OPTIONS = options(BLOCKED_CHIME_IDS);
