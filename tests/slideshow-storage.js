import { loadMusicFolder, saveMusicFolder } from '../web/data/slideshow-music-store.js';

const declaredChecks = 3;
const smokeClock = 'real';
const results = document.getElementById('results');
const lines = [];
let executed = 0;
let failures = 0;
async function check(name, run) {
  executed += 1;
  try { if (!await run()) throw new Error('assertion failed'); lines.push(`ok ${name}`); }
  catch (error) { failures += 1; lines.push(`FAIL ${name}: ${error.message}`); }
}
const folder = await navigator.storage.getDirectory();
const previous = await loadMusicFolder();
try {
  await check('save folder handle', async () => await saveMusicFolder(folder) === true);
  await check('restore folder handle', async () => {
    const restored = await loadMusicFolder();
    return restored && await folder.isSameEntry(restored);
  });
  await check('clear folder handle', async () => await saveMusicFolder(null) === true && await loadMusicFolder() === null);
} finally {
  if (!await saveMusicFolder(previous)) { failures += 1; lines.push('FAIL restore prior folder'); }
}
results.textContent = `${lines.join('\n')}\nSMOKE: ${failures || executed !== declaredChecks ? 'FAIL' : 'PASS'} (${executed} checks)`;
