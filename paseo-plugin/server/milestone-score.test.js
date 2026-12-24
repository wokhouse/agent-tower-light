import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { scoreTrack } from "../../tower-chimes-web/chimes.mjs";
import { catalogUrl, outputUrl, renderScores, sources } from "../scripts/build-milestone-score.mjs";
import { MILESTONE_TUNE_IDS } from "../shared/milestones";
import { BLOCKED_CHIME_IDS, SUCCESS_CHIME_IDS } from "../shared/chimes";
import { TowerSettingsSchema } from "../shared/contracts";
import { BLOCKED_CHIME_SCORES, MILESTONE_DURATION_MS, MILESTONE_NOTES, MILESTONE_SCORES, SUCCESS_CHIME_SCORES } from "./milestone-score";

const catalog = JSON.parse(readFileSync(catalogUrl, "utf8"));

it("retains stock and the saved tune when upgrading settings and bounds the milestone threshold", () => {
  expect(TowerSettingsSchema.parse({ milestoneTune: "amaryllis", soundEnabled: false })).toMatchObject({
    successChime: "stock", blockedChime: "stock", milestoneEnabled: true, milestoneMinutes: 30,
    milestoneTune: "amaryllis", soundEnabled: false,
  });
  for (const minutes of [5, 1440]) expect(TowerSettingsSchema.safeParse({ milestoneMinutes: minutes }).success).toBe(true);
  for (const minutes of [4, 5.5, 1441, "5"]) expect(TowerSettingsSchema.safeParse({ milestoneMinutes: minutes }).success).toBe(false);
  expect(TowerSettingsSchema.safeParse({ successChime: "drop" }).success).toBe(false);
});

it("packages each short choice from its existing catalog entry without changing the events", () => {
  for (const [name, prefix, ids, scores] of [
    ["Success", "success", SUCCESS_CHIME_IDS, SUCCESS_CHIME_SCORES],
    ["Failure / blocked", "failure", BLOCKED_CHIME_IDS, BLOCKED_CHIME_SCORES],
  ]) {
    expect(Object.keys(scores)).toEqual(ids.slice(1));
    const tracks = catalog.find(group => group.name === name).tracks;
    for (const [id, notes] of Object.entries(scores)) {
      expect(notes).toEqual(scoreTrack(tracks.find(track => track.audio === `${prefix}-${id}.wav`)));
      expect(notes.every(([, , harmony, accent]) => harmony === 0 && accent === 0)).toBe(true);
      expect(notes.reduce((sum, [ms]) => sum + ms, 0)).toBeLessThan(500);
    }
  }
});

it("rejects a regular chime containing harmony during bundle generation", () => {
  const changed = structuredClone(catalog);
  const rise = changed[0].tracks.find(track => track.audio === "success-rise.wav");
  const last = rise.score_ms_and_voices.at(-1);
  last[1] = `${last[1].split(" ")[0]} ${rise.score_ms_and_voices[0][1]}`;
  expect(() => renderScores(changed)).toThrow(/Short chime must use one pitch at a time: success-rise\.wav/);
});

it("ships every selected historical excerpt and can regenerate the exact bundle", () => {
  expect(Object.keys(sources)).toEqual(MILESTONE_TUNE_IDS);
  expect(Object.keys(MILESTONE_SCORES)).toEqual(MILESTONE_TUNE_IDS);
  expect(readFileSync(outputUrl, "utf8")).toBe(renderScores(catalog));
  for (const notes of Object.values(MILESTONE_SCORES)) {
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every(([, ...voices]) => voices.slice(0, 3).every(hz => hz === 0 || (hz >= 200 && hz <= 5000)))).toBe(true);
    const ending = notes.findLastIndex(([, lead]) => lead !== 0);
    expect(notes[ending][2]).toBeGreaterThan(0);
    expect(notes[ending]).toHaveLength(4); // A chord cannot carry solo gain.
    expect(notes.every(([, , harmony, accent], i) => !accent && (!harmony || i === ending))).toBe(true);
  }
});

it("rejects harmony before the end of a milestone", () => {
  const changed = structuredClone(catalog);
  const track = changed.find(({ name }) => name === "Milestones").tracks.find(({ audio }) => audio === sources["die-forelle"]);
  track.score_units_and_voices[0][1] += " C#5";
  expect(() => renderScores(changed)).toThrow("Milestone needs exactly one harmony voice on its final sounded note: die-forelle");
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

it.each(["amaryllis", "mozart-piece-in-f"])("bakes %s down one octave for finer hardware pitch steps", id => {
  const track = catalog.find(({ name }) => name === "Milestones").tracks.find(({ audio }) => audio === sources[id]);
  const source = scoreTrack(track);
  expect(MILESTONE_SCORES[id]).toEqual(source.map(([ms, ...pitches]) => [ms, ...pitches.map(hz => hz * 2)]));
  const worst = scale => Math.max(...source.filter(([, lead, harmony]) => lead && !harmony).map(([, lead]) => {
    const hz = lead * scale;
    return Math.abs(1200 * Math.log2((62500 / Math.round(62500 / hz)) / hz));
  }));
  expect(worst(2)).toBeLessThan(worst(4));
});
