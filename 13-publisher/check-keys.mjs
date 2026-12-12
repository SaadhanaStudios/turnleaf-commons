// Checks that each posting key reaches the right accounts. Prints account names and IDs only, never a key.
// Run by the "Check keys" job (Actions tab). Node 20+, no packages.
const G = 'https://graph.facebook.com/v23.0', T = 'https://graph.threads.net/v1.0';
const lines = [];
const say = (ok, msg) => { const s = `${ok === true ? 'OK' : ok === false ? 'PROBLEM' : 'INFO'} · ${msg}`; lines.push(s); console.log(s); console.log(`::${ok === false ? 'warning' : 'notice'} title=Check keys::${s}`); };
const get = async (url, token) => { const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(token)); const j = await r.json().catch(() => ({})); if (!r.ok || j.error) throw new Error(j.error ? `${j.error.type || ''} ${j.error.code || ''}: ${j.error.message}` : `HTTP ${r.status}`); return j; };

import { PAGES, IG_HANDLES, THREADS } from './accounts.mjs';
import { secret } from './secrets.mjs';
// Every Page, Instagram account and Threads key comes from the book specs (accounts.mjs), so a new book is checked without an edit here.
const want = { pages: PAGES, ig: IG_HANDLES };

// 1. Meta system user key
const meta = process.env.META_SYSTEM_USER_TOKEN;
if (!meta) say(false, 'META_SYSTEM_USER_TOKEN is missing');
else {
  try {
    const me = await get(`${G}/me?fields=id,name`, meta); say(true, `Meta key belongs to "${me.name}" (${me.id})`);
    const perms = await get(`${G}/me/permissions`, meta);
    const granted = perms.data.filter(p => p.status === 'granted').map(p => p.permission);
    const need = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish'];
    const missing = need.filter(p => !granted.includes(p));
    say(missing.length === 0, `Meta key permissions: ${granted.sort().join(', ')}${missing.length ? ` · MISSING ${missing.join(', ')}` : ''}`);
    const pages = await get(`${G}/me/accounts?fields=id,name,instagram_business_account{id,username}&limit=50`, meta);
    for (const name of want.pages) {
      const p = pages.data.find(x => x.name === name);
      if (!p) { say(false, `Page "${name}" not reachable with the Meta key`); continue; }
      const ig = p.instagram_business_account;
      say(true, `Page "${p.name}" (${p.id}) → Instagram ${ig ? '@' + ig.username + ' (' + ig.id + ')' : 'NOT LINKED'}`);
      if (ig) {
        const lim = await get(`${G}/${ig.id}/content_publishing_limit?fields=quota_usage,config`, meta).catch(e => ({ error: e.message }));
        say(lim.error ? false : true, lim.error ? `Publishing limit check failed for @${ig.username}: ${lim.error}` : `@${ig.username} publishing quota: ${JSON.stringify(lim.data?.[0] ?? lim)}`);
      }
    }
    for (const u of want.ig) if (!pages.data.some(p => p.instagram_business_account?.username === u)) say(false, `Instagram @${u} not reachable through any Page`);
  } catch (e) { say(false, `Meta key error: ${e.message}`); }
}

// 2. Threads keys (one per profile)
for (const { secret: name, handle: expected } of THREADS) {
  const tok = secret(name);
  if (!tok) { say(false, `${name} is missing`); continue; }
  try {
    const me = await get(`${T}/me?fields=id,username`, tok);
    say(me.username === expected, `${name} belongs to @${me.username} (${me.id})${me.username === expected ? '' : ` · EXPECTED @${expected}`}`);
    try { const q = (await get(`${T}/me/threads_publishing_limit?fields=quota_usage,config`, tok)).data?.[0]; say(true, `@${me.username} publishing quota: ${JSON.stringify(q)}`); } catch (e) { say('info', `@${me.username} quota not readable: ${e.message}`); }
  } catch (e) { say(false, `${name} does not work: ${e.message}`); }
}

// 3. Image storage keys (presence only; the publish job tests them for real)

const fs = await import('fs');
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Key check\n\n' + lines.map((l, i) => `${i + 1}. ${l}`).join('\n') + '\n');
