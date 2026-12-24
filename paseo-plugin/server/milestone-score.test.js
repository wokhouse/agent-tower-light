import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { scoreTrack } from "../../tower-chimes-web/chimes.mjs";
import { catalogUrl, outputUrl, renderScores, sources } from "../scripts/build-milestone-score.mjs";
import { MILESTONE_TUNE_IDS } from "../shared/milestones";
import { MILESTONE_DURATION_MS, MILESTONE_NOTES, MILESTONE_SCORES } from "./milestone-score";

const catalog = JSON.parse(readFileSync(catalogUrl, "utf8"));

it("ships every selected historical excerpt and can regenerate the exact bundle", () => {
  expect(Object.keys(sources)).toEqual(MILESTONE_TUNE_IDS);
  expect(Object.keys(MILESTONE_SCORES)).toEqual(MILESTONE_TUNE_IDS);
  expect(readFileSync(outputUrl, "utf8")).toBe(renderScores(catalog));
  for (const notes of Object.values(MILESTONE_SCORES)) {
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every(([, ...voices]) => voices.slice(0, 3).every(hz => hz === 0 || (hz >= 200 && hz <= 5000)))).toBe(true);
  }
});

it("bakes the entire Schubert catalog excerpt in the legacy X1 register", () => {
  const source = catalog.find(group => group.name === "Milestones").tracks
    .find(track => track.audio === "schubert-die-forelle-extended.wav");
  expect(source?.title).toContain("Die Forelle");
  const events = scoreTrack(source).map(([ms, ...voices]) => [ms, ...voices.map(hz => hz * 4)]);
  expect(Math.max(...events.map(([, lead]) => lead))).toBeLessThanOrEqual(5000);
  expect(MILESTONE_NOTES.map(row => row.slice(0, 4))).toEqual(events);
  expect(MILESTONE_DURATION_MS).toBe(events.reduce((sum, [ms]) => sum + ms, 0));
});
