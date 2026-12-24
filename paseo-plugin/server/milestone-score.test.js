import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { scoreTrack } from "../../tower-chimes-web/chimes.mjs";
import { MILESTONE_DURATION_MS, MILESTONE_NOTES } from "./milestone-score";

it("bakes the entire Schubert catalog excerpt in the legacy X1 register", () => {
  const catalog = JSON.parse(readFileSync(new URL("../../tower-chimes-web/catalog.json", import.meta.url), "utf8"));
  const source = catalog.find(group => group.name === "Milestones").tracks
    .find(track => track.audio === "schubert-die-forelle-extended.wav");
  expect(source?.title).toContain("Die Forelle");
  const events = scoreTrack(source).map(([ms, ...voices]) => [ms, ...voices.map(hz => hz * 4)]);
  expect(Math.max(...events.map(([, lead]) => lead))).toBeLessThanOrEqual(5000);
  expect(MILESTONE_NOTES.map(row => row.slice(0, 4))).toEqual(events);
  expect(MILESTONE_DURATION_MS).toBe(events.reduce((sum, [ms]) => sum + ms, 0));
});
