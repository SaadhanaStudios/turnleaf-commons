// Posts one plan post to Instagram, Facebook and/or Threads through their APIs. Dry run by default: checks the images are
// online and the accounts are reachable, prints exactly what would go out, and posts nothing.
// Run by the "Post one" job (Actions tab). Node 20+, no packages. Never prints a key.
// Env: SEQUENCES (space-separated plan ids, e.g. "ig-hub fb-hub th-hub"), REF (e.g. pd), EDITION (edition-1), DRY_RUN (true|false)
import fs from 'fs';
const G = 'https://graph.facebook.com/v23.0', T = 'https://graph.threads.net/v1.0';
const IMG = `https://images.turnleafcommons.com/alice/${process.env.EDITION || 'edition-1'}/`;
const DRY = (process.env.DRY_RUN ?? 'true') !== 'false';
const plan = JSON.parse(fs.readFileSync(new URL('./plan/posting-plan.json', import.meta.url)));
const lines = []; let failed = false;
const say = (ok, msg) => { const s = `${ok === true ? 'OK' : ok === false ? 'PROBLEM' : 'INFO'} · ${msg}`; lines.push(s); console.log(s); if (ok === false) failed = true; };
const call = async (method, url, token, params = {}) => {
  const body = new URLSearchParams({ ...params, access_token: token });
  const r = method === 'GET' ? await fetch(url + (url.includes('?') ? '&' : '?') + body) : await fetch(url, { method, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || `HTTP ${r.status}`);
  return j;
};
const wait = ms => new Promise(r => setTimeout(r, ms));

const META = process.env.META_SYSTEM_USER_TOKEN;
const ACCOUNT = { 'ig-hub': 'turnleafcommons', 'ig-alice': 'turnleaf.aliceinwonderland', 'fb-hub': 'Turnleaf Commons', 'fb-alice': 'Alice in Wonderland - Turnleaf', 'th-hub': 'THREADS_TOKEN_HUB', 'th-alice': 'THREADS_TOKEN_ALICE' };
let pages = null;
const metaPages = async () => pages ??= (await call('GET', `${G}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=50`, META)).data;

async function instagram(sid, p, urls) {
  const pg = (await metaPages()).find(x => x.instagram_business_account?.username === ACCOUNT[sid]);
  if (!pg) throw new Error(`@${ACCOUNT[sid]} not reachable with the Meta key`);
  const ig = pg.instagram_business_account.id; say(true, `${sid}: @${ACCOUNT[sid]} reachable`);
  if (DRY) return 'dry run';
  const one = async (url, alt, child) => (await call('POST', `${G}/${ig}/media`, META, { image_url: url, ...(alt ? { alt_text: alt } : {}), ...(child ? { is_carousel_item: 'true' } : { caption: p.text.caption }) })).id;
  let id;
  if (urls.length === 1) id = await one(urls[0], p.text.alts?.[0]);
  else { const kids = []; for (const [i, u] of urls.entries()) kids.push(await one(u, p.text.alts?.[i], true)); id = (await call('POST', `${G}/${ig}/media`, META, { media_type: 'CAROUSEL', children: kids.join(','), caption: p.text.caption })).id; }
  for (let i = 0; i < 20; i++) { const s = await call('GET', `${G}/${id}?fields=status_code`, META); if (s.status_code === 'FINISHED') break; if (s.status_code === 'ERROR') throw new Error('Instagram could not process the image'); await wait(3000); }
  const pub = await call('POST', `${G}/${ig}/media_publish`, META, { creation_id: id });
  const link = await call('GET', `${G}/${pub.id}?fields=permalink`, META).catch(() => ({}));
  return link.permalink || pub.id;
}

async function facebook(sid, p, urls) {
  const pg = (await metaPages()).find(x => x.name === ACCOUNT[sid]);
  if (!pg) throw new Error(`Page "${ACCOUNT[sid]}" not reachable with the Meta key`);
  say(true, `${sid}: Page "${pg.name}" reachable`);
  if (DRY) return 'dry run';
  if (urls.length !== 1) throw new Error('Facebook: only single-image posts are handled so far');
  const r = await call('POST', `${G}/${pg.id}/photos`, pg.access_token, { url: urls[0], caption: p.text.caption, ...(p.text.alts?.[0] ? { alt_text_custom: p.text.alts[0] } : {}) });
  return `https://www.facebook.com/${r.post_id || r.id}`;
}

async function threads(sid, p, urls) {
  const tok = process.env[ACCOUNT[sid]]; if (!tok) throw new Error(`${ACCOUNT[sid]} is missing`);
  const me = await call('GET', `${T}/me?fields=id,username`, tok); say(true, `${sid}: Threads @${me.username} reachable`);
  if (DRY) return 'dry run';
  const one = async (url, alt, child) => (await call('POST', `${T}/me/threads`, tok, { media_type: 'IMAGE', image_url: url, ...(alt ? { alt_text: alt } : {}), ...(child ? { is_carousel_item: 'true' } : { text: p.text.caption }) })).id;
  let id;
  if (urls.length === 1) id = await one(urls[0], p.text.alts?.[0]);
  else { const kids = []; for (const [i, u] of urls.entries()) kids.push(await one(u, p.text.alts?.[i], true)); id = (await call('POST', `${T}/me/threads`, tok, { media_type: 'CAROUSEL', children: kids.join(','), text: p.text.caption })).id; }
  await wait(30000);   // Threads asks for about 30 seconds before publishing
  const pub = await call('POST', `${T}/me/threads_publish`, tok, { creation_id: id });
  const link = await call('GET', `${T}/${pub.id}?fields=permalink`, tok).catch(() => ({}));
  return link.permalink || pub.id;
}

const POST = { Instagram: instagram, Facebook: facebook, Threads: threads };
for (const sid of (process.env.SEQUENCES || '').split(/\s+/).filter(Boolean)) {
  try {
    const s = plan.sequences.find(x => x.id === sid); if (!s) throw new Error('no such sequence in the plan');
    const p = s.posts.find(x => x.ref === process.env.REF); if (!p) throw new Error(`no post "${process.env.REF}"`);
    if (!POST[s.platform]) throw new Error(`${s.platform} is not posted by this job`);
    if (p.checks.some(c => !c.ok)) throw new Error('over a platform limit: ' + JSON.stringify(p.checks.filter(c => !c.ok)));
    const urls = p.images.map(k => IMG + k);
    for (const u of urls) { const r = await fetch(u, { method: 'HEAD' }); say(r.ok, `${sid}: image ${r.ok ? 'online' : 'NOT online (' + r.status + ')'} ${u}`); if (!r.ok && !DRY) throw new Error('upload the image first (Publish images)'); }
    say('info', `${sid}: caption (${p.text.caption.length} characters):\n${p.text.caption}`);
    const where = await POST[s.platform](sid, p, urls);
    say(true, `${sid}: ${DRY ? 'dry run, nothing posted' : 'POSTED ' + where}`);
  } catch (e) { say(false, `${sid}: ${e.message}`); }
}
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Post one · ${process.env.REF} · ${DRY ? 'dry run' : 'live'}\n\n` + lines.map((l, i) => `${i + 1}. ${l.replace(/\n/g, '  \n')}`).join('\n') + '\n');
process.exit(failed ? 1 : 0);
