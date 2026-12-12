// Tells Aman when posting is in trouble, with no new secret: it opens (and later closes) a GitHub issue in this repo, and GitHub emails issue activity to everyone watching the repo.
// Run by the posting loop at the end of every round:  node 13-publisher/alert.mjs         (needs the round's log in ROUND_LOG)
// Run by the watchdog job (and by anything else):      node 13-publisher/alert.mjs --heartbeat
// After a long step that is not a round (the daily numbers):  node 13-publisher/alert.mjs --beat
//
// What opens an issue (one issue per problem, never one per round):
//   1. PROBLEM: the same problem key (e.g. "pin-carol: Pinterest 401") in 3 rounds in a row. Closed again with a comment after 3 rounds without it.
//   2. PAUSED: a sequence paused for more than 24 hours, or one that paused itself (its entry in plan/paused.json has a "ref"). Closed when the pause is removed.
//   3. OVERDUE: any post more than 60 minutes late (Stories 30) that is not paused. One issue; it gets a new comment at most once a day; closed after 3 clear rounds.
//   4. HEARTBEAT: no round for 25 minutes (watchdog), or the loop came back after a gap (reported by the first round after it).
// State (committed with posted.json, no secrets): plan/alerts.json. The text of every issue is stripped of anything that looks like a key.
// Env: ROUND_LOG (default /tmp/round.log), ROUND_EXIT, GH_TOKEN + GITHUB_REPOSITORY (to open issues), ALERT_DRY=1 (print what would be opened or closed; no GitHub call,
//      and no write to alerts.json unless ALERT_STATE is set), ALERT_ASSIGNEE (a GitHub login to assign, so the email arrives even if not watching),
//      LOOP_RUNNING=true (watchdog: a loop run is in progress, so a stale heartbeat means stuck, not stopped), HEARTBEAT_MAX_MIN,
//      ALERT_STATE, ALERT_PLAN_DIR, ALERT_BOOKS_DIR, ALERT_NOW (ISO time) for tests. Prints a few lines; never a key.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const RULES = { problemRounds: 3, clearRounds: 3, pausedHours: 24, overdueMin: 60, overdueStoryMin: 30, overdueRepeatHours: 24, heartbeatMin: 25, gapMin: 40 };

// ---------- text helpers ----------
export const sanitize = s => String(s ?? '')
  .replace(/\b(access_token|refresh_token|token|api_key|apikey|key|secret|password|authorization)=[^&\s"'`]+/gi, '$1=[removed]')
  .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [removed]')
  .replace(/\b(EAA|THAA|THQ|IGQ|pina_|ghp_|gho_|ghs_|ghu_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_.-]{6,}/g, '[removed]')
  .replace(/[A-Za-z0-9_-]{32,}/g, '[removed]')   // any long unbroken string is treated as a key
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmt = ms => { const d = new Date(ms); return `${String(d.getUTCDate()).padStart(2, '0')} ${MON[d.getUTCMonth()]} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`; };
const mins = ms => Math.round(ms / 60000);
const dur = m => m >= 120 ? `${Math.round(m / 60)} hours` : `${m} minutes`;

// "2026-12-10 13:34" in London time to epoch milliseconds (the schedule is in London time).
export function londonToEpoch(str) {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(str || ''); if (!m) return NaN;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const off = t => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(t)).map(x => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t; };
  return asUtc - off(asUtc - off(asUtc));
}

// ---------- reading the round ----------
const SEQ = /^[a-z]{2,}(?:-[a-z0-9]+)+$/;
export function problemKey(rest) {
  // Forms: "pin-carol ref (due 2026-12-10 10:00): Pinterest 401: Authentication failed" | "stories-alice-hl: paused after a failure" | "Buffer load failed or timed out"
  const m = /^([^\s:]+)(?: [^\s(:]+)?(?: \(due [^)]*\))?:\s+(.*)$/.exec(rest);
  let seq = '', msg = rest;
  if (m && SEQ.test(m[1])) { seq = m[1]; msg = m[2]; }
  msg = sanitize(msg).replace(/https?:\/\/([^/\s]+)[^\s)]*/g, '$1/…').replace(/\d{6,}/g, '#').replace(/\s+/g, ' ').trim();
  const head = msg.split(': ')[0]; if (head.length >= 3 && head.length <= 40 && head !== msg) msg = head;   // "Pinterest 401: Authentication failed" -> "Pinterest 401"
  msg = msg.slice(0, 90);
  return { seq, message: msg, key: seq ? `${seq}: ${msg}` : msg };
}
export function parseRound(text, exitCode) {
  const problems = {}, ran = new Set(['post-due']); let step = 'post-due';   // lines after a "RAN <step>" marker belong to that step
  const lines = String(text || '').split('\n').map(l => l.replace(/\r$/, ''));
  for (const l of lines) {
    const r = /^RAN (buffer-load|sync-db)\b/.exec(l); if (r) { ran.add(r[1]); step = r[1]; }
    const m = /^PROBLEM\s*(?:·|:)\s*(.*)$/.exec(l); if (!m) continue;
    if (/^this round had a failure/i.test(m[1])) continue;   // the loop's own generic line; the real lines are above it
    const k = problemKey(m[1]); problems[k.key] = { ...k, line: sanitize(l).slice(0, 300), step };
  }
  if (!Object.keys(problems).length && Number(exitCode) > 0 && !lines.some(l => /^(OK|dry run|posted) /.test(l))) {   // post-due died before saying anything
    const last = sanitize([...lines].reverse().find(l => l.trim()) || 'no output').slice(0, 200);
    const k = problemKey(`post-due: crashed: ${last}`); problems[k.key] = { ...k, line: `post-due exited ${exitCode}: ${last}`, step: 'post-due' };
  }
  return { problems, ran };
}

// ---------- reading the plan ----------
export function loadPlanContext(planDir, booksDir) {
  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(planDir, f), 'utf8')); } catch { return d; } };
  const sched = rd('schedule.json', { posts: [] }), plan = rd('posting-plan.json', { sequences: [] });
  const rows = [...sched.posts], platform = Object.fromEntries(plan.sequences.map(s => [s.id, s.platform]));
  const seqs = new Set('ig-hub fb-hub th-hub ig-alice fb-alice th-alice stories-alice stories-alice-hl pin-hub'.split(' '));   // what post-due posts by default
  try {
    for (const id of fs.readdirSync(booksDir)) {
      const d = path.join(booksDir, id, 'build/13-publisher/plan');
      if (!fs.existsSync(path.join(d, 'schedule.json')) || !fs.existsSync(path.join(d, 'posting-plan.json'))) continue;
      const bp = JSON.parse(fs.readFileSync(path.join(d, 'posting-plan.json'))), bs = JSON.parse(fs.readFileSync(path.join(d, 'schedule.json')));
      rows.push(...bs.posts); for (const s of bp.sequences) { platform[s.id] = s.platform; if (s.platform !== 'TikTok') seqs.add(s.id); }
    }
  } catch { /* no books folder: the first book only */ }
  return { rows, platform, seqs, posted: rd('posted.json', {}), paused: rd('paused.json', {}) };
}
const isStory = (seq, plat) => plat[seq] === 'Instagram Story' || seq.startsWith('stories-');
// Posts the loop should have posted by now: due, not posted, posted by a job (not by hand or Buffer), and its sequence is one post-due runs.
export function dueRows(ctx, nowMs) { return ctx.rows.filter(r => /^job$/i.test(r.how || 'job') && ctx.seqs.has(r.seq) && !ctx.posted[`${r.seq}|${r.ref}`] && londonToEpoch(r.at) <= nowMs); }
export function overdue(ctx, nowMs) {
  return dueRows(ctx, nowMs).filter(r => !ctx.paused[r.seq]).map(r => ({ ...r, late: mins(nowMs - londonToEpoch(r.at)) }))
    .filter(r => r.late > (isStory(r.seq, ctx.platform) ? RULES.overdueStoryMin : RULES.overdueMin));
}

// ---------- issue text ----------
const MARK = key => `<!-- turnleaf-alert:${String(key).replace(/--+/g, '-').replace(/>/g, '')} -->`;
const runLink = env => env.GITHUB_RUN_ID && env.GITHUB_REPOSITORY ? `\n\nThis round: ${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '';
const hint = msg => /\b(401|403|expired|token|oauth|permission|not reachable|missing)\b/i.test(msg)
  ? 'This usually means the key for that account has expired or lost access. Renew it and update the repository secret; the post is retried every round, so nothing is lost and it goes out as soon as the key works.'
  : 'The post stays due and is retried every round, so nothing is lost. If it is still stuck after the next few rounds, the job log has the full line.';
export const texts = {
  problem: (key, e, waiting, env) => ({ title: `Posting problem: ${e.message}${e.seq ? ` (${e.seq})` : ''} since ${fmt(Date.parse(e.first))}${waiting ? `, ${waiting} waiting` : ''}`,
    body: `${MARK('problem:' + key)}\n**${key}** has failed in every round since ${fmt(Date.parse(e.first))} (${e.streak} rounds so far). ${waiting ? `${waiting} post${waiting === 1 ? ' is' : 's are'} due and not yet posted${e.seq ? ` for ${e.seq}` : ''}.` : 'No post is waiting because of it right now.'}\n\nLatest line:\n\`\`\`\n${e.line}\n\`\`\`\n${hint(e.message)}\n\nThis issue closes itself once the problem has not shown up for ${RULES.clearRounds} rounds.${runLink(env)}` }),
  paused: (seq, p, hours, self) => ({ title: `Paused ${self ? 'itself' : `for ${dur(hours * 60)}`}: ${seq} (since ${fmt(Date.parse(p.at))})`,
    body: `${MARK('paused:' + seq)}\n**${seq}** ${self ? 'paused itself after a failure' : `has been paused for ${dur(hours * 60)}`} (since ${fmt(Date.parse(p.at))}) and posts nothing until its entry is removed from \`13-publisher/plan/paused.json\`.\n\nReason on record: ${sanitize(p.why || 'none').slice(0, 300)}${p.ref ? `\n\nStopped at post: ${sanitize(p.ref)}` : ''}\n\nThis issue closes itself when the pause is removed.` }),
  overdue: (list, env) => { const by = {}; for (const r of list) (by[r.seq] ??= []).push(r);
    const rows = Object.entries(by).sort((a, b) => b[1][0].late - a[1][0].late).slice(0, 15).map(([s, rs]) => `- ${s}: ${rs.length} late, the oldest ${dur(Math.max(...rs.map(r => r.late)))} (${rs.sort((a, b) => b.late - a.late)[0].ref}, due ${rs[0].at} London)`).join('\n');
    return { title: `Posts overdue: ${list.length} more than an hour late (Stories 30 minutes)`, body: `${MARK('overdue')}\n${list.length} post${list.length === 1 ? ' is' : 's are'} late and not paused:\n\n${rows}\n\nIf this is a catch-up after the loop stopped, it clears by itself. If a problem issue is also open, that is the cause. This issue gets a new comment at most once a day and closes itself after ${RULES.clearRounds} rounds with nothing overdue.${runLink(env)}` }; },
  stopped: (prev, ageMin, running) => ({ title: `Posting loop ${running ? 'stuck' : 'stopped'}: no round since ${fmt(prev)} (${dur(ageMin)})`, body: `${MARK('heartbeat')}\nNo posting round has been recorded for ${dur(ageMin)} (the last was ${fmt(prev)}). ${running ? 'A loop run is in progress but is not finishing rounds, so it may be stuck: open the Actions tab, look at the running "Posting loop" job, and cancel it so the next copy can start.' : 'No loop run is in progress, so nothing is posting. Posts that fall due now wait and are caught up when the loop is back (up to 2 Stories a round). The watchdog starts a new loop by itself; if this stays open, start "Posting loop" from the Actions tab.'}` }),
  gap: (prev, now) => ({ title: `Posting loop was down for ${dur(mins(now - prev))} (${fmt(prev)} to ${fmt(now)})`, body: `${MARK('heartbeat')}\nNo posting round ran between ${fmt(prev)} and ${fmt(now)}. The loop is running again. Posts that fell due in the gap were caught up (2 Stories a round, up to 30 feed posts a round); check the overdue issue if one is open.` }),
};

// ---------- GitHub (through gh; the token is only in its environment) ----------
export function ghIssues(env, log = console.log) {
  const repo = env.GITHUB_REPOSITORY;
  const api = (args, body) => { const r = spawnSync('gh', ['api', ...args, ...(body ? ['--input', '-'] : [])], { input: body ? JSON.stringify(body) : undefined, encoding: 'utf8', timeout: 25000, env }); if (r.status !== 0) throw new Error(sanitize((r.stderr || r.error?.message || 'gh failed').trim()).slice(0, 200)); return r.stdout ? JSON.parse(r.stdout) : {}; };
  const who = env.ALERT_ASSIGNEE || env.GITHUB_REPOSITORY_OWNER;   // default: the repo owner (Aman), so the email arrives without watching
  const assignees = who ? [who] : undefined;
  return {
    async find(key) { const list = api([`repos/${repo}/issues?state=open&per_page=100`]); return list.find(i => !i.pull_request && (i.body || '').includes(MARK(key)))?.number ?? null; },
    async open(key, t) { const j = api([`repos/${repo}/issues`, '-X', 'POST'], { title: sanitize(t.title).slice(0, 250), body: sanitize(t.body).slice(0, 60000), ...(assignees ? { assignees } : {}) }); log(`opened #${j.number}: ${t.title}`); return j.number; },
    async comment(n, text) { api([`repos/${repo}/issues/${n}/comments`, '-X', 'POST'], { body: sanitize(text).slice(0, 60000) }); },
    async close(n, text) { if (text) api([`repos/${repo}/issues/${n}/comments`, '-X', 'POST'], { body: sanitize(text) }); api([`repos/${repo}/issues/${n}`, '-X', 'PATCH'], { state: 'closed', state_reason: 'completed' }); log(`closed #${n}`); },
  };
}
// Same calls, printed instead of made.
export function dryIssues(log = console.log) {
  return {
    async find() { return null; },
    async open(key, t) { log(`WOULD OPEN: ${t.title}\n${t.body.split('\n').map(l => '    ' + l).join('\n')}`); return 'dry'; },
    async comment(n, text) { log(`WOULD COMMENT on #${n}: ${text.split('\n')[0]}`); },
    async close(n, text) { log(`WOULD CLOSE #${n}${text ? `: ${text.split('\n')[0]}` : ''}`); },
  };
}

// ---------- the rules ----------
// state is alerts.json; returns it changed. io is ghIssues/dryIssues (or a fake in tests). An API failure leaves the issue unopened so the next round tries again.
export async function evaluateRound({ state, round, ctx, now, io, env = {}, log = console.log }) {
  const iso = new Date(now).toISOString(), safe = async f => { try { return await f(); } catch (e) { log(`alert: ${e.message}`); return undefined; } };
  let budget = 5;   // at most 5 new issues a round, so a bad day cannot flood the inbox; the rest wait for the next round
  const waitingFor = seq => dueRows(ctx, now).filter(r => !seq || r.seq === seq).length;

  // 1. Problems
  state.problems ??= {};
  for (const [key, p] of Object.entries(round.problems)) {
    const e = state.problems[key] ??= { first: iso, streak: 0, clear: 0, issue: null };
    Object.assign(e, { seq: p.seq, message: p.message, line: p.line, step: p.step, last: iso, clear: 0 }); e.streak++;
    if (e.streak >= RULES.problemRounds && !e.issue && budget > 0) {
      budget--;
      const t = texts.problem(key, e, waitingFor(p.seq), env);
      const n = await safe(async () => (await io.find('problem:' + key)) ?? await io.open('problem:' + key, t)); if (n) e.issue = n;
    }
  }
  for (const [key, e] of Object.entries(state.problems)) {
    if (round.problems[key] || !round.ran.has(e.step || 'post-due')) continue;   // an hourly step that did not run this round neither adds nor clears
    if (!e.issue) { delete state.problems[key]; continue; }
    e.clear++;
    if (e.clear >= RULES.clearRounds) { const ok = await safe(async () => { await io.close(e.issue, `Cleared: no "${key}" for ${RULES.clearRounds} rounds in a row (since ${fmt(now)}). Closing.`); return true; }); if (ok) delete state.problems[key]; }
  }

  // 2. Paused sequences
  state.paused ??= {};
  for (const [seq, p] of Object.entries(ctx.paused)) {
    const hours = (now - Date.parse(p.at)) / 36e5, self = Boolean(p.ref), e = state.paused[seq];
    if (e && e.since !== p.at) { delete state.paused[seq]; }   // a new pause of the same sequence
    if (!state.paused[seq] && (self || hours > RULES.pausedHours) && budget > 0) {
      budget--;
      const t = texts.paused(seq, p, Math.floor(hours), self);
      const n = await safe(async () => (await io.find('paused:' + seq)) ?? await io.open('paused:' + seq, t)); if (n) state.paused[seq] = { since: p.at, issue: n };
    }
  }
  for (const [seq, e] of Object.entries(state.paused)) {
    if (ctx.paused[seq]) continue;
    const ok = await safe(async () => { await io.close(e.issue, `The pause on ${seq} was removed. Closing.`); return true; }); if (ok) delete state.paused[seq];
  }

  // 3. Overdue (one issue, a comment at most once a day)
  const late = overdue(ctx, now), o = state.overdue ?? null;
  if (late.length) {
    const t = texts.overdue(late, env);
    if (!o?.issue) { const n = await safe(async () => (await io.find('overdue')) ?? await io.open('overdue', t)); if (n) state.overdue = { issue: n, since: iso, lastComment: iso, clear: 0 }; }
    else { o.clear = 0; if (now - Date.parse(o.lastComment) >= RULES.overdueRepeatHours * 36e5) { const ok = await safe(async () => { await io.comment(o.issue, `Still overdue (${fmt(now)}):\n\n${t.body.replace(MARK('overdue'), '').trim()}`); return true; }); if (ok) o.lastComment = iso; } }
  } else if (o?.issue) {
    o.clear = (o.clear || 0) + 1;
    if (o.clear >= RULES.clearRounds) { const ok = await safe(async () => { await io.close(o.issue, `Nothing overdue for ${RULES.clearRounds} rounds. Closing.`); return true; }); if (ok) delete state.overdue; }
  }
  return state;
}

// The loop beat once per round. A gap since the last beat is reported after the fact (the watchdog reports it while it lasts).
export async function beat({ state, now, io, log = console.log, gapMin = RULES.gapMin }) {
  const prev = state.heartbeat?.at ? Date.parse(state.heartbeat.at) : NaN;
  if (Number.isFinite(prev) && mins(now - prev) > gapMin && state.lastGap !== state.heartbeat.at) {
    state.lastGap = state.heartbeat.at;
    try {
      const open = await io.find('heartbeat'), t = texts.gap(prev, now);
      if (open) await io.close(open, `The loop is running again (${fmt(now)}); it was down for ${dur(mins(now - prev))}.`);
      else { const n = await io.open('heartbeat', t); if (n) await io.close(n); }
    } catch (e) { log(`alert: ${e.message}`); }
  }
  state.heartbeat = { at: new Date(now).toISOString(), round: (state.heartbeat?.round || 0) + 1 };
  return state;
}
// Watchdog: is the newest round fresh? Opens one issue while it is not, closes it when it is.
export async function heartbeatCheck({ state, now, io, log = console.log, maxMin = RULES.heartbeatMin, running = false }) {
  const at = state.heartbeat?.at ? Date.parse(state.heartbeat.at) : NaN;
  if (!Number.isFinite(at)) { log('heartbeat: no beat recorded yet'); return { stale: false, known: false }; }
  const age = mins(now - at);
  try {
    const open = await io.find('heartbeat');
    if (age > maxMin) { if (!open) await io.open('heartbeat', texts.stopped(at, age, running)); return { stale: true, age }; }
    if (open) await io.close(open, `A round ran at ${fmt(at)}: the loop is back.`);
  } catch (e) { log(`alert: ${e.message}`); }
  return { stale: age > maxMin, age };
}

// ---------- command line ----------
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
async function main() {
  const env = process.env, dry = env.ALERT_DRY === '1', arg = process.argv[2];
  const stateFile = env.ALERT_STATE || fileURLToPath(new URL('./plan/alerts.json', import.meta.url));
  const planDir = env.ALERT_PLAN_DIR || fileURLToPath(new URL('./plan/', import.meta.url)), booksDir = env.ALERT_BOOKS_DIR || fileURLToPath(new URL('../books/', import.meta.url));
  const now = env.ALERT_NOW ? Date.parse(env.ALERT_NOW) : Date.now();
  const io = dry ? dryIssues() : env.GH_TOKEN && env.GITHUB_REPOSITORY ? ghIssues(env) : null;
  if (!io) console.log('alert: no GH_TOKEN or GITHUB_REPOSITORY; issues are not opened (the heartbeat is still written)');
  const none = { async find() { return null; }, async open() { throw new Error('no GitHub token'); }, async comment() {}, async close() { throw new Error('no GitHub token'); } };
  const state = readJson(stateFile, {});
  const write = () => { if (dry && !env.ALERT_STATE) return; state.updated = new Date(now).toISOString(); fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + '\n'); };
  if (arg === '--heartbeat') {
    const r = await heartbeatCheck({ state, now, io: io || none, maxMin: Number(env.HEARTBEAT_MAX_MIN || RULES.heartbeatMin), running: env.LOOP_RUNNING === 'true' });
    console.log(`heartbeat: ${r.known === false ? 'none yet' : `${r.age} min old, ${r.stale ? 'STALE' : 'fresh'}`}`);
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `stale=${r.stale ? 'true' : 'false'}\n`);
    return;
  }
  await beat({ state, now, io: io || none });
  if (arg !== '--beat') {
    const round = parseRound(fs.existsSync(env.ROUND_LOG || '/tmp/round.log') ? fs.readFileSync(env.ROUND_LOG || '/tmp/round.log', 'utf8') : '', env.ROUND_EXIT);
    await evaluateRound({ state, round, ctx: loadPlanContext(planDir, booksDir), now, io: io || none, env });
    const open = Object.values(state.problems || {}).filter(e => e.issue).length, building = Object.values(state.problems || {}).filter(e => !e.issue).length;
    console.log(`alert: ${Object.keys(round.problems).length} problem line(s) this round; ${open} issue(s) open, ${building} building up`);
  }
  write();
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
