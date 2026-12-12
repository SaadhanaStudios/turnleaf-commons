// The one account table, built from the book specs (books/*/book.yaml, channels.accounts) plus the hub, which is not a book.
// A new book appears here by its spec alone: no script or workflow names it. Used by meta.mjs (posting), post-one, check-keys and collect.
// ACCOUNT maps a sequence id to what it posts as: Instagram handle, Facebook Page name, or the name of the Threads token secret.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('node:fs'), path = require('node:path');
const loader = require('../08-templates/engine/book.js');
const dir = new URL('../books/', import.meta.url).pathname;

export const ACCOUNT = { 'ig-hub': 'turnleafcommons', 'fb-hub': 'Turnleaf Commons', 'th-hub': 'THREADS_TOKEN_HUB' };
export const THREADS = [{ seq: 'th-hub', secret: 'THREADS_TOKEN_HUB', handle: 'turnleafcommons', book: 'hub' }];   // every Threads profile with its key's secret name and expected @handle
export const PAGES = ['Turnleaf Commons'];            // Facebook Pages every key must reach
export const IG_HANDLES = ['turnleafcommons'];        // Instagram accounts every key must reach
export const TIKTOK = [];                             // Buffer TikTok channels that belong to a book: { seq, handle, book }
export const NOTES = [];                              // books whose spec could not be read here

// Alice's accounts as typed before the table came from specs: used only if her spec cannot be read (no Python or PyYAML), so the live loop never loses her.
const ALICE_FALLBACK = { instagram: { handle: 'turnleaf.aliceinwonderland', seq: 'ig-alice' }, facebook: { name: 'Alice in Wonderland - Turnleaf', seq: 'fb-alice' }, threads: { handle: 'turnleaf.aliceinwonderland', seq: 'th-alice', token_secret: 'THREADS_TOKEN_ALICE' } };

for (const id of fs.readdirSync(dir).filter(d => fs.existsSync(path.join(dir, d, 'book.yaml'))).sort((a, b) => (a === 'alice' ? -1 : b === 'alice' ? 1 : a < b ? -1 : 1))) {
  let a; try { a = loader.spec(id).channels.accounts || {}; } catch (e) {
    NOTES.push(`books/${id}: spec not readable here (${String(e.message).slice(0, 80)}); its accounts are skipped`);
    if (id !== 'alice') continue;
    a = ALICE_FALLBACK; NOTES.push('books/alice: using the built-in account list');
  }
  if (a.instagram?.seq) { ACCOUNT[a.instagram.seq] = a.instagram.handle; IG_HANDLES.push(a.instagram.handle); }
  if (a.facebook?.seq) { ACCOUNT[a.facebook.seq] = a.facebook.name; PAGES.push(a.facebook.name); }
  if (a.threads?.seq) { ACCOUNT[a.threads.seq] = a.threads.token_secret; THREADS.push({ seq: a.threads.seq, secret: a.threads.token_secret, handle: a.threads.handle, book: id }); }
  if (a.tiktok?.seq && a.tiktok.handle && a.tiktok.via !== 'hub') TIKTOK.push({ seq: a.tiktok.seq, handle: a.tiktok.handle, book: id });
}
for (const n of NOTES) console.log(n);

// The Buffer TikTok channel name belongs to a book's account when it matches that handle or names the book; anything else is the hub's.
export const tiktokSeq = channelName => {
  const n = String(channelName || '').toLowerCase().replace(/^@/, '');
  return (TIKTOK.find(t => n === t.handle.toLowerCase() || n.startsWith(t.handle.toLowerCase()) || n.includes(t.book)) || { seq: 'tt-hub' }).seq;
};
