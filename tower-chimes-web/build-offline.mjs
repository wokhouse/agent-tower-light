import { readFile, writeFile } from 'node:fs/promises';
import { hasTowerScore, scoreTrack } from './chimes.mjs';

try {
  const [catalogPath, output, ...extra] = process.argv.slice(2);
  if (!catalogPath || !output || extra.length) throw new Error('Usage: node build-offline.mjs CATALOG.json OUTPUT.html');
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  if (!Array.isArray(catalog)) throw new Error('Expected catalog groups');
  let playable = 0, preview = 0;
  for (const group of catalog) {
    if (typeof group.name !== 'string' || !Array.isArray(group.tracks)) throw new Error('Invalid catalog group');
    for (const track of group.tracks) {
      if (typeof track.title !== 'string') throw new Error(`Missing track title in ${group.name}`);
      if (!hasTowerScore(track)) { preview++; continue; }
      try { scoreTrack(track); } catch (error) { throw new Error(`${track.title}: ${error.message}`); }
      playable++;
    }
  }
  const data = JSON.stringify(catalog).replaceAll('<', '\\u003c');
  const client = await readFile(new URL('./chimes.mjs', import.meta.url), 'utf8');
  if (/<\/script/i.test(client)) throw new Error('Client script cannot be inlined safely');
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tower Chimes</title>
<style>
  :root { color-scheme: dark; background: #121510; color: #edf0e5; font-family: system-ui, sans-serif; }
  body { max-width: 42rem; padding: 1.8rem 1.2rem 3rem; margin: auto; }
  h1 { font-size: 2rem; margin: 0 0 1.2rem; }
  h2 { font-size: 1.15rem; margin: 1.8rem 0 .75rem; }
  button { cursor: pointer; font: inherit; text-align: left; color: inherit; background: #242a20;
    border: 1px solid #51594b; border-radius: .5rem; padding: .6rem .9rem; min-height: 2.75rem; }
  button:disabled { cursor: default; opacity: .55; }
  button:focus-visible { outline: 2px solid #bedd96; outline-offset: 3px; }
  button[data-connect]:not(:disabled) { background: #bedd96; color: #15200c; }
  section { display: flex; flex-wrap: wrap; gap: .5rem; }
  section h2 { flex-basis: 100%; }
  [role=status] { min-height: 1.4em; color: #c8d1bf; }
</style>
<main id="player"><h1>Tower Chimes</h1></main>
<script type="application/json" id="catalog">${data}</script>
<script type="module">
${client}
mountTowerChimes(document.getElementById('player'), JSON.parse(document.getElementById('catalog').textContent));
</script>
</html>
`;
  await writeFile(output, html, { flag: 'wx' });
  console.log(`${output}: ${playable} playable, ${preview} preview-only`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
