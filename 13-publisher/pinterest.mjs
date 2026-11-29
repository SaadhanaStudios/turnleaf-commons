// Pinterest posting through the API v5 (Standard access, granted 4 Nov). Node 20+, no packages. Never prints a key.
// Env: PINTEREST_TOKEN (an access token for the turnleafcommons account with boards:read, boards:write, pins:read, pins:write).
// Boards are found by name and made (public) the first time they are needed.
const API = 'https://api.pinterest.com/v5';
const KEY = () => process.env.PINTEREST_TOKEN;
export const pinterestReady = () => Boolean(KEY());

const BOARD_ABOUT = {
  'Start here · Turnleaf Commons': 'An open library of public-domain classics, free to read from the first page to the last at turnleafcommons.com.',
  'Alice’s Adventures in Wonderland': 'Lewis Carroll’s Alice (1865), every page in reading order, with all 42 of John Tenniel’s pictures. Read it free at turnleafcommons.com/alice',
};

async function call(method, path, body) {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${KEY()}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`Pinterest ${r.status}: ${j.message || j.code || 'error'}`);
    e.rateLimited = r.status === 429;
    throw e;
  }
  return j;
}

let boards = null;
async function boardId(name) {
  if (!boards) {
    boards = {}; let bookmark = '';
    do { const j = await call('GET', `/boards?page_size=100${bookmark ? `&bookmark=${bookmark}` : ''}`); for (const b of j.items || []) boards[b.name] = b.id; bookmark = j.bookmark || ''; } while (bookmark);
  }
  if (!boards[name]) boards[name] = (await call('POST', '/boards', { name, description: BOARD_ABOUT[name] || '', privacy: 'PUBLIC' })).id;
  return boards[name];
}

// One page per Pin: the plan's title, caption (description), first alt text and link (UTM-tagged), on the post's board.
export async function pinterest(seq, p, urls, dry) {
  if (!p.board) throw new Error('no board in the plan');
  const media_source = urls.length > 1 ? { source_type: 'multiple_image_urls', items: urls.map(url => ({ url })) } : { source_type: 'image_url', url: urls[0] };   // 2 to 5 images: a carousel Pin
  const pin = { title: p.text.title, description: p.text.caption, alt_text: (p.text.alts || [])[0] || '', link: p.text.link, media_source };
  if (dry) return `would pin to “${p.board}”`;
  const j = await call('POST', '/pins', { ...pin, board_id: await boardId(p.board) });
  return `https://www.pinterest.com/pin/${j.id}/`;
}

export async function pinterestAccount() { return call('GET', '/user_account'); }

// Delete Pins by id (used once, 7 Nov, to restart Alice's board with the full list). Missing Pins count as deleted.
export async function deletePin(id) {
  const r = await fetch(`${API}/pins/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${KEY()}` } });
  if (!r.ok && r.status !== 404) throw new Error(`Pinterest ${r.status} deleting ${id}`);
}
