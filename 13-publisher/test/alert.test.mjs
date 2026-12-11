// Unit tests for alert.mjs, accounts.mjs and secrets.mjs on fake round logs. Run: node --test 13-publisher/test/
// No network, no GitHub: issues are recorded by a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRound, evaluateRound, beat, heartbeatCheck, overdue, londonToEpoch, sanitize, problemKey, texts } from '../alert.mjs';

const T0 = Date.parse('2026-12-07T17:06:00Z'), MIN = 60000;
const fake = () => { const calls = []; let n = 100, open = {}; return { calls,
  async find(k) { return open[k] ?? null; }, async open(k, t) { calls.push(['open', k, t]); open[k] = ++n; return n; },
  async comment(i, x) { calls.push(['comment', i, x]); }, async close(i, x) { calls.push(['close', i, x]); for (const k in open) if (open[k] === i) delete open[k]; } }; };
const ctxOf = (o = {}) => ({ rows: [], platform: {}, seqs: new Set(['pin-carol', 'stories-carol', 'ig-carol']), posted: {}, paused: {}, ...o });
const PIN = 'PROBLEM · pin-carol pin-12 (due 2026-12-07 17:00): Pinterest 401: Authentication failed. access_token=EAAB1234567890abcdef1234567890abcdef12345\nOK · ig-carol x (due 2026-12-07 17:00): https://instagram.com/p/x';

test('sanitize removes anything that looks like a key', () => {
  const dirty = 'bad access_token=EAABwzLixnjYBO12345 and Bearer abc.def-ghi plus THAAQ1234567890 and 0123456789abcdef0123456789abcdef0123';
  const clean = sanitize(dirty);
  assert.ok(!/EAAB|abc\.def|THAAQ|0123456789abcdef/.test(clean), clean);
});

test('parseRound: key from a post-due line, URLs and ids folded, secrets stripped', () => {
  const r = parseRound(PIN + '\nPROBLEM: this round had a failure (see lines above)\nRAN buffer-load\nPROBLEM: Buffer load failed or timed out\n', 1);
  assert.deepEqual(Object.keys(r.problems).sort(), ['Buffer load failed or timed out', 'pin-carol: Pinterest 401']);
  assert.equal(r.problems['Buffer load failed or timed out'].step, 'buffer-load');
  assert.ok(r.ran.has('buffer-load') && r.ran.has('post-due') && !r.ran.has('sync-db'));
  assert.ok(!JSON.stringify(r).includes('EAAB'));
  assert.equal(problemKey('stories-carol story-9 (due 2026-12-07 10:00): image not online (404) https://images.turnleafcommons.com/carol/edition-1/story-9.png').key, 'stories-carol: image not online (404) images.turnleafcommons.com/…');
});

test('parseRound: a crash with no lines becomes one problem', () => {
  const r = parseRound('node:internal/modules\nError: Cannot find module x\n', 1);
  assert.equal(Object.keys(r.problems).length, 1); assert.match(Object.keys(r.problems)[0], /^post-due: crashed/);
  assert.equal(Object.keys(parseRound('OK · fine\ndry run 0 at x\n', 0).problems).length, 0);
});

test('the same problem 3 rounds in a row opens one issue; it stays one issue; 3 clear rounds close it', async () => {
  const io = fake(), state = {}, pc = () => io.calls.filter(c => /^problem:/.test(c[1]) || c[0] === 'close' && c[1] === 101), rows = Array.from({ length: 66 }, (_, i) => ({ at: '2026-12-07 17:00', seq: 'pin-carol', ref: `pin-${i}`, how: 'job' }));
  const ctx = ctxOf({ rows });
  let t = T0;
  const round = async text => { t += 10 * MIN; await evaluateRound({ state, round: parseRound(text, 1), ctx, now: t, io }); };
  await round(PIN); await round(PIN);
  assert.equal(pc().length, 0, 'two rounds is not enough');
  await round(PIN);
  assert.equal(pc().length, 1); const [, , iss] = pc()[0];
  assert.match(iss.title, /^Posting problem: Pinterest 401 \(pin-carol\) since 07 Dec 17:16 UTC, 66 waiting$/);
  assert.ok(!/EAAB/.test(iss.title + iss.body)); assert.match(iss.body, /turnleaf-alert:problem:pin-carol: Pinterest 401/);
  await round(PIN); await round(PIN);
  assert.equal(pc().length, 1, 'no second issue while the problem goes on');
  await round('OK · all fine\n'); await round('OK · all fine\n');
  assert.equal(pc().length, 1, 'two clear rounds is not enough to close');
  await round(PIN); assert.equal(state.problems['pin-carol: Pinterest 401'].clear, 0, 'a return resets the clearing');
  await round('OK\n'); await round('OK\n'); await round('OK\n');
  assert.deepEqual(pc().at(-1).slice(0, 2), ['close', 101]); assert.equal(state.problems['pin-carol: Pinterest 401'], undefined);
});

test('a problem that is broken by a clear round does not count as consecutive', async () => {
  const io = fake(), state = {}, ctx = ctxOf(); let t = T0;
  for (const text of [PIN, PIN, 'OK\n', PIN, PIN]) { t += 10 * MIN; await evaluateRound({ state, round: parseRound(text, 1), ctx, now: t, io }); }
  assert.equal(io.calls.length, 0);
});

test('an hourly step that did not run neither counts nor clears', async () => {
  const io = fake(), state = {}, ctx = ctxOf(); let t = T0;
  const B = 'RAN buffer-load\nPROBLEM: Buffer load failed or timed out\n';
  for (const text of [B, 'OK\n', 'OK\n', B, 'OK\n', B]) { t += 10 * MIN; await evaluateRound({ state, round: parseRound(text, 0), ctx, now: t, io }); }
  assert.equal(io.calls.length, 1, 'three Buffer failures in a row of its own runs');
});

test('a failed GitHub call leaves the issue unopened and the next round tries again', async () => {
  const io = fake(), state = {}, ctx = ctxOf(); let t = T0, fail = true; const open = io.open; io.open = async (...a) => { if (fail) throw new Error('HTTP 502'); return open(...a); };
  for (let i = 0; i < 3; i++) { t += 10 * MIN; await evaluateRound({ state, round: parseRound(PIN, 1), ctx, now: t, io, log() {} }); }
  assert.equal(state.problems['pin-carol: Pinterest 401'].issue, null);
  fail = false; t += 10 * MIN; await evaluateRound({ state, round: parseRound(PIN, 1), ctx, now: t, io });
  assert.equal(io.calls.length, 1);
});

test('at most 5 new issues in one round', async () => {
  const io = fake(), state = {}, ctx = ctxOf(); let t = T0;
  const many = Array.from({ length: 8 }, (_, i) => `PROBLEM · ig-b${i} r (due x): Boom ${i}`).join('\n');
  for (let i = 0; i < 3; i++) { t += 10 * MIN; await evaluateRound({ state, round: parseRound(many, 1), ctx, now: t, io }); }
  assert.equal(io.calls.length, 5);
});

test('paused: a self-pause alerts at once, a manual pause after 24 h, and both close when removed', async () => {
  const io = fake(), state = {};
  const paused = { 'stories-alice-hl': { at: new Date(T0).toISOString(), ref: 'hl-4', why: 'Instagram could not process the image' }, 'stories-carol': { at: new Date(T0 - 2 * 36e5).toISOString(), why: 'waiting for Aman' } };
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx: ctxOf({ paused }), now: T0 + MIN, io });
  assert.equal(io.calls.length, 1); assert.match(io.calls[0][2].title, /^Paused itself: stories-alice-hl/);
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx: ctxOf({ paused }), now: T0 + 25 * 36e5, io });
  assert.equal(io.calls.length, 2); assert.match(io.calls[1][2].title, /^Paused for 27 hours: stories-carol/);
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx: ctxOf({ paused }), now: T0 + 26 * 36e5, io });
  assert.equal(io.calls.length, 2, 'once only');
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx: ctxOf({ paused: {} }), now: T0 + 27 * 36e5, io });
  assert.deepEqual(io.calls.slice(2).map(c => c[0]), ['close', 'close']);
});

test('overdue: 60 minutes (Stories 30), paused sequences and by-hand rows excluded, one comment a day, closes after 3 clear rounds', async () => {
  const now = londonToEpoch('2026-12-07 18:00');
  const rows = [
    { at: '2026-12-07 16:50', seq: 'ig-carol', ref: 'a', how: 'job' },      // 70 min late: overdue
    { at: '2026-12-07 17:10', seq: 'ig-carol', ref: 'b', how: 'job' },      // 50 min: fine
    { at: '2026-12-07 17:20', seq: 'stories-carol', ref: 's1', how: 'job' }, // 40 min Story: overdue
    { at: '2026-12-07 17:40', seq: 'stories-carol', ref: 's2', how: 'job' }, // 20 min Story: fine
    { at: '2026-12-07 10:00', seq: 'pin-carol', ref: 'p', how: 'job' },     // paused
    { at: '2026-12-07 10:00', seq: 'ig-carol', ref: 'h', how: 'by hand' },
    { at: '2026-12-07 10:00', seq: 'ig-carol', ref: 'posted', how: 'job' }];
  const ctx = ctxOf({ rows, platform: { 'stories-carol': 'Instagram Story' }, paused: { 'pin-carol': { at: 'x', why: 'y' } }, posted: { 'ig-carol|posted': {} } });
  assert.deepEqual(overdue(ctx, now).map(r => r.ref).sort(), ['a', 's1']);
  const io = fake(), state = {};
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx, now, io });
  assert.equal(io.calls.length, 1); assert.match(io.calls[0][2].title, /^Posts overdue: 2 /);
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx, now: now + 10 * MIN, io }); assert.equal(io.calls.length, 1, 'quiet within a day');
  await evaluateRound({ state, round: parseRound('OK\n', 0), ctx, now: now + 25 * 36e5, io }); assert.equal(io.calls.at(-1)[0], 'comment');
  const done = ctxOf({ rows: [], paused: {} });
  for (let i = 1; i <= 3; i++) await evaluateRound({ state, round: parseRound('OK\n', 0), ctx: done, now: now + (26 * 60 + i) * MIN, io });
  assert.equal(io.calls.at(-1)[0], 'close');
});

test('londonToEpoch handles winter and summer time', () => {
  assert.equal(londonToEpoch('2026-12-07 17:00'), Date.parse('2026-12-07T17:00:00Z'));
  assert.equal(londonToEpoch('2026-07-07 17:00'), Date.parse('2026-07-07T16:00:00Z'));
});

test('heartbeat: written each round; a gap is reported once after it; the watchdog opens and closes one issue', async () => {
  const io = fake(), state = {};
  await beat({ state, now: T0, io }); assert.equal(state.heartbeat.round, 1); assert.equal(io.calls.length, 0);
  await beat({ state, now: T0 + 12 * MIN, io }); assert.equal(io.calls.length, 0, 'a normal round is not a gap');
  await beat({ state, now: T0 + 12 * MIN + 150 * MIN, io });
  assert.equal(io.calls.length, 2); assert.match(io.calls[0][2].title, /^Posting loop was down for 3 hours/); assert.equal(io.calls[1][0], 'close');
  const w = fake();
  assert.equal((await heartbeatCheck({ state, now: Date.parse(state.heartbeat.at) + 20 * MIN, io: w })).stale, false);
  const r = await heartbeatCheck({ state, now: Date.parse(state.heartbeat.at) + 26 * MIN, io: w });
  assert.equal(r.stale, true); assert.equal(w.calls.length, 1); assert.match(w.calls[0][2].title, /^Posting loop stopped: no round since/);
  await heartbeatCheck({ state, now: Date.parse(state.heartbeat.at) + 27 * MIN, io: w }); assert.equal(w.calls.length, 1, 'still one issue');
  state.heartbeat.at = new Date(Date.parse(state.heartbeat.at) + 30 * MIN).toISOString();
  await heartbeatCheck({ state, now: Date.parse(state.heartbeat.at) + 5 * MIN, io: w }); assert.equal(w.calls.at(-1)[0], 'close');
  assert.equal((await heartbeatCheck({ state: {}, now: T0, io: w, log() {} })).known, false);
});

test('command line, dry run: prints what it would open, writes only to ALERT_STATE', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'alert-')), log = path.join(d, 'round.log'), st = path.join(d, 'alerts.json');
  fs.writeFileSync(log, PIN + '\n');
  const run = iso => spawnSync('node', [fileURLToPath(new URL('../alert.mjs', import.meta.url))], { encoding: 'utf8', env: { PATH: process.env.PATH, ALERT_DRY: '1', ALERT_STATE: st, ROUND_LOG: log, ROUND_EXIT: '1', ALERT_NOW: iso } });
  run('2026-12-07T17:10:00Z'); run('2026-12-07T17:20:00Z'); const out = run('2026-12-07T17:30:00Z').stdout;
  assert.match(out, /WOULD OPEN: Posting problem: Pinterest 401 \(pin-carol\) since 07 Dec 17:10 UTC/); assert.ok(!/EAAB/.test(out + fs.readFileSync(st, 'utf8')));
  assert.equal(JSON.parse(fs.readFileSync(st, 'utf8')).heartbeat.round, 3);
});

test('accounts and secrets: one table from the specs, same as the old typed tables; keys from ALL_SECRETS or the named variable', async () => {
  const { ACCOUNT, THREADS, PAGES, IG_HANDLES, tiktokSeq } = await import('../accounts.mjs');
  assert.deepEqual(Object.fromEntries(Object.entries(ACCOUNT).sort()), Object.fromEntries(Object.entries({ 'ig-hub': 'turnleafcommons', 'ig-alice': 'turnleaf.aliceinwonderland', 'fb-hub': 'Turnleaf Commons', 'fb-alice': 'Alice in Wonderland - Turnleaf', 'th-hub': 'THREADS_TOKEN_HUB', 'th-alice': 'THREADS_TOKEN_ALICE', 'ig-carol': 'turnleaf.achristmascarol', 'fb-carol': 'A Christmas Carol - Turnleaf', 'th-carol': 'THREADS_TOKEN_CAROL' }).sort()));
  assert.deepEqual(THREADS.map(t => t.secret), ['THREADS_TOKEN_HUB', 'THREADS_TOKEN_ALICE', 'THREADS_TOKEN_CAROL']);
  assert.equal(PAGES.length, 3); assert.equal(IG_HANDLES.length, 3);
  assert.deepEqual([tiktokSeq('turnleaf.aliceinwo'), tiktokSeq('turnleafcommons')], ['tt-alice', 'tt-hub']);
  process.env.ALL_SECRETS = JSON.stringify({ THREADS_TOKEN_CAROL: 'from-all', THREADS_TOKEN_ALICE: 'ignored' }); process.env.THREADS_TOKEN_ALICE = 'named-wins';
  const { secret, threadsToken } = await import('../secrets.mjs');
  assert.equal(threadsToken('carol'), 'from-all'); assert.equal(threadsToken('th-alice'), 'named-wins'); assert.equal(secret('NOPE'), '');
});
