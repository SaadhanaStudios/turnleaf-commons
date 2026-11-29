// Shared Meta posting: Instagram, Facebook Pages and Threads through their APIs. Node 20+, no packages. Never prints a key.
const G = 'https://graph.facebook.com/v23.0', T = 'https://graph.threads.net/v1.0';
export const wait = ms => new Promise(r => setTimeout(r, ms));
export const call = async (method, url, token, params = {}) => {
  const body = new URLSearchParams({ ...params, access_token: token });
  const r = method === 'GET' ? await fetch(url + (url.includes('?') ? '&' : '?') + body) : await fetch(url, { method, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const e = new Error(j.error?.message || `HTTP ${r.status}`); e.rateLimited = [4, 17, 32, 613].includes(j.error?.code) || /request limit/i.test(j.error?.message || ''); if (e.rateLimited) e.message += ` · code ${j.error?.code}/${j.error?.error_subcode || '-'} · app usage ${r.headers.get('x-app-usage') || '-'} · business usage ${r.headers.get('x-business-use-case-usage') || '-'} · on ${url.replace(/access_token=[^&]+/, '').split('?')[0].replace(G, '')}`; throw e; }
  return j;
};
const META = () => process.env.META_SYSTEM_USER_TOKEN;
export const ACCOUNT = { 'ig-hub': 'turnleafcommons', 'ig-alice': 'turnleaf.aliceinwonderland', 'fb-hub': 'Turnleaf Commons', 'fb-alice': 'Alice in Wonderland - Turnleaf', 'th-hub': 'THREADS_TOKEN_HUB', 'th-alice': 'THREADS_TOKEN_ALICE' };
// Every other book's accounts come from its spec (books/{id}/book.yaml channels.accounts), so no posting script names a book.
{ const { createRequire } = await import('node:module'); const require = createRequire(import.meta.url); const fs = require('node:fs'), path = require('node:path');
  const loader = require('../08-templates/engine/book.js'), dir = new URL('../books/', import.meta.url).pathname;
  for (const id of fs.readdirSync(dir).filter(d => d !== 'alice' && fs.existsSync(path.join(dir, d, 'book.yaml')))) {
    let a; try { a = loader.spec(id).channels.accounts || {}; } catch (e) { console.log(`books/${id}: spec not readable here (${String(e.message).slice(0, 80)}); its accounts are skipped`); continue; }
    if (a.instagram?.seq) ACCOUNT[a.instagram.seq] = a.instagram.handle;
    if (a.facebook?.seq) ACCOUNT[a.facebook.seq] = a.facebook.name;
    if (a.threads?.seq) ACCOUNT[a.threads.seq] = a.threads.token_secret;
  } }
let pages = null;
const metaPages = async () => pages ??= (await call('GET', `${G}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=50`, META())).data;

async function igId(sid) {
  const pg = (await metaPages()).find(x => x.instagram_business_account?.username === ACCOUNT[sid]);
  if (!pg) throw new Error(`@${ACCOUNT[sid]} not reachable with the Meta key`);
  return pg.instagram_business_account.id;
}
async function igWait(id) {
  await wait(4000); for (let i = 0; i < 12; i++) { const s = await call('GET', `${G}/${id}?fields=status_code`, META()); if (s.status_code === 'FINISHED') return; if (s.status_code === 'ERROR') throw new Error('Instagram could not process the image'); await wait(6000); }
  throw new Error('Instagram took too long to process the image');
}
export async function igRecent(sid) {   // posts made through the API in the last 24 hours (Meta's own count)
  const r = await call('GET', `${G}/${await igId(sid)}/content_publishing_limit?fields=quota_usage,config`, META());
  return r.data?.[0]?.quota_usage ?? 0;
}

// Same caption already on the account? Meta sometimes answers media_publish with an error (e.g. "Application request limit reached")
// although the post went live; without this check the next run posted it again (quote-q51 went up five times on 2 Nov).
const norm = s => (s || '').replace(/\s+/g, ' ').trim();
export async function igLive(sid, limit = 25) {
  return (await call('GET', `${G}/${await igId(sid)}/media?fields=id,caption,timestamp,permalink,media_type&limit=${limit}`, META())).data || [];
}
async function igFind(sid, caption) {
  const c = norm(caption); return (await igLive(sid)).find(m => norm(m.caption) === c);
}

export async function instagram(sid, p, urls, dry) {
  const ig = await igId(sid); if (dry) return `dry run (@${ACCOUNT[sid]} reachable)`;
  const already = await igFind(sid, p.text.caption); if (already) { console.log(`${sid}: caption already live, recorded without posting again`); return already.permalink; }
  const one = async (url, alt, child) => (await call('POST', `${G}/${ig}/media`, META(), { image_url: url, ...(alt ? { alt_text: alt } : {}), ...(child ? { is_carousel_item: 'true' } : { caption: p.text.caption }) })).id;
  let id;
  if (urls.length === 1) id = await one(urls[0], p.text.alts?.[0]);
  else { const kids = []; for (const [i, u] of urls.entries()) { const k = await one(u, p.text.alts?.[i], true); await igWait(k); kids.push(k); } id = (await call('POST', `${G}/${ig}/media`, META(), { media_type: 'CAROUSEL', children: kids.join(','), caption: p.text.caption })).id; }
  await igWait(id);
  let pub;
  try { pub = await call('POST', `${G}/${ig}/media_publish`, META(), { creation_id: id }); }
  catch (e) { await wait(15000); const live = await igFind(sid, p.text.caption).catch(() => null); if (live) { console.log(`${sid}: live despite a publish error (${e.message.slice(0, 80)})`); return live.permalink; } throw e; }
  const link = await call('GET', `${G}/${pub.id}?fields=permalink`, META()).catch(() => ({}));
  return link.permalink || pub.id;
}

export async function instagramStory(sid, url, dry) {
  const ig = await igId(sid); if (dry) return `dry run (@${ACCOUNT[sid]} reachable)`;
  const id = (await call('POST', `${G}/${ig}/media`, META(), { media_type: 'STORIES', image_url: url })).id;
  await igWait(id);
  return (await call('POST', `${G}/${ig}/media_publish`, META(), { creation_id: id })).id;
}

export async function facebook(sid, p, urls, dry) {
  const pg = (await metaPages()).find(x => x.name === ACCOUNT[sid]);
  if (!pg) throw new Error(`Page "${ACCOUNT[sid]}" not reachable with the Meta key`);
  if (dry) return `dry run (Page "${pg.name}" reachable)`;
  if (urls.length === 1) {
    const r = await call('POST', `${G}/${pg.id}/photos`, pg.access_token, { url: urls[0], caption: p.text.caption, ...(p.text.alts?.[0] ? { alt_text_custom: p.text.alts[0] } : {}) });
    return `https://www.facebook.com/${r.post_id || r.id}`;
  }
  // Several images: upload each unpublished, then one post that carries them all, in order.
  const ids = [];
  for (const [i, u] of urls.entries()) ids.push((await call('POST', `${G}/${pg.id}/photos`, pg.access_token, { url: u, published: 'false', ...(p.text.alts?.[i] ? { alt_text_custom: p.text.alts[i] } : {}) })).id);
  const params = { message: p.text.caption }; ids.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
  const r = await call('POST', `${G}/${pg.id}/feed`, pg.access_token, params);
  return `https://www.facebook.com/${r.id}`;
}

export async function threads(sid, p, urls, dry) {
  const tok = process.env[ACCOUNT[sid]]; if (!tok) throw new Error(`${ACCOUNT[sid]} is missing`);
  const me = await call('GET', `${T}/me?fields=id,username`, tok); if (dry) return `dry run (Threads @${me.username} reachable)`;
  const one = async (url, alt, child) => (await call('POST', `${T}/me/threads`, tok, { media_type: 'IMAGE', image_url: url, ...(alt ? { alt_text: alt } : {}), ...(child ? { is_carousel_item: 'true' } : { text: p.text.caption }) })).id;
  let id;
  if (urls.length === 1) id = await one(urls[0], p.text.alts?.[0]);
  else {
    const kids = []; for (const [i, u] of urls.entries()) kids.push(await one(u, p.text.alts?.[i], true));
    for (const k of kids) for (let n = 0; n < 20; n++) { const st = await call('GET', `${T}/${k}?fields=status,error_message`, tok); if (st.status === 'FINISHED') break; if (st.status === 'ERROR') throw new Error('Threads could not process an image: ' + (st.error_message || '')); await wait(3000); }
    id = (await call('POST', `${T}/me/threads`, tok, { media_type: 'CAROUSEL', children: kids.join(','), text: p.text.caption })).id;
  }
  await wait(30000);   // Threads asks for about 30 seconds before publishing
  const pub = await call('POST', `${T}/me/threads_publish`, tok, { creation_id: id });
  const link = await call('GET', `${T}/${pub.id}?fields=permalink`, tok).catch(() => ({}));
  return link.permalink || pub.id;
}
export const POST = { Instagram: instagram, Facebook: facebook, Threads: threads };
