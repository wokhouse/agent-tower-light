import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hasTowerScore, scoreTrack } from './chimes.mjs';

const catalog = JSON.parse(readFileSync(new URL('./catalog.json', import.meta.url)));
const tracks = catalog.flatMap(group => group.tracks);

test('the checked-in audition catalog has 20 playable scores and no duplicate tracks', () => {
  assert.equal(tracks.length, 20);
  assert.equal(new Set(tracks.map(track => track.audio)).size, tracks.length);
  const playable = tracks.filter(hasTowerScore);
  assert.equal(playable.length, 20);
  for (const track of playable) assert(scoreTrack(track).length > 0, track.title);
});

test('milestones only contain extended tracks between 20 and 25 seconds', () => {
  const { tracks } = catalog.find(group => group.name === 'Milestones');
  assert.equal(tracks.length, 4);
  for (const track of tracks) {
    assert.match(track.audio, /-extended\.wav$/);
    assert(track.duration_ms >= 20_000 && track.duration_ms <= 25_000, track.title);
    const deviceMs = scoreTrack(track).reduce((ms, [duration]) => ms + duration, 0);
    assert(deviceMs >= 20_000 && deviceMs <= 25_000, `${track.title}: ${deviceMs} ms on device`);
  }
});

test('the amended march and Mendelssohn excerpt keep their simultaneous chords', () => {
  for (const [name, count] of [
    ['mozart-march-in-c-k408-1-extended.wav', 6],
    ['mendelssohn-string-symphony-2-allegro-extended.wav', 9],
  ]) {
    const track = tracks.find(track => track.audio === name);
    assert(track, name);
    assert.equal(scoreTrack(track).filter(([, , harmony]) => harmony !== 0).length, count);
  }
});
