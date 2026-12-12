// Posts every scheduled Instagram, Facebook, Threads and Pinterest post whose time has come, oldest first, and records it in plan/posted.json.
// Run by the "Post due" job every 10 minutes. Order is sacred: if a post fails, that account stops until the next run retries it.
// Stories: any sequence with platform "Instagram Story" (Alice's, or a book plan's stories-<book>) posts as its 'as' account, at most two a run.
// Guards: at most MAX posts a run; an Instagram account with 90 or more API posts (Meta's quota is 100) in the last 24 hours waits.
// Env: META_SYSTEM_USER_TOKEN, THREADS_TOKEN_HUB, THREADS_TOKEN_ALICE, PINTEREST_TOKEN, SEQUENCES, EDITION, DRY_RUN (true|false), MAX (default 8), NOW (test: "YYYY-MM-DD HH:MM" London)
import fs from 'node:fs';
import { POST, instagramStory } from './meta.mjs';
import { pinterest, pinterestReady } from './pinterest.mjs';
POST.Pinterest = pinterest;
// A run can start long after it was triggered, from the copy of the repo it was triggered on (12 Dec: a Post due run queued at 07:50 UTC started at 09:38 with
// the 07:50 posted.json and posted two Carol stories a second time). So a live run in GitHub Actions first brings the repo up to date with main, and posts nothing if it cannot.
if (process.env.GITHUB_ACTIONS === 'true' && (process.env.DRY_RUN ?? 'true') === 'false') {
  const { execSync } = await import('node:child_process');
  try { execSync('git pull -q --rebase --autostash origin main', { stdio: 'inherit' }); }
  catch { console.log('PROBLEM · could not bring the posting record up to date with main, so nothing was posted this round'); process.exit(1); }
}
const here = f => new URL(f, import.meta.url);
const plan = JSON.parse(fs.readFileSync(here('./plan/posting-plan.json')));
const sched = JSON.parse(fs.readFileSync(here('./plan/schedule.json')));
const logFile = here('./plan/posted.json');
const posted = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile)) : {};
const IMG = `https://images.turnleafcommons.com/alice/${process.env.EDITION || 'edition-1'}/`;
const DRY = (process.env.DRY_RUN ?? 'true') !== 'false';
const MAX = Number(process.env.MAX || 30);   // GitHub's timer can skip hours, so a run catches up on everything due
const SEQS = (process.env.SEQUENCES || 'ig-hub fb-hub th-hub ig-alice fb-alice th-alice stories-alice stories-alice-hl pin-hub books').split(/\s+/).filter(Boolean);
const NOW = process.env.NOW || new Date().toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 16);

const bySeq = Object.fromEntries(plan.sequences.map(s => [s.id, s]));
// Every other book with a plan and a schedule (13-publisher/book_plan.py) joins in: its sequences post as the account in 'as',
// its images live under images.turnleafcommons.com/<book>/<edition>/. A book with no schedule (no start date set) posts nothing.
const imgBase = {};
for (const id of fs.readdirSync(here('../books/')).filter(d => d !== 'alice')) {
  const dir = here(`../books/${id}/build/13-publisher/plan/`);
  if (!fs.existsSync(new URL('schedule.json', dir)) || !fs.existsSync(new URL('posting-plan.json', dir))) continue;
  const bp = JSON.parse(fs.readFileSync(new URL('posting-plan.json', dir))), bs = JSON.parse(fs.readFileSync(new URL('schedule.json', dir)));
  for (const s of bp.sequences) { bySeq[s.id] = s; imgBase[s.id] = `https://images.turnleafcommons.com/${id}/${bp.edition || 'edition-1'}/`; }
  sched.posts.push(...bs.posts); if (SEQS.includes('books')) SEQS.push(...bp.sequences.filter(s => s.platform !== 'TikTok').map(s => s.id));   // TikTok goes through Buffer
}
sched.posts.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
const asOf = seq => bySeq[seq]?.as || seq;   // the account a sequence posts as
// Stories: story-N is the N-th Story image in reading order (light pages and extras by chapter, then the dark pages).
const STORIES = plan.stories['ig-alice'].sets.flatMap(x => x.images);
bySeq['stories-alice'] = { platform: 'Instagram Story', as: 'ig-alice', posts: STORIES.map((k, i) => ({ ref: `story-${i + 1}`, images: [k], checks: [] })) };
// Highlights re-post (20 Nov): the light Highlight sets again, The End and Chapter XII first (see highlights_repost.py).
const HL = plan.stories['ig-alice'].sets.filter(x => x.highlight !== 'none').reverse().flatMap(x => x.images);
bySeq['stories-alice-hl'] = { platform: 'Instagram Story', as: 'ig-alice', posts: HL.map((k, i) => ({ ref: `hl-${i + 1}`, images: [k], checks: [] })) };
// Any sequence with platform 'Instagram Story' (Alice's above, a book plan's stories-<book>) posts as the account in 'as' and counts against its quota (10 Dec).
const isStory = seq => bySeq[seq]?.platform === 'Instagram Story';
// Story archive gate (E7, F7): a Story posts only when its book's spec says "Save story to archive" is on:
// books/<id>/book.yaml channels.accounts.stories.archive_confirmed (a date and who, set by hand once Aman has checked Instagram's settings).
// Alice's first round of Stories (2 to 19 Nov) was lost because the setting was off. A spec that cannot be read counts as not confirmed.
const archiveOk = {};
{ const { createRequire } = await import('node:module'); const require = createRequire(import.meta.url), path = require('node:path');
  const loader = require('../08-templates/engine/book.js'), dir = here('../books/').pathname;
  for (const id of fs.readdirSync(dir).filter(d => fs.existsSync(path.join(dir, d, 'book.yaml')))) {
    try { const a = loader.spec(id).channels.accounts || {}; if (a.instagram?.seq) archiveOk[a.instagram.seq] = a.stories?.archive_confirmed || false; }
    catch (e) { console.log(`books/${id}: spec not readable for the Story archive gate (${String(e.message).slice(0, 80)}); its Stories are held`); }
  } }
// A paused sequence posts nothing until its entry in plan/paused.json is removed. The re-post pauses itself on any failure.
const pauseFile = here('./plan/paused.json');
const paused = fs.existsSync(pauseFile) ? JSON.parse(fs.readFileSync(pauseFile)) : {};
const FORCE = (process.env.FORCE || '').split(',').map(x => x.trim()).filter(Boolean);   // post these now, whatever the time (a live test)
const due = sched.posts.filter(r => !posted[`${r.seq}|${r.ref}`] && (FORCE.length ? FORCE.includes(`${r.seq}|${r.ref}`) : SEQS.includes(r.seq) && r.at <= NOW));
const lines = []; let failed = false, done = 0;
const say = (ok, msg) => { const s = `${ok ? 'OK' : 'PROBLEM'} · ${msg}`; lines.push(s); console.log(s); if (!ok) failed = true; };
const blocked = new Set(), igCount = {}, storyRun = {}, dryChecked = {}; let pins = 0;
for (const r of due) {
  if (done >= MAX) break;
  if (blocked.has(r.seq)) continue;
  if (paused[r.seq] && DRY && !(r.seq in dryChecked)) { dryChecked[r.seq] = 1; say(true, `${r.seq}: paused (${paused[r.seq].why.slice(0, 60)}…); checked anyway, as this is a dry run`); }   // a dry run posts nothing, so it checks a held sequence too
  if (paused[r.seq] && !DRY) { blocked.add(r.seq); say(true, `${r.seq}: paused since ${paused[r.seq].at} (${paused[r.seq].why}); remove it from plan/paused.json to resume`); continue; }
  if (isStory(r.seq) && !archiveOk[asOf(r.seq)]) { blocked.add(r.seq); say(false, `${r.seq}: held, Story archive not confirmed (set channels.accounts.stories.archive_confirmed in books/<id>/book.yaml once Save story to archive is on for ${asOf(r.seq)})`); continue; }   // also holds a FORCE test Story
  if (isStory(r.seq) && (storyRun[r.seq] || 0) >= 2) continue;   // Stories: at most two a run per sequence, one on time plus one catching up after a skipped run; the 90-a-day guard still holds
  if (asOf(r.seq) === 'pin-hub' && !pinterestReady()) { blocked.add(r.seq); say(true, 'pin-hub: waiting for the PINTEREST_TOKEN secret'); continue; }
  if (asOf(r.seq) === 'pin-hub' && pins >= 4) continue;   // never more than 4 Pins a run (the plan's pace is one every 15 minutes), so a late start never bursts
  const s = bySeq[r.seq], p = s.posts.find(x => x.ref === r.ref);
  try {
    if (!p) throw new Error('not in the plan');
    if (p.checks.some(c => !c.ok)) throw new Error('over a platform limit');
    const igAcct = s.platform === 'Instagram' || isStory(r.seq) ? asOf(r.seq) : null;
    // Count this account's posts in the last 24 hours from our own log (no Meta call; Meta's quota endpoint counts against the app's request limit).
    if (igAcct) { igCount[igAcct] ??= Object.entries(posted).filter(([k, v]) => (asOf(k.split('|')[0]) === igAcct) && Date.now() - Date.parse(v.at) < 864e5).length; if (igCount[igAcct] >= 90) { blocked.add(r.seq); say(true, `${r.seq}: ${igCount[igAcct]} posts in 24 h, waiting`); continue; } }
    const urls = p.images.map(k => (imgBase[r.seq] || IMG) + k);
    for (const u of urls) { const h = await fetch(u, { method: 'HEAD' }); if (!h.ok) throw new Error(`image not online (${h.status}) ${u}`); }
    const where = isStory(r.seq) ? await instagramStory(asOf(r.seq), urls[0], DRY) : await POST[s.platform](asOf(r.seq), p, urls, DRY);
    if (!DRY) { posted[`${r.seq}|${r.ref}`] = { at: new Date().toISOString(), link: where }; fs.writeFileSync(logFile, JSON.stringify(posted, null, 1)); if (igAcct) igCount[igAcct] = (igCount[igAcct] || 0) + 1; }
    done++; if (asOf(r.seq) === 'pin-hub') pins++; if (isStory(r.seq)) storyRun[r.seq] = (storyRun[r.seq] || 0) + 1; say(true, `${r.seq} ${r.ref} (due ${r.at}): ${where}`);
  } catch (e) {
    blocked.add(r.seq);
    if (r.seq === 'stories-alice-hl' && !DRY) { paused[r.seq] = { at: new Date().toISOString(), ref: r.ref, why: e.message.slice(0, 200) }; fs.writeFileSync(pauseFile, JSON.stringify(paused, null, 1)); say(false, `${r.seq}: paused after a failure`); } if (e.rateLimited) say(true, `${r.seq} ${r.ref} (due ${r.at}): the platform asked us to slow down (${e.message}); retrying next run`); else say(false, `${r.seq} ${r.ref} (due ${r.at}): ${e.message}`); }
}
const left = due.length - done;
console.log(`${DRY ? 'dry run' : 'posted'} ${done} at ${NOW} London; ${left} due still waiting; ${Object.keys(posted).length} posted in total`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Post due · ${NOW} · ${DRY ? 'dry run' : 'live'}\n\n` + lines.map((l, i) => `${i + 1}. ${l}`).join('\n') + '\n');
// One line per round for the Workroom (sync-db.mjs sends them to its database).
if (process.env.RUNS_FILE) fs.appendFileSync(process.env.RUNS_FILE, JSON.stringify({ at: new Date().toISOString(), job: DRY ? 'post-due (dry run)' : 'post-due', ok: !failed, posted: done, notes: { due_waiting: left, lines: lines.slice(0, 40) } }) + '\n');
process.exit(failed ? 1 : 0);
