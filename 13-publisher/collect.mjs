// Collects numbers from Instagram, Facebook, Threads, Pinterest and Buffer (TikTok) into the Workroom database (Neon).
// Run by the Posting loop once a day (the round at 04:xx London time), so it does not compete with posting for Meta's app request limit. Read-only towards the platforms: it never posts. Each source fails on its own.
// Account numbers go to account_daily (one row per account per UTC day; the day's last run wins).
// Post numbers go to post_metrics (latest) and post_metrics_daily (one row per post per day). Posts older than 14 days are read once a day.
// Env: NEON_DATABASE_URL, META_SYSTEM_USER_TOKEN, THREADS_TOKEN_*, PINTEREST_TOKEN, BUFFER_API_KEY. Prints counts only: the job logs are public.
import fs from 'node:fs';
import { neon } from '@neondatabase/serverless';
import { call, ACCOUNT } from './meta.mjs';
import { tiktokSeq } from './accounts.mjs';
import { secret } from './secrets.mjs';
if (!process.env.NEON_DATABASE_URL) { console.log('collect: NEON_DATABASE_URL is not set; skipped'); process.exit(0); }
const sql = neon(process.env.NEON_DATABASE_URL);
const G = 'https://graph.facebook.com/v23.0', T = 'https://graph.threads.net/v1.0', P = 'https://api.pinterest.com/v5';
const META = process.env.META_SYSTEM_USER_TOKEN;
const posted = JSON.parse(fs.readFileSync(new URL('./plan/posted.json', import.meta.url)));
const norm = u => String(u || '').replace(/\/$/, '').replace('threads.net', 'threads.com');
const refOf = Object.fromEntries(Object.entries(posted).map(([k, v]) => [norm(v.link), k]));
const today = new Date().toISOString().slice(0, 10), midnight = Math.floor(Date.parse(today) / 1000), now = Math.floor(Date.now() / 1000);
const errors = [], accounts = [], posts = [];
const tryDo = async (what, fn) => { try { await fn(); } catch (e) { if (/\(#10\) Not enough viewers/.test(e.message)) return;   // a Story with too few viewers has no numbers: not a fault
  errors.push({ source: what, message: String(e.message).replace(/access_token=[^&\s]+/g, '').slice(0, 300) }); } };
const seqs = prefix => Object.keys(ACCOUNT).filter(k => k.startsWith(prefix));
// Posts read today already, and how old each post is, so older posts are read once a day.
const fresh = new Set((await sql.query(`select seq || '|' || link k from post_metrics where updated_at::date = current_date and posted_at < now() - interval '14 days'`)).map(r => r.k));
const skip = (seq, link) => fresh.has(`${seq}|${norm(link)}`);
const n = v => (v == null || v === '' ? null : Number(v));
const sumVals = m => m.total_value?.value ?? (m.values || []).reduce((t, v) => t + (v.value || 0), 0);

// Meta discovery: every Page and Instagram account the system user can see.
let pages = [];
await tryDo('Meta pages', async () => { pages = (await call('GET', `${G}/me/accounts?fields=id,name,access_token,followers_count,fan_count,instagram_business_account{id,username,followers_count,media_count}&limit=50`, META)).data; });

// Instagram: account totals for today so far (and the last 30 days once, to fill history), every feed post, and live Stories.
const known = new Set((await sql.query(`select seq || '|' || day k from account_daily where day > current_date - 31`)).map(r => r.k));
for (const sid of seqs('ig-')) await tryDo(sid, async () => {
  const pg = pages.find(x => x.instagram_business_account?.username === ACCOUNT[sid]); if (!pg) throw new Error('not reachable with the Meta key');
  const ig = pg.instagram_business_account;
  const day = async (since, until, d) => {
    const a = { day: d, seq: sid, platform: 'Instagram', handle: '@' + ig.username, followers: d === today ? ig.followers_count : null, posts: d === today ? ig.media_count : null };
    const r = await call('GET', `${G}/${ig.id}/insights?metric=reach,views,profile_views,total_interactions,accounts_engaged&period=day&metric_type=total_value&since=${since}&until=${until}`, META);
    for (const m of r.data) a[m.name] = m.total_value?.value ?? null;
    accounts.push({ ...a, interactions: a.total_interactions, extra: { accounts_engaged: a.accounts_engaged ?? null } });
  };
  await day(midnight, now, today);
  for (let i = 1; i <= 29; i++) { const s = midnight - i * 86400, d = new Date(s * 1000).toISOString().slice(0, 10); if (!known.has(`${sid}|${d}`)) await tryDo(`${sid} history`, () => day(s, s + 86400, d)); }
  let url = `${G}/${ig.id}/media?fields=id,permalink,timestamp,like_count,comments_count,media_product_type&limit=50`;
  while (url) {
    const page = await call('GET', url, META);
    for (const m of page.data) {
      if (skip(sid, m.permalink)) continue;
      const row = { seq: sid, link: norm(m.permalink), posted_at: m.timestamp, likes: m.like_count, comments: m.comments_count };
      await tryDo(`${sid} post numbers`, async () => { for (const x of (await call('GET', `${G}/${m.id}/insights?metric=reach,views,saved,shares`, META)).data) row[x.name] = x.values?.[0]?.value ?? x.total_value?.value ?? null; });
      posts.push(row);
    }
    url = page.paging?.next ? page.paging.next.replace(/access_token=[^&]+&?/, '') : null;
  }
  // Stories live for 24 hours; their numbers vanish after that, so each run keeps the latest.
  await tryDo(`${sid} stories`, async () => {
    for (const s of (await call('GET', `${G}/${ig.id}/stories?fields=id,permalink,timestamp`, META)).data || []) {
      const row = { seq: sid + ':story', link: s.id, posted_at: s.timestamp, extra: {} };
      await tryDo(`${sid} story numbers`, async () => { for (const x of (await call('GET', `${G}/${s.id}/insights?metric=reach,views,replies,navigation,follows,shares`, META)).data) { const v = x.values?.[0]?.value ?? x.total_value?.value ?? null; if (['reach', 'views', 'shares'].includes(x.name)) row[x.name] = v; else row.extra[x.name] = v; } });
      posts.push(row);
    }
  });
});

// Facebook Pages: followers, and reactions, comments and shares on each of our posts (Page insights need 100 likes, so none yet).
for (const sid of seqs('fb-')) await tryDo(sid, async () => {
  const pg = pages.find(x => x.name === ACCOUNT[sid]); if (!pg) throw new Error('not reachable with the Meta key');
  accounts.push({ day: today, seq: sid, platform: 'Facebook', handle: pg.name, followers: pg.followers_count ?? pg.fan_count ?? null });
  const mine = Object.entries(posted).filter(([k]) => ACCOUNT[k.split('|')[0]] === ACCOUNT[sid] || k.startsWith(sid + '|') || (sid === 'fb-hub' && k.startsWith('hub-carol-fb|')));
  for (const [, v] of mine) {
    const id = String(v.link).split('/').pop(); if (!/^\d+_\d+$/.test(id) || skip(sid, v.link)) continue;
    await tryDo(`${sid} post numbers`, async () => {
      const p = await call('GET', `${G}/${id}?fields=id,created_time,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares`, pg.access_token);
      posts.push({ seq: sid, link: norm(v.link), posted_at: p.created_time, likes: p.reactions?.summary?.total_count ?? 0, comments: p.comments?.summary?.total_count ?? 0, shares: p.shares?.count ?? 0 });
    });
  }
});

// Threads: profile totals for today, followers, and every post.
for (const sid of seqs('th-')) await tryDo(sid, async () => {
  const tok = secret(ACCOUNT[sid]); if (!tok) throw new Error('token missing');
  const me = await call('GET', `${T}/me?fields=id,username`, tok);
  const a = { day: today, seq: sid, platform: 'Threads', handle: '@' + me.username, extra: {} };
  await tryDo(`${sid} profile numbers`, async () => {
    for (const m of (await call('GET', `${T}/me/threads_insights?metric=views,likes,replies,reposts,quotes&since=${midnight}&until=${now}`, tok)).data) a.extra[m.name] = sumVals(m);
    for (const m of (await call('GET', `${T}/me/threads_insights?metric=followers_count`, tok)).data) a.followers = sumVals(m);
  });
  a.views = a.extra.views ?? null; a.interactions = ['likes', 'replies', 'reposts', 'quotes'].reduce((t, k) => t + (a.extra[k] || 0), 0);
  accounts.push(a);
  let url = `${T}/me/threads?fields=id,permalink,timestamp&limit=50`;
  while (url) {
    const page = await call('GET', url, tok);
    for (const t of page.data) {
      if (skip(sid, t.permalink)) continue;
      const row = { seq: sid, link: norm(t.permalink), posted_at: t.timestamp, extra: {} };
      await tryDo(`${sid} post numbers`, async () => { for (const x of (await call('GET', `${T}/${t.id}/insights?metric=views,likes,replies,reposts,quotes,shares`, tok)).data) { const v = x.values?.[0]?.value ?? x.total_value?.value ?? null; if (x.name === 'views' || x.name === 'likes' || x.name === 'shares') row[x.name] = v; else if (x.name === 'replies') row.comments = v; else row.extra[x.name] = v; } });
      posts.push(row);
    }
    url = page.paging?.next ? page.paging.next.replace(/access_token=[^&]+&?/, '') : null;
  }
});

// Pinterest: account numbers per day for the last 30 days, and numbers per Pin.
if (process.env.PINTEREST_TOKEN) await tryDo('pin-hub', async () => {
  const pc = async path => { const r = await fetch(P + path, { headers: { Authorization: `Bearer ${process.env.PINTEREST_TOKEN}` } }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`Pinterest ${r.status}: ${j.message || j.code || 'error'}`); return j; };
  const start = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const ua = await pc(`/user_account/analytics?start_date=${start}&end_date=${today}&metric_types=IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK,ENGAGEMENT`);
  let followers = null; await tryDo('pin-hub followers', async () => { followers = (await pc('/user_account')).follower_count ?? null; });
  for (const d of ua.all?.daily_metrics || []) if (d.data_status === 'READY') accounts.push({ day: d.date, seq: 'pin-hub', platform: 'Pinterest', handle: 'turnleafcommons', followers: d.date === today ? followers : null, views: d.metrics?.IMPRESSION ?? null, interactions: d.metrics?.ENGAGEMENT ?? null, extra: { saves: d.metrics?.SAVE ?? null, pin_clicks: d.metrics?.PIN_CLICK ?? null, outbound_clicks: d.metrics?.OUTBOUND_CLICK ?? null } });
  if (!accounts.some(a => a.seq === 'pin-hub' && a.day === today)) accounts.push({ day: today, seq: 'pin-hub', platform: 'Pinterest', handle: 'turnleafcommons', followers });
  const pins = Object.entries(posted).filter(([, v]) => /pinterest\.com\/pin\/\d+/.test(v.link || '')).map(([, v]) => ({ id: String(v.link).match(/pin\/(\d+)/)[1], link: norm(v.link), at: v.at })).filter(p => !skip('pin-hub', p.link));
  // Pinterest allows few analytics calls: newest Pins first, at most 80 a run, paced, stopping at the first 429 (older Pins catch up on later runs).
  pins.sort((a, b) => (a.at < b.at ? 1 : -1)); let limited = false;
  for (const p of pins.slice(0, 80)) { if (limited) break; await new Promise(r => setTimeout(r, 400)); await tryDo('pin-hub pin numbers', async () => {
    let a; try { a = await pc(`/pins/${p.id}/analytics?start_date=${start}&end_date=${today}&metric_types=IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK`); } catch (e) { if (/429/.test(e.message)) limited = true; throw e; }
    const s = a.all?.summary_metrics || {};
    posts.push({ seq: 'pin-hub', link: p.link, posted_at: p.at, views: s.IMPRESSION ?? null, saved: s.SAVE ?? null, extra: { pin_clicks: s.PIN_CLICK ?? null, outbound_clicks: s.OUTBOUND_CLICK ?? null, window: '30 days' } });
  }); }
});

// TikTok through Buffer: how many posts Buffer has sent and has queued (Buffer gives no TikTok views).
if (process.env.BUFFER_API_KEY) await tryDo('Buffer', async () => {
  const q = async query => { for (let i = 0; i < 3; i++) { const r = await fetch('https://api.buffer.com', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BUFFER_API_KEY}` }, body: JSON.stringify({ query }) }); if (r.status === 429) { await new Promise(s => setTimeout(s, 1000 * Math.min(60, Number(r.headers.get('retry-after')) || 20))); continue; } const j = await r.json(); if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 200)); return j.data; } throw new Error('Buffer: too many requests'); };
  const orgs = (await q('query { account { organizations { id } } }')).account.organizations;
  for (const o of orgs) for (const c of (await q(`query { channels(input: { organizationId: ${JSON.stringify(o.id)} }) { id name service } }`)).channels.filter(c => c.service === 'tiktok')) {
    const extra = {};
    for (const status of ['sent', 'scheduled']) await tryDo(`Buffer ${status}`, async () => {
      let after = null, count = 0;
      do { const d = await q(`query { posts(first: 100${after ? `, after: ${JSON.stringify(after)}` : ''}, input: { organizationId: ${JSON.stringify(o.id)}, filter: { channelIds: [${JSON.stringify(c.id)}], status: [${status}] } }) { edges { node { id } } pageInfo { hasNextPage endCursor } } }`); count += d.posts.edges.length; after = d.posts.pageInfo?.hasNextPage ? d.posts.pageInfo.endCursor : null; } while (after);
      extra[status] = count;
    });
    accounts.push({ day: today, seq: tiktokSeq(c.name), platform: 'TikTok', handle: '@' + c.name, posts: extra.sent ?? null, extra });
  }
});

// Write. Each post row is filed under its posting key (seq|ref) when we know it.
for (const p of posts) { const k = refOf[norm(p.link)] || (p.seq.includes(':story') ? refOf[p.link] : null); p.ref = k ? k.split('|')[1] : null; p.key_seq = k ? k.split('|')[0] : null; }
const J = x => JSON.stringify(x);
if (accounts.length) await sql.query(`insert into account_daily (day, seq, platform, handle, followers, posts, reach, views, interactions, profile_views, extra, updated_at)
  select day, seq, platform, handle, followers, posts, reach, views, interactions, profile_views, extra, now() from jsonb_to_recordset($1::jsonb) as x(day date, seq text, platform text, handle text, followers int, posts int, reach int, views int, interactions int, profile_views int, extra jsonb)
  on conflict (day, seq) do update set platform = excluded.platform, handle = excluded.handle, followers = coalesce(excluded.followers, account_daily.followers), posts = coalesce(excluded.posts, account_daily.posts),
  reach = excluded.reach, views = excluded.views, interactions = excluded.interactions, profile_views = excluded.profile_views, extra = excluded.extra, updated_at = now()`, [J(accounts)]);
for (let i = 0; i < posts.length; i += 300) {
  const chunk = J(posts.slice(i, i + 300));
  await sql.query(`insert into post_metrics (seq, ref, link, posted_at, views, reach, likes, comments, shares, saved, extra, updated_at)
    select seq, ref, link, posted_at, views, reach, likes, comments, shares, saved, coalesce(extra, '{}'::jsonb) || jsonb_build_object('key_seq', key_seq), now() from jsonb_to_recordset($1::jsonb) as x(seq text, ref text, key_seq text, link text, posted_at timestamptz, views int, reach int, likes int, comments int, shares int, saved int, extra jsonb)
    on conflict (seq, link) do update set ref = excluded.ref, posted_at = excluded.posted_at, views = excluded.views, reach = excluded.reach, likes = excluded.likes, comments = excluded.comments, shares = excluded.shares, saved = excluded.saved, extra = excluded.extra, updated_at = now()`, [chunk]);
  await sql.query(`insert into post_metrics_daily (day, seq, link, views, reach, likes, comments, shares, saved)
    select current_date, seq, link, views, reach, likes, comments, shares, saved from jsonb_to_recordset($1::jsonb) as x(seq text, link text, views int, reach int, likes int, comments int, shares int, saved int)
    on conflict (day, seq, link) do update set views = excluded.views, reach = excluded.reach, likes = excluded.likes, comments = excluded.comments, shares = excluded.shares, saved = excluded.saved`, [chunk]);
}
// Errors: one line per source per run (the newest run replaces the last), so one expired key is one line, not a hundred.
const bySource = Object.values(Object.fromEntries(errors.map(e => [e.source.replace(/ (post|story|pin) numbers$/, ''), e])));
await sql.query('delete from collector_errors');
if (bySource.length) await sql.query(`insert into collector_errors (source, message) select source, message from jsonb_to_recordset($1::jsonb) as x(source text, message text)`, [J(bySource)]);
await sql.query(`insert into meta (key, value) values ('collected_at', $1) on conflict (key) do update set value = excluded.value, updated_at = now()`, [new Date().toISOString()]);
console.log(`collect: ${accounts.length} account rows, ${posts.length} posts, ${errors.length} errors from ${bySource.length} sources`);
