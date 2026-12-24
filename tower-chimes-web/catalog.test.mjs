import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hasTowerScore, scoreTrack } from './chimes.mjs';

const catalog = JSON.parse(readFileSync(new URL('./catalog.json', import.meta.url)));
const tracks = catalog.flatMap(group => group.tracks);

test('the checked-in audition catalog has 21 playable scores and no duplicate tracks', () => {
  assert.equal(tracks.length, 21);
  assert.equal(new Set(tracks.map(track => track.audio)).size, tracks.length);
  const playable = tracks.filter(hasTowerScore);
  assert.equal(playable.length, tracks.length);
  for (const track of playable) assert(scoreTrack(track).length > 0, track.title);
});

test('milestones stop at their selected phrase boundaries or endings', () => {
  const { tracks } = catalog.find(group => group.name === 'Milestones');
  assert.equal(tracks.length, 5);
  const excerpts = [
    ['Section A (second half)', [4, ...Array(7).fill(8), 4], 11_328],
    ['Opening pickup and bars 1–20', [2, ...Array(20).fill(8)], 17_820],
    ['1–12', Array(12).fill(8), 10_560],
    ['1–8 (through the first rest)', [...Array(7).fill(16), 8], 15_360],
    ['1–8', Array(8).fill(16), 12_928],
  ];
  for (const [i, track] of tracks.entries()) {
    const [source, bars, duration] = excerpts[i];
    assert.match(track.audio, /-extended\.wav$/);
    const { source_bars, bar_units } = track.excerpt;
    assert.equal(source_bars, source, track.title);
    assert.deepEqual(bar_units, bars, track.title);
    const scoreUnits = track.score_units_and_voices.reduce((total, [units]) => total + units, 0);
    assert.equal(scoreUnits, bars.reduce((total, units) => total + units, 0), track.title);
    const deviceMs = scoreTrack(track).reduce((ms, [duration]) => ms + duration, 0);
    assert.equal(deviceMs, duration, track.title);
    assert.equal(track.duration_ms, deviceMs + 410, `${track.title}: preview includes lead-in and tail`);
  }
});

test('Amaryllis cites the dated Ditson piano edition', () => {
  const track = tracks.find(item => item.audio === 'amaryllis-extended.wav');
  assert.equal(track.source, 'https://s9.imslp.org/files/imglnks/usimg/e/e0/IMSLP924622-PMLP465431-GhyLouisDitson.pdf');
  assert.match(track.source_edition, /Oliver Ditson & Co\., 1872.*#924622/);
  assert.equal(track.excerpt.meter, '4/4');
});

test('Amaryllis starts at the flowing reprise and keeps its ending', () => {
  const track = tracks.find(item => item.audio === 'amaryllis-extended.wav');
  const events = scoreTrack(track);
  assert.deepEqual(events.slice(0, 4), [[354, 698, 0, 0], [354, 784, 0, 0], [354, 698, 0, 0], [354, 932, 0, 0]]);
  assert.deepEqual(events.slice(-4), [[177, 587, 0, 0], [177, 523, 0, 0], [531, 466, 698, 0], [177, 0, 0, 0]]);
});

const forelle = tracks.find(track => track.title.includes('Die Forelle'));
const march = tracks.find(track => track.title.includes('K. 408 No. 1'));

test('the vocal score and orchestral march cite the scanned historical editions', () => {
  assert.equal(forelle.source, 'https://www.digitale-sammlungen.de/en/view/bsb00044999?page=145');
  assert.match(forelle.source_edition, /Breitkopf & Härtel, 1895.*F\.S\. 673/);
  assert.equal(march.source, 'https://s9.imslp.org/files/imglnks/usimg/0/08/IMSLP78949-PMLP55008-Mozart_Werke_Breitkopf_Serie_10_KV408.pdf');
  assert.match(march.source_edition, /Breitkopf & Härtel, 1881.*W\.A\.M\. 408/);
});

test('Die Forelle preserves the pickup, repeated attacks, vocal rest, and stanza cadence', () => {
  const rows = scoreTrack(forelle).map(event => event.slice(0, 2));
  assert.deepEqual(rows.slice(0, 9), [
    [220, 659], [220, 880], [220, 880], [220, 1109], [220, 1109],
    [440, 880], [220, 659], [110, 0], [110, 659],
  ]);
  assert.deepEqual(rows.slice(-6), [[330, 659], [110, 659], [220, 988], [220, 831], [440, 880], [440, 0]]);
});

test('the K. 408 march follows the upper oboe and first violin through the first rest in bar 8', () => {
  const rows = scoreTrack(march).map(event => event.slice(0, 2));
  assert.deepEqual(rows.slice(0, 3), [[1024, 523], [768, 523], [256, 523]]);
  assert.deepEqual(rows.slice(7, 15), [
    [384, 784], [128, 880], [384, 698], [128, 784], [384, 659], [128, 698], [384, 587], [128, 659],
  ]);
  assert.deepEqual(rows.slice(-9), [
    [512, 784], [384, 1047], [128, 1047], [512, 1047], [256, 1047], [128, 988], [128, 880], [512, 784], [512, 0],
  ]);
});

test('K. 33b cites the 1766 autograph and identifies the arranged closing fifth', () => {
  const track = tracks.find(item => item.audio === 'mozart-piece-in-f-k33b-extended.wav');
  assert.equal(track.source, 'https://doi.org/10.7891/e-manuscripta-45083');
  assert.match(track.source_edition, /1766.*Ms Z XI 101/);
  assert.equal(track.source_license, 'Public Domain Mark 1.0');
  assert.match(track.arrangement, /closing C5.*tower voicing.*not.*autograph/);
  const events = scoreTrack(track);
  assert.equal(events.length, 56);
  assert.deepEqual(events.slice(0, 2), [[220, 1047, 0, 0], [220, 1047, 0, 0]]);
  assert.deepEqual(events.slice(-2), [[440, 698, 0, 0], [440, 698, 523, 0]]);
});

test('Mendelssohn cites the 1821 autograph and keeps the written close of bar 8', () => {
  const track = tracks.find(item => item.audio === 'mendelssohn-string-symphony-2-allegro-extended.wav');
  assert.match(track.source_edition, /1821.*Mus\.ms\.autogr/);
  assert.equal(track.source, 'https://www.deutsche-digitale-bibliothek.de/item/OV6OGF3AGPNVKW3PP7WBWICCEHH6GVU5');
  const events = scoreTrack(track);
  assert.equal(events.length, 69);
  assert.deepEqual(events.slice(-2), [[404, 880, 740, 0], [404, 0, 0, 0]]);
});

test('Amaryllis is restored with a qualified composer credit, and Die Forelle credits Schubert', () => {
  const { tracks } = catalog.find(group => group.name === 'Milestones');
  assert(tracks.some(track => /Beaujoyeulx.*attrib\..*Amaryllis/.test(track.title)));
  assert(tracks.some(track => /Schubert.*Die Forelle/.test(track.title)));
  assert(tracks.every(track => !/Zojirushi|Samsung/i.test(track.title)));
});

test('regular success and blocked chimes play one pitch at a time', () => {
  for (const group of catalog.filter(({ name }) => name !== 'Milestones')) {
    for (const track of group.tracks) {
      assert(scoreTrack(track).every(([, , harmony, accent]) => harmony === 0 && accent === 0), track.title);
    }
  }
});

test('each milestone has one harmony voice on its last sounded note only', () => {
  const { tracks } = catalog.find(group => group.name === 'Milestones');
  const endings = new Map([
    ['amaryllis-extended.wav', [531, 466, 698, 0]],
    ['schubert-die-forelle-extended.wav', [440, 880, 554, 0]],
    ['mozart-piece-in-f-k33b-extended.wav', [440, 698, 523, 0]],
    ['mozart-march-in-c-k408-1-extended.wav', [512, 784, 659, 0]],
    ['mendelssohn-string-symphony-2-allegro-extended.wav', [404, 880, 740, 0]],
  ]);
  assert.equal(tracks.length, endings.size);
  for (const track of tracks) {
    const events = scoreTrack(track);
    const ending = events.findLastIndex(([, lead]) => lead !== 0);
    assert.deepEqual(events[ending], endings.get(track.audio), track.title);
    assert(events.every(([, , harmony, third], index) => index === ending || (!harmony && !third)), track.title);
  }
});
