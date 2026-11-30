// Copies the posting state into the Workroom database (Neon), so the Workroom shows it live.
// Run by the Posting loop every 30 minutes, after posting. Read-only towards the platforms: it never posts.
// Env: NEON_DATABASE_URL (the turnleaf database), RUNS_FILE (optional: one JSON line per posting round since the last sync).
// Prints counts only: this repository's job logs are public.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { neon } from '@neondatabase/serverless';
if (!process.env.NEON_DATABASE_URL) { console.log('sync-db: NEON_DATABASE_URL is not set; skipped'); process.exit(0); }
const sql = neon(process.env.NEON_DATABASE_URL);
const here = f => new URL(f, import.meta.url);
const read = f => JSON.parse(fs.readFileSync(f));

// 1. The plan: every scheduled post with its words, once per change of the plan files.
const files = [here('./plan/posting-plan.json'), here('./plan/schedule.json')];
const books = fs.readdirSync(here('../books/')).filter(d => d !== 'alice' && fs.existsSync(here(`../books/${d}/build/13-publisher/plan/schedule.json`)));
for (const b of books) files.push(here(`../books/${b}/build/13-publisher/plan/posting-plan.json`), here(`../books/${b}/build/13-publisher/plan/schedule.json`));
const hash = crypto.createHash('sha256'); for (const f of files) hash.update(fs.readFileSync(f)); const planHash = hash.digest('hex');
const [old] = await sql.query(`select value from meta where key = 'plan_hash'`);
if (old?.value !== planHash) {
  const rows = [];
  const add = (book, plan, sched, imgBase) => {
    const bySeq = Object.fromEntries(plan.sequences.map(s => [s.id, s]));
    if (plan.stories?.['ig-alice']) {
      const sets = plan.stories['ig-alice'].sets;
      const mk = (imgs, pre, label) => ({ platform: 'Instagram Story', as: 'ig-alice', posts: imgs.map((k, i) => ({ ref: `${pre}-${i + 1}`, images: [k], label: `${label} ${i + 1}`, text: {} })) });
      bySeq['stories-alice'] = mk(sets.flatMap(x => x.images), 'story', 'Story');
      bySeq['stories-alice-hl'] = mk(sets.filter(x => x.highlight !== 'none').reverse().flatMap(x => x.images), 'hl', 'Highlight story');
    }
    sched.posts.forEach((r, i) => {
      const s = bySeq[r.seq] || {}, p = (s.posts || []).find(x => x.ref === r.ref) || {}, t = p.text || {};
      const acct = s.as || r.seq, hubKind = p.kind === 'hub' || ['ig-hub', 'fb-hub', 'th-hub', 'tt-hub', 'ss-hub'].includes(r.seq);
      rows.push({ seq: r.seq, ref: r.ref, book: book === 'alice' && hubKind ? 'turnleaf' : book, platform: s.platform || r.platform || '', account: acct,
        label: p.label || r.label || r.ref, at: r.at, caption: t.caption || '', alt: (t.alts || []).join('\n\n'), title: t.title || t.subtitle || null,
        link: t.link || null, board: p.board || null, note: p.note || r.note || null, kind: p.kind || null,
        images: (p.images || []).map(k => imgBase + k), thumb: p.images?.[0] ? `${book}/${p.images[0]}` : null, ord: i });
    });
  };
  add('alice', read(here('./plan/posting-plan.json')), read(here('./plan/schedule.json')), 'https://images.turnleafcommons.com/alice/edition-1/');
  for (const b of books) { const bp = read(here(`../books/${b}/build/13-publisher/plan/posting-plan.json`)); add(b, bp, read(here(`../books/${b}/build/13-publisher/plan/schedule.json`)), `https://images.turnleafcommons.com/${b}/${bp.edition || 'edition-1'}/`); }
  await sql.query('delete from plan_posts');
  for (let i = 0; i < rows.length; i += 400) await sql.query(`insert into plan_posts (seq, ref, book, platform, account, label, at, caption, alt, title, link, board, note, kind, images, thumb, ord)
    select seq, ref, book, platform, account, label, at, caption, alt, title, link, board, note, kind, images, thumb, ord
    from jsonb_to_recordset($1::jsonb) as x(seq text, ref text, book text, platform text, account text, label text, at text, caption text, alt text, title text, link text, board text, note text, kind text, images jsonb, thumb text, ord int)
    on conflict (seq, ref) do nothing`, [JSON.stringify(rows.slice(i, i + 400))]);
  await sql.query(`insert into meta (key, value) values ('plan_hash', $1) on conflict (key) do update set value = excluded.value, updated_at = now()`, [planHash]);
  console.log(`sync-db: plan replaced, ${rows.length} scheduled posts`);
}

// 2. What has gone out, what is in Buffer, what is paused.
const posted = read(here('./plan/posted.json'));
const prow = Object.entries(posted).map(([k, v]) => { const [seq, ref] = k.split('|'); return { seq, ref, at: v.at, link: String(v.link || '') }; });
await sql.query(`insert into posted (seq, ref, at, link) select seq, ref, at, link from jsonb_to_recordset($1::jsonb) as x(seq text, ref text, at timestamptz, link text)
  on conflict (seq, ref) do update set at = excluded.at, link = excluded.link`, [JSON.stringify(prow)]);
const loaded = fs.existsSync(here('./plan/buffer-loaded.json')) ? read(here('./plan/buffer-loaded.json')) : {};
const brow = Object.entries(loaded).map(([k, v]) => { const [seq, ref] = k.split('|'); return { seq, ref, at: v.at }; });
await sql.query(`insert into buffer_loaded (seq, ref, at) select seq, ref, at from jsonb_to_recordset($1::jsonb) as x(seq text, ref text, at timestamptz) on conflict do nothing`, [JSON.stringify(brow)]);
const paused = fs.existsSync(here('./plan/paused.json')) ? read(here('./plan/paused.json')) : {};
await sql.query('delete from paused');
const zrow = Object.entries(paused).map(([seq, v]) => ({ seq, reason: v.why || '', since: v.at || null }));
if (zrow.length) await sql.query(`insert into paused select seq, reason, since from jsonb_to_recordset($1::jsonb) as x(seq text, reason text, since timestamptz)`, [JSON.stringify(zrow)]);

// 3. The posting rounds since the last sync, with their OK and PROBLEM lines.
const RF = process.env.RUNS_FILE;
if (RF && fs.existsSync(RF)) {
  const runs = fs.readFileSync(RF, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (runs.length) await sql.query(`insert into runs (at, job, ok, posted, notes) select at, job, ok, posted, notes from jsonb_to_recordset($1::jsonb) as x(at timestamptz, job text, ok boolean, posted int, notes jsonb)`, [JSON.stringify(runs)]);
  fs.writeFileSync(RF, '');
  await sql.query(`delete from runs where at < now() - interval '30 days'`);
}
await sql.query(`insert into meta (key, value) values ('synced_at', $1) on conflict (key) do update set value = excluded.value, updated_at = now()`, [new Date().toISOString()]);
console.log(`sync-db: ${prow.length} posted, ${brow.length} in Buffer, ${zrow.length} paused`);
