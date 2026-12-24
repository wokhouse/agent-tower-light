import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { scoreTrack } from "../../tower-chimes-web/chimes.mjs";

export const catalogUrl = new URL("../../tower-chimes-web/catalog.json", import.meta.url);
export const outputUrl = new URL("../server/milestone-score.ts", import.meta.url);
export const sources = {
  "die-forelle": "schubert-die-forelle-extended.wav",
  amaryllis: "amaryllis-extended.wav",
  "mozart-piece-in-f": "mozart-piece-in-f-k33b-extended.wav",
  "mozart-march": "mozart-march-in-c-k408-1-extended.wav",
  "mendelssohn-allegro": "mendelssohn-string-symphony-2-allegro-extended.wav",
};

// Exact frequency matches from the existing Die Forelle bench profile.
const forelleGains = { 2488: 103, 2636: 69, 2960: 45, 3324: 48, 3520: 53, 3952: 38, 4436: 58, 4700: 75 };

function renderShortChimes(catalog, groupName, filenamePrefix) {
  const group = catalog.find(({ name }) => name === groupName);
  return group.tracks.filter(({ audio }) => audio !== `${filenamePrefix}-current.wav`).map((track) => {
    const id = track.audio.slice(filenamePrefix.length + 1, -4);
    const rows = scoreTrack(track);
    if (rows.some(([, , harmony, accent]) => harmony !== 0 || accent !== 0)) {
      throw new Error(`Short chime must use one pitch at a time: ${track.audio}`);
    }
    if (!rows.length || rows.some(([, ...voices]) => voices.some(hz => hz !== 0 && (hz < 200 || hz > 5000)))) {
      throw new Error(`Short chime exceeds the legacy X1 range: ${track.audio}`);
    }
    return `  ${JSON.stringify(id)}: ${JSON.stringify(rows)},`;
  }).join("\n");
}

export function renderScores(catalog) {
  const tracks = catalog.find(group => group.name === "Milestones").tracks;
  const entries = Object.entries(sources).map(([id, audio]) => {
    const matches = tracks.filter(track => track.audio === audio);
    if (matches.length !== 1) throw new Error(`Expected one catalog track for ${id}`);
    const events = scoreTrack(matches[0]);
    const ending = events.findLastIndex(([, lead]) => lead !== 0);
    if (ending < 0 || !events[ending][2] || events.some(([, , harmony, accent], index) => accent || (index !== ending && harmony))) {
      throw new Error(`Milestone needs exactly one harmony voice on its final sounded note: ${id}`);
    }
    const maxHz = Math.max(...events.flatMap(([, ...voices]) => voices));
    // In these two tunes a lower register gives the hardware divider finer
    // pitch steps; transpose the entire excerpt, including the closing chord.
    const registers = id === "amaryllis" || id === "mozart-piece-in-f" ? [2, 1] : [4, 2, 1];
    const register = registers.find(factor => maxHz * factor <= 5000 &&
      events.every(([, lead, harmony]) => !lead || harmony || lead * factor >= 400));
    if (!register) throw new Error(`Score does not fit the shared hardware and mixer pitch ranges: ${id}`);
    const rows = events.map(([ms, ...voices]) => {
      const pitch = voices.map(hz => hz * register);
      const gain = id === "die-forelle" && pitch[1] === 0 ? forelleGains[pitch[0]] : undefined;
      return `[${[ms, ...pitch, ...(gain === undefined ? [] : [gain])].join(", ")}]`;
    });
    const lines = [];
    for (let i = 0; i < rows.length; i += 4) lines.push(`    ${rows.slice(i, i + 4).join(", ")},`);
    return `  "${id}": [\n${lines.join("\n")}\n  ],`;
  });
  return `// Generated from the existing chimes and historical excerpts in tower-chimes-web/catalog.json.
// Regenerate with: node paseo-plugin/scripts/build-milestone-score.mjs
import type { BlockedChimeId, SuccessChimeId } from "../shared/chimes";
import { DEFAULT_MILESTONE_TUNE, type MilestoneTuneId } from "../shared/milestones";

export type MilestoneNote = readonly [ms: number, lead: number, harmony: number, accent: number, gain?: number];

export const SUCCESS_CHIME_SCORES: Readonly<Record<Exclude<SuccessChimeId, "stock">, readonly MilestoneNote[]>> = {
${renderShortChimes(catalog, "Success", "success")}
};

export const BLOCKED_CHIME_SCORES: Readonly<Record<Exclude<BlockedChimeId, "stock">, readonly MilestoneNote[]>> = {
${renderShortChimes(catalog, "Failure / blocked", "failure")}
};

export const MILESTONE_SCORES: Readonly<Record<MilestoneTuneId, readonly MilestoneNote[]>> = {
${entries.join("\n")}
};

export const MILESTONE_NOTES = MILESTONE_SCORES[DEFAULT_MILESTONE_TUNE];
export const MILESTONE_DURATION_MS = MILESTONE_NOTES.reduce((sum, [ms]) => sum + ms, 0);
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = renderScores(JSON.parse(readFileSync(catalogUrl, "utf8")));
  if (process.argv.includes("--check")) {
    if (readFileSync(outputUrl, "utf8") !== output) throw new Error("Milestone scores need regeneration");
  } else {
    writeFileSync(outputUrl, output);
  }
}
