// Phase 1 remediation tests. Synthetic data only; no real client data, passwords, or keys.
// Run: node --test tests/phase1.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { sanitizeModelOutput, classifyRefusal, createPhase1Guard } from '../worker.js';

const empty = { fields: [], opportunities: [], followups: [], alerts: [], unknowns: [] };
const classify = (s) => sanitizeModelOutput(empty, s, '2026-12-20');

test('refusal: global refusal variants block all contact', () => {
  for (const s of ['以后不要联系了', '不要再联系我了', '我拒绝一切联系', '请停止所有营销联系', '别再给我发任何消息了']) {
    const r = classify(s);
    assert.equal(r.blockedAll, true, s);
    assert.equal(r.refusal.level, 'global', s);
  }
});

test('refusal: business refusal is not global', () => {
  const r = classify('不要给我推销理财了，存款到期可以正常通知我');
  assert.equal(r.blockedAll, false);
  assert.equal(r.refusal.level, 'business');
});

test('refusal: channel refusal only blocks that channel', () => {
  const phone = classify('别打电话了，企微可以联系');
  assert.equal(phone.blockedAll, false);
  assert.equal(phone.blockedPhone, true);
  assert.equal(phone.refusal.level, 'channel');
  assert.deepEqual(phone.refusal.channels, ['phone']);
  const sms = classify('不要给我发短信，电话可以');
  assert.equal(sms.blockedAll, false);
  assert.equal(sms.blockedPhone, false);
  assert.deepEqual(sms.refusal.channels, ['sms']);
});

test('refusal: temporary refusal is not permanent global block', () => {
  const r = classify('最近比较忙，暂时不要联系我，过段时间再说');
  assert.equal(r.blockedAll, false);
  assert.equal(r.refusal.level, 'temporary');
});

test('refusal: negative experience alone is not a refusal', () => {
  const r = classify('上次办业务等了很久，体验不太好');
  assert.equal(r.blockedAll, false);
  assert.equal(r.blockedPhone, false);
  assert.equal(r.refusal.level, 'none');
});

test('refusal: declining a product is not a contact block', () => {
  const r = classify('我不想买理财，只想存定期');
  assert.equal(r.blockedAll, false);
  assert.equal(r.refusal.level, 'none');
});

test('classifyRefusal is exported and deterministic', () => {
  assert.equal(classifyRefusal('以后不要联系了').level, 'global');
  assert.equal(classifyRefusal('今天存了20万').level, 'none');
});

test('undated potential opportunity gets a system-default suggested date, clearly not a client commitment', () => {
  const raw = {
    fields: [],
    opportunities: [{ kind: 'deposit', status: 'waiting', evidence: '他行存款到期后考虑转过来', amount_text: '', amount_type: 'unknown', due: '', missing: '到期时间' }],
    followups: [], alerts: [], unknowns: [],
  };
  const r = sanitizeModelOutput(raw, '他行存款到期后考虑转过来', '2026-12-20');
  assert.equal(r.opportunities.length, 1);
  assert.equal(r.opportunities[0].due, '');
  assert.equal(r.opportunities[0].suggestedDue, '2026-12-27');
  assert.equal(r.opportunities[0].suggestedDueSource, 'system_default_plus_7_requires_human_confirmation');
});

test('guard: login failures lock out, success clears', () => {
  let now = 1_000_000;
  const g = createPhase1Guard({ now: () => now, loginFailureLimit: 3, loginWindowMs: 600_000, loginLockoutMs: 900_000 });
  assert.equal(g.loginAllowed('1.2.3.4').allowed, true);
  g.recordLoginFailure('1.2.3.4'); g.recordLoginFailure('1.2.3.4');
  assert.equal(g.loginAllowed('1.2.3.4').allowed, true);
  g.recordLoginFailure('1.2.3.4');
  const locked = g.loginAllowed('1.2.3.4');
  assert.equal(locked.allowed, false);
  assert.ok(locked.retryAfterSec > 0);
  assert.equal(g.loginAllowed('5.6.7.8').allowed, true);
  now += 901_000;
  assert.equal(g.loginAllowed('1.2.3.4').allowed, true);
  g.recordLoginFailure('1.2.3.4'); g.clearLoginFailures('1.2.3.4');
  assert.equal(g.loginAllowed('1.2.3.4').allowed, true);
});

test('guard: AI rate limit and daily budget circuit breaker', () => {
  let now = Date.UTC(2026, 11, 20, 2, 0, 0);
  const g = createPhase1Guard({ now: () => now, aiPerMinute: 2, probePerMinute: 1, aiDailyBudget: 3, aiDailyPerIp: 2 });
  assert.equal(g.consumeAi('1.1.1.1', 'extract').allowed, true);
  assert.equal(g.consumeAi('1.1.1.1', 'extract').allowed, true);
  assert.equal(g.consumeAi('1.1.1.1', 'extract').allowed, false); // per-minute or per-IP daily
  assert.equal(g.consumeAi('2.2.2.2', 'probe').allowed, true);
  assert.equal(g.consumeAi('3.3.3.3', 'extract').allowed, false); // global daily budget = 3
  now += 24 * 3600_000;
  assert.equal(g.consumeAi('3.3.3.3', 'extract').allowed, true); // next day resets
});

function env(ai) {
  return {
    SITE_PASSWORD: 'synthetic-test-password-123',
    SESSION_SECRET: 'synthetic-test-secret-at-least-32-chars!!',
    AI: ai || { run: async () => ({ response: JSON.stringify(empty) }) },
    LOGIN_FAILURE_LIMIT: '3', AI_RATE_LIMIT_PER_MIN: '2', PROBE_RATE_LIMIT_PER_MIN: '1',
    AI_DAILY_BUDGET: '3', AI_DAILY_PER_IP: '2',
  };
}
function req(body, ip = '9.9.9.9', cookie = '') {
  return new Request('https://example.workers.dev/api/gateway', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://example.workers.dev', 'cf-connecting-ip': ip, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

test('handler: repeated bad logins are rate limited with 429', async () => {
  const e = env();
  for (let i = 0; i < 3; i++) {
    const r = await worker.fetch(req({ action: 'login', password: 'wrong-password-000' }, '8.8.8.8'), e);
    assert.equal(r.status, 401);
  }
  const r = await worker.fetch(req({ action: 'login', password: 'wrong-password-000' }, '8.8.8.8'), e);
  assert.equal(r.status, 429);
  assert.ok(r.headers.get('retry-after'));
});

test('handler: unauthenticated GET does not leak model or config diagnostics', async () => {
  const r = await worker.fetch(new Request('https://example.workers.dev/api/gateway'), env());
  const body = await r.json();
  assert.equal(body.model, undefined);
  assert.equal(body.checks, undefined);
  assert.equal(body.configured, undefined);
});

test('handler: extract and probe share the daily AI budget', async () => {
  let calls = 0;
  const e = env({ run: async () => { calls++; return { response: JSON.stringify(empty) }; } });
  const login = await worker.fetch(req({ action: 'login', password: e.SITE_PASSWORD }, '7.7.7.7'), e);
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const extract = () => worker.fetch(req({ action: 'extract', syntheticOnly: true, clientId: 'A901', date: '2026-12-20', text: '虚构客户说下周存款到期', history: [] }, '7.7.7.7', cookie), e);
  assert.equal((await extract()).status, 200);
  assert.equal((await extract()).status, 200);
  const third = await extract();
  assert.equal(third.status, 429);
  assert.equal(calls, 2);
});
