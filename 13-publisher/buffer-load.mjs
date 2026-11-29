// Loads the TikTok part of the schedule into Buffer, one createPost per post, each at its scheduled time.
// Dry run by default: matches channels, checks every image URL, prints one summary line and creates nothing.
// Free plan: Buffer holds 10 scheduled posts per channel, so a daily job loads only one London day of posts (TikTok Alice is 10 a day).
// Env: BUFFER_API_KEY (GitHub secret), SEQUENCES ("tt-alice tt-hub"), DAY (YYYY-MM-DD London, default today), EDITION (edition-1), DRY_RUN (true|false), FROM_REF (resume after a failure)
// Buffer API: https://developers.buffer.com (GraphQL at https://api.buffer.com; images by public URL; TikTok photo title in metadata.tiktok.title).
import fs from 'node:fs';
const plan = JSON.parse(fs.readFileSync(new URL('./plan/posting-plan.json', import.meta.url)));
const sched = JSON.parse(fs.readFileSync(new URL('./plan/schedule.json', import.meta.url)));
const IMG = `https://images.turnleafcommons.com/alice/${process.env.EDITION || 'edition-1'}/`;
const DRY = (process.env.DRY_RUN ?? 'true') !== 'false';
const SEQS = (process.env.SEQUENCES || 'tt-alice tt-hub books').split(/\s+/).filter(Boolean);
// Every other book's hub TikTok posts (13-publisher/book_plan.py), once it has a schedule; their images are under that book's folder.
const imgBase = {};
for (const id of fs.readdirSync(new URL('../books/', import.meta.url)).filter(d => d !== 'alice')) {
  const dir = new URL(`../books/${id}/build/13-publisher/plan/`, import.meta.url);
  if (!fs.existsSync(new URL('schedule.json', dir)) || !fs.existsSync(new URL('posting-plan.json', dir))) continue;
  const bp = JSON.parse(fs.readFileSync(new URL('posting-plan.json', dir))), bs = JSON.parse(fs.readFileSync(new URL('schedule.json', dir)));
  for (const q of bp.sequences.filter(q => q.platform === 'TikTok')) { plan.sequences.push(q); imgBase[q.id] = `https://images.turnleafcommons.com/${id}/${bp.edition || 'edition-1'}/`; if (SEQS.includes('books')) SEQS.push(q.id); }
  sched.posts.push(...bs.posts.filter(r => imgBase[r.seq]));
}
const SEQ_IDS = SEQS.filter(x => x !== 'books');
const KEY = process.env.BUFFER_API_KEY;
if (!KEY) throw new Error('BUFFER_API_KEY is not set');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function gql(query, variables = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch('https://api.buffer.com', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ query, variables }) });
    if (res.status === 429 && attempt < 5) { await sleep(Number(res.headers.get('retry-after') || 30) * 1000); continue; }
    const j = await res.json();
    if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 400));
    return j.data;
  }
}
// GraphQL literal from a JS object (enums wrapped with ENUM so they print bare).
const ENUM = v => ({ __enum: v });
const lit = v => v && v.__enum ? v.__enum : Array.isArray(v) ? `[${v.map(lit).join(', ')}]` : v && typeof v === 'object' ? `{ ${Object.entries(v).map(([k, x]) => `${k}: ${lit(x)}`).join(', ')} }` : JSON.stringify(v);
// London wall time → UTC ISO (handles GMT/BST).
function londonToUtc(s) {
  const guess = new Date(s.replace(' ', 'T') + ':00Z');
  const lon = new Date(guess.toLocaleString('en-US', { timeZone: 'Europe/London' }));
  const utc = new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' }));
  return new Date(guess.getTime() - (lon - utc)).toISOString();
}

const orgs = (await gql('query { account { organizations { id name } } }')).account.organizations;
const channels = [];
for (const o of orgs) channels.push(...(await gql(`query { channels(input: { organizationId: ${JSON.stringify(o.id)} }) { id name service } }`)).channels);
const tiktok = channels.filter(c => c.service === 'tiktok');
const norm = s => s.toLowerCase().replace(/^@/, '');
const chanOf = {};
for (const sid of SEQ_IDS) {
  const acct = norm(plan.sequences.find(s => s.id === sid).account);
  const c = tiktok.find(c => norm(c.name) === acct) || tiktok.find(c => acct.startsWith(norm(c.name)) || norm(c.name).startsWith(acct)); // Buffer may shorten long names
  if (!c) throw new Error(`no Buffer TikTok channel named ${acct}; have: ${tiktok.map(c => c.name).join(', ')}`);
  chanOf[sid] = c.id;
}

const posts = Object.fromEntries(plan.sequences.filter(s => SEQS.includes(s.id)).flatMap(s => s.posts.map(p => [`${s.id}|${p.ref}`, p])));
// Hourly top-up (2 Nov): load every TikTok post due in the next 3 hours that is not yet in Buffer (plan/buffer-loaded.json),
// so the free plan's 10-post queue never fills and a late run never skips a post. A post whose time has passed goes out soon, 20 minutes apart.
const LOG = new URL('./plan/buffer-loaded.json', import.meta.url);
const loaded = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG)) : {};
const nowLondon = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 16);
const horizon = new Date(Date.now() + 3 * 3600e3).toLocaleString('sv-SE', { timeZone: 'Europe/London' }).slice(0, 16);
const DAY = process.env.DAY;
let rows = sched.posts.filter(r => SEQS.includes(r.seq) && !loaded[`${r.seq}|${r.ref}`] && (DAY ? r.at.startsWith(DAY) : r.at <= horizon));
let late = 0;
if (process.env.REFS) { const want = process.env.REFS.split(',').map(x => x.trim()); rows = rows.filter(r => want.includes(`${r.seq}|${r.ref}`)); }
if (process.env.FROM_REF) rows = rows.slice(rows.findIndex(r => `${r.seq}|${r.ref}` === process.env.FROM_REF));
const now = Date.now();
let made = 0, skipped = 0, bad = [];
for (const r of rows) {
  const p = posts[`${r.seq}|${r.ref}`]; let dueAt = londonToUtc(r.at);
  if (Date.parse(dueAt) < now + 10 * 60e3) { dueAt = new Date(now + (15 + 20 * late++) * 60e3).toISOString(); skipped++; }
  const urls = p.images.slice(0, 35).map(k => (imgBase[r.seq] || IMG) + k);
  const missing = [];
  for (const u of urls) { const h = await fetch(u, { method: 'HEAD' }); if (!h.ok) missing.push(`${r.ref}: ${u} ${h.status}`); }
  bad.push(...missing);
  if (DRY || missing.length) continue;
  const input = lit({ text: p.text.caption, channelId: chanOf[r.seq], schedulingType: ENUM('automatic'), mode: ENUM('customScheduled'), dueAt,
    assets: urls.map(url => ({ image: { url } })), metadata: { tiktok: { title: p.text.title } } });
  const d = await gql(`mutation { createPost(input: ${input}) { ... on PostActionSuccess { post { id dueAt } } ... on MutationError { message } } }`);
  // Buffer refuses a post it already holds; that happens when a run loaded it but its record commit was lost (3 Nov). Record it and go on.
  if (/already got this one scheduled/i.test(d.createPost.message || '')) { loaded[`${r.seq}|${r.ref}`] = { at: new Date().toISOString(), dueAt, note: 'already in Buffer' }; fs.writeFileSync(LOG, JSON.stringify(loaded, null, 1)); console.log(`${r.seq}|${r.ref}: already in Buffer; recorded`); continue; }
  if (d.createPost.message) throw new Error(`${r.seq}|${r.ref}: ${d.createPost.message} (resume with FROM_REF=${r.seq}|${r.ref})`);
  loaded[`${r.seq}|${r.ref}`] = { at: new Date().toISOString(), dueAt }; fs.writeFileSync(LOG, JSON.stringify(loaded, null, 1));
  made++; await sleep(1500);
}
fs.mkdirSync('.build/logs', { recursive: true });
fs.writeFileSync('.build/logs/buffer-load.txt', bad.join('\n') + '\n');
console.log(`${nowLondon} ${DRY ? 'dry run' : 'loaded'}: ${DRY ? rows.length : made} posts on ${Object.keys(chanOf).join(', ')}; ${skipped} were late and go out shortly; ${bad.length} image URLs missing`);
if (bad.length) process.exitCode = 1;
