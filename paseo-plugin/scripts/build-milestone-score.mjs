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

export function renderScores(catalog) {
  const tracks = catalog.find(group => group.name === "Milestones").tracks;
  const entries = Object.entries(sources).map(([id, audio]) => {
    const matches = tracks.filter(track => track.audio === audio);
    if (matches.length !== 1) throw new Error(`Expected one catalog track for ${id}`);
    const events = scoreTrack(matches[0]);
    const maxHz = Math.max(...events.flatMap(([, ...voices]) => voices));
    const register = [4, 2, 1].find(factor => maxHz * factor <= 5000);
    if (!register) throw new Error(`Score exceeds the legacy X1 range: ${id}`);
    const rows = events.map(([ms, ...voices]) => {
      const pitch = voices.map(hz => hz * register);
      const gain = id === "die-forelle" && pitch[1] === 0 ? forelleGains[pitch[0]] : undefined;
      return `[${[ms, ...pitch, ...(gain === undefined ? [] : [gain])].join(", ")}]`;
    });
    const lines = [];
    for (let i = 0; i < rows.length; i += 4) lines.push(`    ${rows.slice(i, i + 4).join(", ")},`);
    return `  "${id}": [\n${lines.join("\n")}\n  ],`;
  });
  return `// Generated from the historical excerpts in tower-chimes-web/catalog.json.
// Regenerate with: node paseo-plugin/scripts/build-milestone-score.mjs
import { DEFAULT_MILESTONE_TUNE, type MilestoneTuneId } from "../shared/milestones";

export type MilestoneNote = readonly [ms: number, lead: number, harmony: number, accent: number, gain?: number];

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
