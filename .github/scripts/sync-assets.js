/**
 * Asset sync: finds Umas and outfits on GameTora that this repo has no pictures for yet and downloads them.
 * Runs in GitHub Actions (.github/workflows/sync-assets.yml), from the repo root. Needs Node 20 or newer, no packages.
 *
 * Per character folder (e.g. "SpecialWeek", the English name without spaces or punctuation):
 *   Icon.png                          characters/icons/chr_icon_<charId>.png
 *   3D Idles/Profile_<charId>.avif    render/profile/idle/<charId>.avif
 *   3D Idles/<Outfit>_<cardId>.avif   render/trainee/idle/<cardId>.avif   (an idle with the same card id under any name counts as present)
 *   Cards/<supportId>.png             supports/full/<supportId>.png       (support cards of that character)
 *   Chibis/<charId>_<row>_a.png / _b  characters/chibi/<cardId>_0010.png / _0011.png   (row = outfit number in card id order; a = neutral, b = happy)
 * Files that already exist are never downloaded again or replaced.
 *
 * .github/asset-sync-state.json remembers GameTora's data versions and what could not be downloaded yet. When GameTora's data has not
 * changed since the last run, only those leftovers are tried again; otherwise the full list is checked against the files in the repo
 * (on disk, without asking GameTora for anything that is already here).
 *
 * It also writes bot-data/ for the Discord bot, which downloads these files when it starts (so new Umas need no manual file edits):
 *   oshi_images.json    { charKey: { folder, idles: [{ label, file }] } }   from the "3D Idles" folders in this repo
 *   uma_icons.json      { "special week": { name, charId, urlName, icon, inOurList, file, folder } }
 *   uma_colors.json     { "special week": { name, main, sub, source } }
 *   oshi_stats.json     { cardId: [speed, stamina, power, guts, wit] }   (5-star base stats)
 *   oshi_aptitudes.json { cardId: { turf, dirt, sprint, mile, medium, long, front, pace, late, end } }
 *
 * Settings (environment): MAX_DOWNLOADS (per run, default 300; the rest follows in the next run), DRY_RUN=1 (only report, write nothing).
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const STATE_FILE = path.join(ROOT, '.github', 'asset-sync-state.json');
const MAX = Number(process.env.MAX_DOWNLOADS || 300);
const DRY = process.env.DRY_RUN === '1';
const UA = { 'User-Agent': 'topcord-asset-sync (GitHub Actions)' };
const SITE = 'https://gametora.com';
const MEDIA = 'https://media.gametora.com/umamusume';

/** GameTora's outfit names -> the names used in this repo. Unknown ones become e.g. "summer_trip" -> "SummerTrip". */
const OUTFIT_NAMES = {
  '': 'Original', fall_festival: 'Festival', larc: 'ProjectLx27Arc', blaze: 'BLAZE', tracen_ken: 'Tracenken', gff: 'GreatFoodFestival',
  island: 'DesertedIsland', alt: 'AltVersion', uaf: 'UAF', sports_fest: 'SportsFestival', five_point_five_anni: '55thAnni',
  grand_live: 'GrandConcert', twinkle: 'TheTwinkleLegends',
};
const outfitName = (v) => OUTFIT_NAMES[v ?? ''] ?? String(v).split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
const folderName = (name) => name.replace(/[^A-Za-z0-9]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { versions: null, missing: {} };
  }
}

/** Every file the repo should have: [{ file (relative), url, what }]. */
function plan(chars, cards, supports) {
  const folders = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  const today = new Date().toISOString().slice(0, 10);
  const out = [];
  for (const c of chars) {
    const own = cards.filter((x) => x.char_id === c.char_id && x.release && x.release <= today).sort((a, b) => a.card_id - b.card_id);
    if (!own.length) continue; // not a playable Uma (yet)
    const want = folderName(c.name_en);
    const folder = folders.find((f) => f.toLowerCase() === want.toLowerCase()) ?? want;
    const add = (file, url, what) => out.push({ file: path.posix.join(folder, file), url, what: `${c.name_en}: ${what}` });
    add('Icon.png', `${SITE}/images/umamusume/characters/icons/chr_icon_${c.char_id}.png`, 'icon');
    add(`3D Idles/Profile_${c.char_id}.avif`, `${MEDIA}/characters/render/profile/idle/${c.char_id}.avif`, 'profile idle');
    own.forEach((card, i) => {
      const name = outfitName(card.version);
      add(`3D Idles/${name}_${card.card_id}.avif`, `${MEDIA}/characters/render/trainee/idle/${card.card_id}.avif`, `${name} idle`);
      add(`Chibis/${c.char_id}_${i + 1}_a.png`, `${MEDIA}/characters/chibi/${card.card_id}_0010.png`, `${name} chibi (neutral)`);
      add(`Chibis/${c.char_id}_${i + 1}_b.png`, `${MEDIA}/characters/chibi/${card.card_id}_0011.png`, `${name} chibi (happy)`);
    });
    for (const s of supports.filter((x) => x.char_id === c.char_id && x.release && x.release <= today)) add(`Cards/${s.support_id}.png`, `${MEDIA}/supports/full/${s.support_id}.png`, `support card ${s.support_id}`);
  }
  return out;
}

const charKey = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, ''); // the same key the bot uses

/** Writes bot-data/*.json. Only rewrites a file when its content changed, so quiet runs make no commit. */
function writeBotData(chars, cards) {
  const playable = chars.filter((c) => cards.some((x) => x.char_id === c.char_id));
  const folders = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  const folderOf = (c) => folders.find((f) => f.toLowerCase() === folderName(c.name_en).toLowerCase());
  const images = {};
  const icons = {};
  const colors = {};
  for (const c of playable) {
    const folder = folderOf(c);
    const idleDir = folder && path.join(ROOT, folder, '3D Idles');
    if (idleDir && fs.existsSync(idleDir)) {
      const idles = fs
        .readdirSync(idleDir)
        .filter((f) => /_\d+\.avif$/.test(f))
        .map((file) => ({ label: file.replace(/_\d+\.avif$/, ''), file }))
        .sort((a, b) => (a.label === 'Original' ? -1 : b.label === 'Original' ? 1 : a.label.localeCompare(b.label)));
      if (idles.length) images[charKey(c.name_en)] = { folder, idles };
    }
    const k = c.name_en.toLowerCase();
    icons[k] = { name: c.name_en, charId: c.char_id, urlName: c.url_name, icon: `${SITE}/images/umamusume/characters/icons/chr_icon_${c.char_id}.png`, inOurList: true, file: `images/chr_icon_${c.char_id}.png`, folder: folder ?? null };
    if (c.color_main && c.color_sub) colors[k] = { name: c.name_en, main: `#${c.color_main}`, sub: `#${c.color_sub}`, source: 'gametora' };
  }
  const stats = {};
  const apt = {};
  for (const c of cards) {
    if (Array.isArray(c.five_star_stats)) stats[c.card_id] = c.five_star_stats;
    if (Array.isArray(c.aptitude) && c.aptitude.length >= 10) {
      const [turf, dirt, sprint, mile, medium, long, front, pace, late, end] = c.aptitude;
      apt[c.card_id] = { turf, dirt, sprint, mile, medium, long, front, pace, late, end };
    }
  }
  const out = { 'oshi_images.json': images, 'uma_icons.json': icons, 'uma_colors.json': colors, 'oshi_stats.json': stats, 'oshi_aptitudes.json': apt };
  const changed = [];
  for (const [name, value] of Object.entries(out)) {
    const file = path.join(ROOT, 'bot-data', name);
    const text = `${JSON.stringify(value, null, 1)}\n`;
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue;
    changed.push(name);
    if (DRY) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return changed;
}

/** Already in the repo? An idle counts under any outfit name, as long as the card id matches. */
function present(item) {
  const full = path.join(ROOT, item.file);
  if (fs.existsSync(full)) return true;
  const id = item.file.match(/^[^/]+\/3D Idles\/.+_(\d{6})\.avif$/)?.[1];
  if (!id) return false;
  const dir = path.dirname(full);
  return fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(`_${id}.avif`));
}

(async () => {
  const state = readState();
  const manifest = await getJson(`${SITE}/data/manifests/umamusume.json`);
  const versions = { characters: manifest.characters, cards: manifest['character-cards'], supports: manifest['support-cards'] };
  const changed = JSON.stringify(versions) !== JSON.stringify(state.versions);
  const [chars, cards, supports] = await Promise.all([
    getJson(`${SITE}/data/umamusume/characters.${versions.characters}.json`),
    getJson(`${SITE}/data/umamusume/character-cards.${versions.cards}.json`),
    getJson(`${SITE}/data/umamusume/support-cards.${versions.supports}.json`),
  ]);

  let todo;
  if (changed) {
    todo = plan(chars, cards, supports).filter((x) => !present(x));
    console.log(`GameTora data changed: ${todo.length} file(s) missing in the repo.`);
  } else {
    todo = Object.entries(state.missing ?? {}).map(([file, m]) => ({ file, ...m })).filter((x) => !present(x));
    console.log(`GameTora data unchanged: retrying ${todo.length} file(s) that were not available last time.`);
  }

  const got = [];
  const missing = {};
  let tries = 0;
  for (const item of todo) {
    const keep = { url: item.url, what: item.what, since: state.missing?.[item.file]?.since ?? new Date().toISOString().slice(0, 10) };
    if (DRY || tries >= MAX) {
      missing[item.file] = keep;
      continue;
    }
    tries += 1;
    try {
      const res = await fetch(item.url, { headers: UA });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const full = path.join(ROOT, item.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.from(await res.arrayBuffer()));
      got.push(item);
    } catch (err) {
      missing[item.file] = { ...keep, error: err.message };
    }
    await sleep(250); // gentle on GameTora
  }

  const dataChanged = writeBotData(chars, cards); // after the downloads, so new idles are listed
  const lines = [`## Asset sync${DRY ? ' (dry run)' : ''}`, '', `Downloaded: **${got.length}** · Not available yet: **${Object.keys(missing).length}**`, `Bot data updated: ${dataChanged.length ? dataChanged.join(', ') : 'no changes'}`, ''];
  if (got.length) lines.push('### Added', ...got.map((x) => `- ${x.what} → \`${x.file}\``), '');
  if (Object.keys(missing).length) lines.push('### Still missing', ...Object.entries(missing).slice(0, 200).map(([f, m]) => `- ${m.what} → \`${f}\`${m.error ? ` (${m.error})` : DRY ? '' : ' (next run)'}`), '');
  const report = lines.join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (DRY) return;
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, `${JSON.stringify({ versions, lastRun: new Date().toISOString(), missing }, null, 1)}\n`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
