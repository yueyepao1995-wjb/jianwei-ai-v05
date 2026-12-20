// Real-runtime verification with Miniflare/workerd (not a fake stub).
// Requires miniflare installed separately (not a repo dependency):
//   npm install --prefix /tmp/miniflare-test miniflare@4
//   MINIFLARE_ENTRY=/tmp/miniflare-test/node_modules/miniflare/dist/src/index.js \
//     node tests/miniflare-budget.mjs
// Verifies: DO binding via fetch protocol, global daily budget, concurrency,
// restart persistence, and fail-closed behaviour. Synthetic data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let Miniflare;
try {
  ({ Miniflare } = await import(process.env.MINIFLARE_ENTRY || 'miniflare'));
} catch {
  console.log('SKIP: miniflare not installed; runtime verification NOT performed');
  process.exit(2);
}
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'jianwei-do-'));
const bindings = {
  SITE_PASSWORD: 'synthetic-test-password-123',
  SESSION_SECRET: 'synthetic-test-secret-at-least-32-chars!!',
  AI_RATE_LIMIT_PER_MIN: '1000', AI_DAILY_BUDGET: '5', AI_DAILY_PER_IP: '1000',
};
function makeMf(extra = {}) {
  return new Miniflare({
    scriptPath: path.join(root, 'worker.js'),
    modules: true,
    compatibilityDate: '2026-08-01', // local workerd ceiling; production wrangler date unchanged
    bindings,
    durableObjects: { BUDGET_COUNTER: 'BudgetCounter' },
    durableObjectsPersist: persist,
    ai: { binding: 'AI' },
    ...extra,
  });
}
async function login(mf) {
  const res = await mf.dispatchFetch('https://example.workers.dev/api/gateway', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://example.workers.dev', 'cf-connecting-ip': '1.2.3.4' },
    body: JSON.stringify({ action: 'login', password: bindings.SITE_PASSWORD }),
  });
  assert.equal(res.status, 200, 'login');
  return res.headers.get('set-cookie').split(';')[0];
}
async function extract(mf, cookie, ip) {
  const res = await mf.dispatchFetch('https://example.workers.dev/api/gateway', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://example.workers.dev', 'cf-connecting-ip': ip, cookie },
    body: JSON.stringify({ action: 'extract', syntheticOnly: true, clientId: 'A901', date: '2026-12-20', text: '虚构案例', history: [] }),
  });
  return res.status;
}

// 1) Binding + global budget + concurrency: 20 parallel extracts, budget 5.
//    AI binding is absent in Miniflare, so allowed calls fail at the model
//    step (non-429) after consuming budget; blocked calls return 429.
let mf = makeMf();
let cookie = await login(mf);
const statuses = await Promise.all(Array.from({ length: 20 }, (_, i) => extract(mf, cookie, '10.0.0.' + i)));
const allowed = statuses.filter(s => s !== 429).length;
const blocked = statuses.filter(s => s === 429).length;
console.log('concurrency statuses:', statuses.join(','));
assert.equal(allowed, 5, 'exactly the global budget may pass');
assert.equal(blocked, 15);
await mf.dispose();

// 2) Restart with same persisted DO storage: budget stays exhausted.
mf = makeMf();
cookie = await login(mf);
assert.equal(await extract(mf, cookie, '10.9.9.9'), 429, 'restart keeps count');
await mf.dispose();

// 3) Fail-closed: DO binding pointing at a missing class must not pass calls.
mf = new Miniflare({
  scriptPath: path.join(root, 'worker.js'),
  modules: true,
  compatibilityDate: '2026-08-01', // local workerd ceiling; production wrangler date unchanged
  bindings,
  durableObjects: { BUDGET_COUNTER: 'NoSuchClass' },
  durableObjectsPersist: fs.mkdtempSync(path.join(os.tmpdir(), 'jianwei-do-bad-')),
  ai: { binding: 'AI' },
});
cookie = await login(mf);
const badStatus = await extract(mf, cookie, '10.8.8.8');
console.log('fail-closed status:', badStatus);
assert.equal(badStatus, 429);
await mf.dispose();

console.log('MINIFLARE OK: binding, global budget, concurrency, restart, fail-closed');
