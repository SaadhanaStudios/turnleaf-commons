// Where a key comes from. A workflow passes every secret to node as one JSON string, ALL_SECRETS (toJSON(secrets)), so a new book's
// Threads token needs no workflow edit; a key named on its own in the environment (THREADS_TOKEN_ALICE ...) still wins, so nothing changes for existing books.
// Never prints a key.
import { THREADS } from './accounts.mjs';
let all;
const fromAll = () => all ??= (() => { try { const j = JSON.parse(process.env.ALL_SECRETS || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; } })();
export const secret = name => (name && (process.env[name] || fromAll()[name])) || '';
// A book's Threads token, by book id (alice), plan sequence (th-alice) or secret name: the secret named by the spec's channels.accounts.threads.token_secret.
export const threadsToken = which => { const t = THREADS.find(x => x.book === which || x.seq === which || x.secret === which); return t ? secret(t.secret) : ''; };
