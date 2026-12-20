// Combination-scenario regression tests (final minimal patch). Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker, { contactEligibility, releaseRefusalManually } from '../worker.js';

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
  vm.runInContext(script + '\n;globalThis.__api={classifyRefusal,contactEligibility,saveDraftToState,seed};', ctx);
  return ctx.__api;
}
function draftOf(fe, id, raw, proposals = [], followups = []) {
  return { input: { id, date: '2026-12-20', raw },
    result: { labels: [], facts: [], profile: { fields: [], unknowns: [] }, proposals, followups, alerts: [],
      blockedAll: false, blockedPhone: false, refusal: fe.classifyRefusal(raw) } };
}

test('combo 1: review refusal persists, blocks formal task, pauses existing, survives ordinary record', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  state.tasks.push({ id: 'old1', clientId: 'A901', kind: 'deposit', title: '既有联系待办', status: 'open', due: '2026-12-25', channel: 'wechat', result: '' });
  const proposal = { kind: 'deposit', status: 'waiting', quote: '到期后考虑存款', amount: null, due: '', suggestedDue: '2026-12-27', missing: '' };
  const out = fe.saveDraftToState(structuredClone(state),
    draftOf(fe, 'A901', '他妻子说不要再联系他了，到期后考虑存款', [proposal]),
    { profileKeep: [], proposals: [{ keep: true, status: 'waiting', linkChoice: 'new', taskConfirm: true, taskDate: '2026-12-27', channel: 'wechat' }], followups: [] });
  assert.equal(out.ok, true);
  // opportunity and original record retained
  assert.ok(out.data.opportunities.some(o => o.clientId === 'A901' && o.quote === '到期后考虑存款'));
  assert.ok(out.data.records.some(r => r.text.includes('他妻子说不要再联系他了')));
  // only internal verification item, no open formal task
  assert.ok(out.data.tasks.some(t => t.clientId === 'A901' && t.status === 'review'));
  assert.equal(out.data.tasks.filter(t => t.clientId === 'A901' && t.status === 'open').length, 0);
  // existing task paused, not deleted
  assert.equal(out.data.tasks.find(t => t.id === 'old1').status, 'paused');
  const client = out.data.clients.find(c => c.id === 'A901');
  assert.equal(fe.contactEligibility(client, { kind: 'deposit', channel: 'wechat' }).eligible, false);
  // later ordinary record does not auto-clear review state
  const out2 = fe.saveDraftToState(out.data, draftOf(fe, 'A901', '今天路过网点打了招呼'),
    { profileKeep: [], proposals: [], followups: [] });
  const client2 = out2.data.clients.find(c => c.id === 'A901');
  assert.equal(fe.contactEligibility(client2, { kind: 'deposit', channel: 'wechat' }).eligible, false);
});

test('combo 2: channel restriction covers followups and unknown-channel existing tasks', async () => {
  const fe = await loadFrontend();
  const state = fe.seed();
  const client = state.clients.find(c => c.id === 'A902');
  client.blocked = { all: false, phone: true, channels: ['phone'],
    refusalHistory: [{ level: 'channel', channels: ['phone'], scope: '', active: true }] };
  state.tasks.push({ id: 'old2', clientId: 'A902', kind: 'deposit', title: '未指定渠道旧待办', status: 'open', due: '2026-12-25', result: '' });
  // unknown channel is not permission
  assert.equal(fe.contactEligibility(client, { kind: 'deposit' }).eligible, false);
  assert.equal(fe.contactEligibility(client, { kind: 'deposit', channel: 'wechat' }).eligible, true);
  const followup = { title: '核实客户约定的后续服务', due: '2026-12-23', quote: '3天后再联系' };
  const noChannel = fe.saveDraftToState(structuredClone(state),
    draftOf(fe, 'A902', '3天后再联系', [], [followup]),
    { profileKeep: [], proposals: [], followups: [{ confirm: true, date: '2026-12-23' }] });
  assert.equal(noChannel.data.tasks.filter(t => t.clientId === 'A902' && t.status === 'open' && t.due === '2026-12-23').length, 0);
  const withChannel = fe.saveDraftToState(structuredClone(state),
    draftOf(fe, 'A902', '3天后再联系', [], [followup]),
    { profileKeep: [], proposals: [], followups: [{ confirm: true, date: '2026-12-23', channel: 'wechat' }] });
  const task = withChannel.data.tasks.find(t => t.clientId === 'A902' && t.status === 'open' && t.due === '2026-12-23');
  assert.ok(task);
  assert.equal(task.channel, 'wechat');
  // new channel refusal pauses unknown-channel existing task
  const state2 = fe.seed();
  state2.tasks.push({ id: 'old3', clientId: 'A901', kind: 'deposit', title: '未指定渠道旧待办', status: 'open', due: '2026-12-25', result: '' });
  const out = fe.saveDraftToState(state2, draftOf(fe, 'A901', '别打电话了'),
    { profileKeep: [], proposals: [], followups: [] });
  assert.equal(out.data.tasks.find(t => t.id === 'old3').status, 'paused');
});

test('combo 3: partial release is exact to the restriction item', () => {
  const data = { clients: [{ id: 'A901', blocked: { all: false, phone: true, business: true, channels: ['phone', 'sms'],
    refusalHistory: [
      { level: 'channel', channels: ['phone', 'sms'], scope: '', active: true },
      { level: 'business', channels: [], scope: '基金', active: true },
    ] } }], tasks: [], audit: [] };
  const out = releaseRefusalManually(data, 'A901',
    { reason: '客户本人确认可电话联系', evidence: '虚构口述原文', level: 'channel', channel: 'phone' });
  assert.equal(out.ok, true);
  const client = data.clients[0];
  assert.equal(contactEligibility(client, { channel: 'phone', kind: 'deposit' }).eligible, true);
  assert.equal(contactEligibility(client, { channel: 'sms', kind: 'deposit' }).eligible, false);
  assert.equal(contactEligibility(client, { channel: 'phone', kind: 'wealth' }).eligible, false);
  const entry = client.blocked.refusalHistory[0];
  assert.equal(entry.active, true);
  assert.deepEqual(entry.channels, ['sms']);
  assert.ok(entry.partialReleases?.some(r => r.channel === 'phone' && r.evidence === '虚构口述原文' && r.at));
});
