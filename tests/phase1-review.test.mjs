// Independent-review regression tests. Synthetic data only.
// Run: node --test tests/phase1-review.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker, { classifyRefusal, contactEligibility, sanitizeModelOutput, BudgetCounter } from '../worker.js';

test('compound refusal: global is never downgraded by channel/business refusal', () => {
  for (const s of [
    '不要打电话，也不要再联系我了',
    '不要给我推销理财，也不要再联系我',
    '别发短信了，以后不要联系了',
    '暂时别联系，另外以后也不要再联系我',
  ]) assert.equal(classifyRefusal(s).level, 'global', s);
});

test('negation: "not refusing contact, just no phone" is channel only', () => {
  const r = classifyRefusal('不是不让你们联系，只是别打电话，企微可以');
  assert.equal(r.level, 'channel');
  assert.deepEqual(r.channels, ['phone']);
});

test('reported / third-party refusal goes to manual review, not auto-block', () => {
  for (const s of ['他妻子说不要再联系他了', '听说客户不想被联系', '家属转述客户拒绝联系']) {
    const r = classifyRefusal(s);
    assert.equal(r.needsManualReview, true, s);
    assert.notEqual(r.level, 'global', s);
  }
});

test('product-specific refusal keeps its scope', () => {
  const r = classifyRefusal('不要再给我推荐保险了，存款到期可以通知');
  assert.equal(r.level, 'business');
  assert.equal(r.scope, '保险');
});

test('temporary channel restriction', () => {
  const r = classifyRefusal('这周别打电话，下周可以联系');
  assert.equal(r.level, 'temporary');
  assert.deepEqual(r.channels, ['phone']);
});

test('insufficient evidence goes to manual review', () => {
  const r = classifyRefusal('客户好像不太想被打扰');
  assert.equal(r.needsManualReview, true);
});

test('contactEligibility: historical refusal beats opportunity, with release condition', () => {
  const client = { id: 'A901', blocked: { all: true, phone: false, refusalHistory: [{ level: 'global', channels: [], scope: 'all', sourceRecordId: 'r1', date: '2026-12-01', active: true }] } };
  const e = contactEligibility(client, { kind: 'deposit', channel: 'wechat' });
  assert.equal(e.eligible, false);
  assert.equal(e.level, 'global');
  assert.ok(e.manualReleaseCondition.includes('人工'));
  const phoneOnly = { id: 'A902', blocked: { all: false, phone: true, channels: ['phone'] } };
  assert.equal(contactEligibility(phoneOnly, { channel: 'phone' }).eligible, false);
  assert.equal(contactEligibility(phoneOnly, { channel: 'wechat' }).eligible, true);
});

test('suggested date is a system default, not model judgement', () => {
  const raw = { fields: [], opportunities: [{ kind: 'deposit', status: 'waiting', evidence: '到期后考虑转过来', amount_text: '', amount_type: 'unknown', due: '', missing: '' }], followups: [], alerts: [], unknowns: [] };
  const r = sanitizeModelOutput(raw, '到期后考虑转过来', '2026-12-20');
  assert.equal(r.opportunities[0].suggestedDue, '2026-12-27');
  assert.match(r.opportunities[0].suggestedDueSource, /system_default/);
});

// ---- Frontend harness: load the embedded page script and exercise save logic ----
async function loadFrontend() {
  const res = await worker.fetch(new Request('https://example.workers.dev/'), {});
  const html = await res.text();
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const ctx = {
    console, structuredClone, crypto, setTimeout, clearTimeout,
    document: { querySelector: () => null, addEventListener: () => {}, querySelectorAll: () => [] },
    window: { addEventListener: () => {} },
    indexedDB: undefined, fetch: async () => { throw Error('offline'); },
    confirm: () => true, prompt: () => '',
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(script + '\n;globalThis.__api={classifyRefusal,contactEligibility,extract,saveDraftToState,applyRefusalToState,buildTaskDates,seed,groupFor};', ctx);
  return ctx.__api;
}

test('online and offline refusal rules agree', async () => {
  const fe = await loadFrontend();
  for (const s of ['不要打电话，也不要再联系我了', '不是不让你们联系，只是别打电话', '不要再给我推荐保险了', '这周别打电话，下周可以', '上次体验不太好']) {
    assert.equal(fe.classifyRefusal(s).level, classifyRefusal(s).level, s);
    assert.equal(fe.extract(s, '2026-12-20').refusal.level, classifyRefusal(s).level, 'offline: ' + s);
  }
});

test('frontend save: refusal pauses existing tasks with audit trail, never deletes', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  const before = state.tasks.filter(t => t.clientId === 'A901' && t.status === 'open').length;
  assert.ok(before > 0);
  const draft = { input: { id: 'A901', date: '2026-12-20', raw: '不要再联系我了' },
    result: { labels: [], facts: [], profile: { fields: [], unknowns: [] }, proposals: [], followups: [], alerts: [],
      blockedAll: true, blockedPhone: false, refusal: fe.classifyRefusal('不要再联系我了') } };
  const out = fe.saveDraftToState(structuredClone(state), draft, { profileKeep: [], proposals: [], followups: [] });
  assert.equal(out.ok, true);
  const tasks = out.data.tasks.filter(t => t.clientId === 'A901');
  assert.equal(tasks.length, state.tasks.filter(t => t.clientId === 'A901').length);
  assert.ok(tasks.every(t => t.status !== 'open'));
  assert.ok(out.data.audit.some(a => /拒绝|阻断|暂停/.test(a.action)));
  const client = out.data.clients.find(c => c.id === 'A901');
  assert.equal(fe.contactEligibility(client, { kind: 'deposit' }).eligible, false);
});

test('frontend save: historical refusal persists after a later ordinary record', async () => {
  const fe = await loadFrontend();
  const state = fe.seed(); // A904 blocked in seed
  const draft = { input: { id: 'A904', date: '2026-12-20', raw: '今天路过网点问了利率' },
    result: { labels: [], facts: [], profile: { fields: [], unknowns: [] }, proposals: [], followups: [], alerts: [],
      blockedAll: false, blockedPhone: false, refusal: fe.classifyRefusal('今天路过网点问了利率') } };
  const out = fe.saveDraftToState(structuredClone(state), draft, { profileKeep: [], proposals: [], followups: [] });
  const client = out.data.clients.find(c => c.id === 'A904');
  assert.equal(client.blocked.all, true);
  assert.equal(fe.contactEligibility(client, {}).eligible, false);
});

test('date sources: agreed vs system suggestion vs manual modification, reminder 3 days before', async () => {
  const fe = await loadFrontend();
  const agreed = fe.buildTaskDates({ clientAgreedDate: '2026-12-25', suggestedDate: '', chosenDate: '2026-12-25' });
  assert.equal(agreed.confirmedDateSource, 'client_agreed');
  assert.equal(agreed.reminderDate, '2026-12-22');
  const suggested = fe.buildTaskDates({ clientAgreedDate: '', suggestedDate: '2026-12-27', chosenDate: '2026-12-27' });
  assert.equal(suggested.confirmedDateSource, 'system_suggestion_confirmed');
  const manual = fe.buildTaskDates({ clientAgreedDate: '', suggestedDate: '2026-12-27', chosenDate: '2026-12-29' });
  assert.equal(manual.confirmedDateSource, 'manual_modified');
  assert.equal(manual.clientAgreedDate, '');
  assert.equal(manual.suggestedDate, '2026-12-27');
  assert.equal(manual.confirmedExecutionDate, '2026-12-29');
  assert.equal(manual.reminderDate, '2026-12-26');
});

test('frontend save: task only after human confirmation, with separated date fields', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  const proposal = { kind: 'deposit', status: 'waiting', quote: '到期后考虑转过来', amount: null, due: '', suggestedDue: '2026-12-27', missing: '' };
  const draft = { input: { id: 'A902', date: '2026-12-20', raw: '到期后考虑转过来' },
    result: { labels: [], facts: [], profile: { fields: [], unknowns: [] }, proposals: [proposal], followups: [], alerts: [],
      blockedAll: false, blockedPhone: false, refusal: fe.classifyRefusal('到期后考虑转过来') } };
  const noConfirm = fe.saveDraftToState(structuredClone(state), draft,
    { profileKeep: [], proposals: [{ keep: true, status: 'waiting', linkChoice: 'new', taskConfirm: false, taskDate: '2026-12-27' }], followups: [] });
  assert.equal(noConfirm.data.tasks.filter(t => t.clientId === 'A902').length,
    state.tasks.filter(t => t.clientId === 'A902').length);
  const confirmed = fe.saveDraftToState(structuredClone(state), draft,
    { profileKeep: [], proposals: [{ keep: true, status: 'waiting', linkChoice: 'new', taskConfirm: true, taskDate: '2026-12-29' }], followups: [] });
  const task = confirmed.data.tasks.find(t => t.clientId === 'A902' && t.due === '2026-12-29');
  assert.ok(task);
  assert.equal(task.clientAgreedDate, '');
  assert.equal(task.suggestedDate, '2026-12-27');
  assert.equal(task.confirmedExecutionDate, '2026-12-29');
  assert.equal(task.confirmedDateSource, 'manual_modified');
  assert.equal(task.reminderDate, '2026-12-26');
});

// ---- Durable Object budget counter: concurrency, multi-instance, restart ----
function fakeStorage(backing = new Map()) {
  return {
    backing,
    async get(k) { return backing.get(k); },
    async put(k, v) { backing.set(k, v); },
  };
}
test('BudgetCounter: concurrent consumes never exceed the global limit', async () => {
  const counter = new BudgetCounter({ storage: fakeStorage() }, {});
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    counter.consume({ day: '2026-12-20', ipHash: 'ip' + i, globalLimit: 5, ipLimit: 30 })));
  assert.equal(results.filter(r => r.allowed).length, 5);
});
test('BudgetCounter: restart with same storage keeps the count; only counters stored', async () => {
  const backing = new Map();
  const a = new BudgetCounter({ storage: fakeStorage(backing) }, {});
  await a.consume({ day: '2026-12-20', ipHash: 'h1', globalLimit: 2, ipLimit: 30 });
  await a.consume({ day: '2026-12-20', ipHash: 'h2', globalLimit: 2, ipLimit: 30 });
  const restarted = new BudgetCounter({ storage: fakeStorage(backing) }, {});
  const r = await restarted.consume({ day: '2026-12-20', ipHash: 'h3', globalLimit: 2, ipLimit: 30 });
  assert.equal(r.allowed, false);
  for (const [k, v] of backing) {
    assert.match(k, /^(global|ip):/);
    assert.equal(typeof v, 'number');
  }
});

test('handler: Durable Object binding enforces the daily budget across calls', async () => {
  const backing = new Map();
  const counter = new BudgetCounter({ storage: fakeStorage(backing) }, {});
  const env = {
    SITE_PASSWORD: 'synthetic-test-password-123',
    SESSION_SECRET: 'synthetic-test-secret-at-least-32-chars!!',
    AI: { run: async () => ({ response: JSON.stringify({ fields: [], opportunities: [], followups: [], alerts: [], unknowns: [] }) }) },
    AI_RATE_LIMIT_PER_MIN: '50', AI_DAILY_BUDGET: '2', AI_DAILY_PER_IP: '50',
    BUDGET_COUNTER: { idFromName: () => 'global', get: () => ({ fetch: (req) => counter.fetch(req) }) },
  };
  const mk = (ip, cookie) => new Request('https://example.workers.dev/api/gateway', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://example.workers.dev', 'cf-connecting-ip': ip, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(cookie
      ? { action: 'extract', syntheticOnly: true, clientId: 'A901', date: '2026-12-20', text: '虚构案例', history: [] }
      : { action: 'login', password: env.SITE_PASSWORD }),
  });
  const login = await worker.fetch(mk('6.6.6.6'), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await worker.fetch(mk('6.6.6.6', cookie), env)).status, 200);
  assert.equal((await worker.fetch(mk('6.6.6.7', cookie), env)).status, 200);
  assert.equal((await worker.fetch(mk('6.6.6.8', cookie), env)).status, 429);
});
