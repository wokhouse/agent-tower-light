export const MILESTONE_TUNE_IDS = [
  "die-forelle", "amaryllis", "mozart-piece-in-f", "mozart-march", "mendelssohn-allegro",
] as const;

export type MilestoneTuneId = (typeof MILESTONE_TUNE_IDS)[number];

export const DEFAULT_MILESTONE_TUNE: MilestoneTuneId = "die-forelle";

const labels: Record<MilestoneTuneId, string> = {
  "die-forelle": "Schubert · Die Forelle",
  amaryllis: "Amaryllis",
  "mozart-piece-in-f": "Mozart · Piece in F",
  "mozart-march": "Mozart · March in C",
  "mendelssohn-allegro": "Mendelssohn · Allegro",
};

export const MILESTONE_OPTIONS = MILESTONE_TUNE_IDS.map((id) => ({ id, label: labels[id] }));
