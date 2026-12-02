import { query } from './db.js';
import { provenanceHolds, warmBimiLogo } from './senderBimi.js';

const PAGE_SIZE = 25;
let timer = null;
let running = false;
let stopped = true;
let cursor = '';
let kicked = false;
let broadcast = () => {};

// Select domains first so a domain with many proof rows cannot split a page.
export async function sweepBimiPage(after = '', { queryFn = query, warm = warmBimiLogo, notify = broadcast } = {}) {
  const { rows } = await queryFn(`WITH domains AS (
    SELECT DISTINCT bimi_domain FROM messages
    WHERE bimi_domain IS NOT NULL AND bimi_domain > $1
    ORDER BY bimi_domain LIMIT $2
  )
  SELECT d.bimi_domain, proof.bimi_authserv_id, proof.trusted_authserv_id, proof.user_id
  FROM domains d LEFT JOIN LATERAL (
    SELECT DISTINCT m.bimi_authserv_id, a.trusted_authserv_id, a.user_id
    FROM messages m JOIN email_accounts a ON a.id = m.account_id JOIN users u ON u.id = a.user_id
    WHERE m.bimi_domain = d.bimi_domain AND u.preferences->'senderFavicons' = 'true'::jsonb
  ) proof ON true ORDER BY d.bimi_domain`, [after, PAGE_SIZE]);
  return processPage(rows, after, { queryFn, warm, notify });
}

async function processPage(rows, after, { queryFn, warm, notify }) {
  const domains = new Map();
  for (const row of rows) {
    if (!domains.has(row.bimi_domain)) domains.set(row.bimi_domain, new Set());
    if (row.user_id && provenanceHolds(row)) domains.get(row.bimi_domain).add(row.user_id);
  }
  const entries = [...domains];
  const users = new Set();
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      const [domain, owners] = entries[next++];
      if (!owners.size) continue;
      try {
        if (await warm(domain)) {
          const { rows: current } = await queryFn(`SELECT DISTINCT a.user_id, m.bimi_authserv_id, a.trusted_authserv_id
            FROM messages m JOIN email_accounts a ON a.id = m.account_id JOIN users u ON u.id = a.user_id
            WHERE m.bimi_domain = $1 AND u.preferences->'senderFavicons' = 'true'::jsonb`, [domain]);
          for (const row of current) if (row.user_id && provenanceHolds(row)) users.add(row.user_id);
        }
      }
      catch (error) { console.warn('BIMI lookup failed:', error.message); }
    }
  }
  await Promise.all([worker(), worker()]);
  for (const user of users) notify({ type: 'bimi_ready' }, user);
  return { cursor: entries.at(-1)?.[0] || after, count: entries.length };
}
function arm(ms) {
  if (stopped) return;
  clearTimeout(timer);
  timer = setTimeout(tick, ms);
  timer.unref?.();
}
async function tick() {
  timer = null;
  running = true;
  try {
    const page = await sweepBimiPage(cursor);
    cursor = page.count < PAGE_SIZE ? '' : page.cursor;
    if (!cursor) { const again = kicked; kicked = false; arm(again ? 0 : 300000); }
    else arm(2000);
  } catch (error) { console.warn('BIMI sweep failed:', error.message); cursor = ''; arm(300000); }
  finally { running = false; }
}
export function startBimiSweep({ broadcast: send }) {
  if (!stopped) return;
  broadcast = send; stopped = false; cursor = ''; kicked = false; arm(10000);
}
export function stopBimiSweep() { stopped = true; clearTimeout(timer); timer = null; }
export function kickBimiSweep() {
  if (stopped) return;
  if (running || cursor) kicked = true;
  else arm(0);
}
