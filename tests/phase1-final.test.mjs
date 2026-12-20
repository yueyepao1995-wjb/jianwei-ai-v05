// Final phase-1 wrap-up regression tests. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker, { classifyRefusal, contactEligibility, releaseRefusalManually } from '../worker.js';

test('new refusal cases are not misjudged as global', () => {
  const fund = classifyRefusal('以后别给我推荐基金了，存款可以');
  assert.equal(fund.level, 'business');
  assert.equal(fund.scope, '基金');
  assert.equal(classifyRefusal('客户没有说不要联系我').level, 'none');
  const temp = classifyRefusal('这周不要再联系我，下周可以');
  assert.equal(temp.level, 'temporary');
});

test('product scope cannot be bypassed by kind mapping gaps', () => {
  const insurance = { id: 'A901', blocked: { refusalHistory: [{ level: 'business', scope: '保险', channels: [], active: true }] } };
  assert.equal(contactEligibility(insurance, { kind: 'wealth' }).eligible, false);
  assert.equal(contactEligibility(insurance, { kind: 'other' }).eligible, false);
  assert.equal(contactEligibility(insurance, { kind: 'deposit' }).eligible, true);
  const fund = { id: 'A902', blocked: { refusalHistory: [{ level: 'business', scope: '基金', channels: [], active: true }] } };
  assert.equal(contactEligibility(fund, { kind: 'wealth' }).eligible, false);
  assert.equal(contactEligibility(fund, { kind: 'deposit' }).eligible, true);
});

test('partial release: restoring phone does not lift fund marketing limit', () => {
  const data = { clients: [{ id: 'A901', blocked: { all: false, phone: true, business: true, channels: ['phone'],
    refusalHistory: [
      { level: 'channel', channels: ['phone'], scope: '', active: true },
      { level: 'business', channels: [], scope: '基金', active: true },
    ] } }], tasks: [], audit: [] };
  const noSelector = releaseRefusalManually(structuredClone(data), 'A901', { reason: 'x', evidence: 'y' });
  assert.equal(noSelector.ok, false); // one-click release-all is disabled
  const out = releaseRefusalManually(data, 'A901', { reason: '客户本人确认可电话联系', evidence: '虚构口述', level: 'channel', channel: 'phone' });
  assert.equal(out.ok, true);
  const client = data.clients[0];
  assert.equal(contactEligibility(client, { channel: 'phone', kind: 'deposit' }).eligible, true);
  assert.equal(contactEligibility(client, { channel: 'phone', kind: 'wealth' }).eligible, false);
});

test('temporary refusal keeps its term; expiry goes to manual review, not auto-permit', () => {
  const client = { id: 'A901', blocked: { refusalHistory: [{ level: 'temporary', channels: [], scope: '', until: '2026-12-25', active: true }] } };
  assert.equal(contactEligibility(client, { date: '2026-12-24' }).eligible, false);
  const expired = contactEligibility(client, { date: '2026-12-26' });
  assert.equal(expired.eligible, false);
  assert.match(expired.reasons.join(''), /人工复核/);
});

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
  vm.runInContext(script + '\n;globalThis.__api={classifyRefusal,contactEligibility,extract,saveDraftToState,seed,tasksView,homeView,setState:(s)=>{state=s}};', ctx);
  return ctx.__api;
}

test('review refusal becomes an internal verification item, not a contact task', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  const raw = '他妻子说不要再联系他了';
  const draft = { input: { id: 'A901', date: '2026-12-20', raw },
    result: { labels: [], facts: [], profile: { fields: [], unknowns: [] }, proposals: [], followups: [], alerts: [],
      blockedAll: false, blockedPhone: false, refusal: fe.classifyRefusal(raw) } };
  const out = fe.saveDraftToState(structuredClone(state), draft, { profileKeep: [], proposals: [], followups: [] });
  const item = out.data.tasks.find(t => t.clientId === 'A901' && t.status === 'review');
  assert.ok(item);
  assert.match(item.title, /人工核实/);
  const client = out.data.clients.find(c => c.id === 'A901');
  assert.notEqual(client.blocked.all, true);
});

test('channel refusal: task needs a lawful chosen channel; unknown is not permission', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  const client = state.clients.find(c => c.id === 'A902');
  client.blocked = { all: false, phone: true, channels: ['phone'],
    refusalHistory: [{ level: 'channel', channels: ['phone'], scope: '', active: true }] };
  const proposal = { kind: 'deposit', status: 'waiting', quote: '到期后考虑转过来', amount: null, due: '', suggestedDue: '2026-12-27', missing: '' };
  const draft = { input: { id: 'A902', date: '2026-12-20', raw: '到期后考虑转过来' },
    result: { labels: [], facts: [], profile: { fields: [], unknowns: [] }, proposals: [proposal], followups: [], alerts: [],
      blockedAll: false, blockedPhone: false, refusal: fe.classifyRefusal('到期后考虑转过来') } };
  const base = { keep: true, status: 'waiting', linkChoice: 'new', taskConfirm: true, taskDate: '2026-12-27' };
  const noChannel = fe.saveDraftToState(structuredClone(state), draft,
    { profileKeep: [], proposals: [{ ...base }], followups: [] });
  assert.equal(noChannel.data.tasks.filter(t => t.clientId === 'A902' && t.due === '2026-12-27').length, 0);
  const phoneChannel = fe.saveDraftToState(structuredClone(state), draft,
    { profileKeep: [], proposals: [{ ...base, channel: 'phone' }], followups: [] });
  assert.equal(phoneChannel.data.tasks.filter(t => t.clientId === 'A902' && t.due === '2026-12-27').length, 0);
  const wechat = fe.saveDraftToState(structuredClone(state), draft,
    { profileKeep: [], proposals: [{ ...base, channel: 'wechat' }], followups: [] });
  const task = wechat.data.tasks.find(t => t.clientId === 'A902' && t.due === '2026-12-27');
  assert.ok(task);
  assert.equal(task.channel, 'wechat');
});

test('display: planned date, source, 3-day reminder, paused/cancelled not executable', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  state.tasks = [
    { id: 't1', clientId: 'A901', kind: 'deposit', title: '存款服务节点', status: 'open', due: '2026-12-23',
      clientAgreedDate: '', suggestedDate: '2026-12-23', confirmedExecutionDate: '2026-12-23',
      confirmedDateSource: 'system_suggestion_confirmed', reminderDate: '2026-12-20', channel: 'wechat', result: '' },
    { id: 't2', clientId: 'A901', kind: 'deposit', title: '已暂停事项', status: 'paused', due: '2026-12-23', result: '', pausedReason: '联系资格阻断' },
    { id: 't3', clientId: 'A901', kind: 'deposit', title: '已取消事项', status: 'cancelled', due: '2026-12-23', result: '' },
  ];
  fe.setState(state);
  const html = fe.tasksView();
  assert.match(html, /计划联系日期：2026-12-23/);
  assert.match(html, /系统建议日/);
  assert.match(html, /提前3天提醒：2026-12-20/);
  assert.match(html, /已暂停/);
  assert.match(html, /已取消/);
  assert.ok(!html.includes('data-taskdone="t2"'));
  assert.ok(!html.includes('data-taskdone="t3"'));
});

test('handler: DO fetch-protocol failure fails closed', async () => {
  const env = {
    SITE_PASSWORD: 'synthetic-test-password-123',
    SESSION_SECRET: 'synthetic-test-secret-at-least-32-chars!!',
    AI: { run: async () => ({ response: '{}' }) },
    BUDGET_COUNTER: { idFromName: () => 'global', get: () => ({ fetch: async () => { throw Error('do down'); } }) },
  };
  const login = await worker.fetch(new Request('https://example.workers.dev/api/gateway', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.workers.dev', 'cf-connecting-ip': '5.5.5.5' },
    body: JSON.stringify({ action: 'login', password: env.SITE_PASSWORD }),
  }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const res = await worker.fetch(new Request('https://example.workers.dev/api/gateway', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.workers.dev', 'cf-connecting-ip': '5.5.5.5', cookie },
    body: JSON.stringify({ action: 'extract', syntheticOnly: true, clientId: 'A901', date: '2026-12-20', text: '虚构案例', history: [] }),
  }), env);
  assert.equal(res.status, 429);
});
