import test from 'node:test';
import assert from 'node:assert/strict';
import OpenMinds from '../index.mjs';
import { consoleClient, settings, jsonRequest } from '../src/client.mjs';
import { fixture } from './fixture.mjs';

async function setup(t, overrides = {}, initial = {}) {
  const site = await fixture(overrides);
  t.after(site.close);
  let auth = { type: 'api', key: 'account-42', metadata: { consoleToken: site.state.access,
    refreshToken: site.state.refresh, email: 'test@example.test', ...initial } };
  const saves = [];
  const input = { client: { auth: { set: async value => { saves.push(value); auth = value.body; } } } };
  const plugin = await OpenMinds(input, { baseURL: site.baseURL });
  return { ...site, plugin, saves, input, getAuth: async () => auth, setAuth: value => { auth = value; } };
}

test('registers a check-in provider and renders current balance and daily allowance', async t => {
  const f = await setup(t);
  const config = {};
  await f.plugin.config(config);
  assert.equal(config.provider.openminds.name, 'OpenMinds 每日领取');
  assert.deepEqual(await f.plugin.provider.models(), {});
  assert.equal(f.plugin.auth.methods.length, 2);
  const usage = await f.plugin.auth.usage(f.getAuth, {});
  assert.equal(usage.balance, '$1.25');
  assert.equal(usage.user, 'test@example.test');
  assert.match(usage.windows[1].display, /可领 \$3.75.*补满至 \$5.00/);
  assert.equal(usage.windows[2].amount, 2);
  assert.equal(usage.windows[2].used, undefined);
});

test('token import verifies account and claim permission, and keeps identity stable across rotations', async t => {
  const f = await setup(t);
  const method = f.plugin.auth.methods[0];
  const first = await method.authorize({ consoleToken: `Bearer ${f.state.access}`, refreshToken: f.state.refresh });
  assert.equal(first.type, 'success');
  assert.match(first.key, /^openminds-[0-9a-f]{64}$/);
  assert.equal(first.metadata.userId, '42');
  assert.equal(first.metadata.consoleToken, f.state.access);
  f.state.access = 'another-access';
  const second = await method.authorize({ consoleToken: f.state.access });
  assert.equal(second.key, first.key);
  assert.equal(f.state.posts, 0);
  assert.equal(f.saves.length, 0);
});

test('email login stores session tokens and never stores the password', async t => {
  const f = await setup(t);
  const result = await f.plugin.auth.methods[1].authorize({ email: ' test@example.test ', password: 'fixture-password' });
  assert.equal(result.type, 'success');
  assert.equal(result.metadata.refreshToken, 'fixture-refresh');
  assert.ok(!JSON.stringify(result).includes('fixture-password'));
  assert.deepEqual(f.state.calls[0].body, { email: 'test@example.test', password: 'fixture-password' });
});

test('two-factor and captcha responses explain browser token import without echoing remote secrets', async t => {
  const f = await setup(t, { handle: ({ req, send }) => {
    if (req.url !== '/api/v1/auth/login') return false;
    send(200, { code: 0, data: { requires_2fa: true, temp_token: 'fixture-secret-2fa' } }); return true;
  } });
  const result = await f.plugin.auth.methods[1].authorize({ email: 'test@example.test', password: 'fixture-password' });
  assert.equal(result.type, 'failed');
  assert.match(result.error, /双因素/);
  assert.ok(!JSON.stringify(result).includes('fixture-secret-2fa'));
  f.state.handle = ({ req, send }) => {
    if (req.url !== '/api/v1/auth/login') return false;
    send(403, { code: 'CAPTCHA_REQUIRED', message: 'fixture-secret-password captcha' }); return true;
  };
  const captcha = await f.plugin.auth.methods[1].authorize({ email: 'test@example.test', password: 'fixture-password' });
  assert.match(captcha.error, /网站完成验证/);
  assert.ok(!JSON.stringify(captcha).includes('fixture-secret-password'));
});

test('paused, already claimed, and full balance states skip the POST', async t => {
  const f = await setup(t);
  f.state.status.enabled = false;
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'inactive');
  f.state.status.enabled = true; f.state.status.claimed_today = true;
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'done');
  f.state.status.claimed_today = false; f.state.status.available = 0;
  const full = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(full.outcome, 'ineligible');
  assert.match(full.message, /消耗后可再领取/);
  assert.equal(f.state.posts, 0);
});

test('missing login is ineligible and performs no request', async t => {
  const f = await setup(t);
  assert.equal((await f.plugin.auth.checkin(async () => undefined)).outcome, 'ineligible');
  assert.equal(f.state.calls.length, 0);
});

test('concurrent check-ins issue one claim and return the exact credited amount', async t => {
  const f = await setup(t);
  const results = await Promise.all(Array.from({ length: 12 }, () => f.plugin.auth.checkin(f.getAuth)));
  assert.ok(results.every(value => value.outcome === 'claimed' && value.credit === 3.75));
  assert.equal(f.state.posts, 1);
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'done');
  assert.equal(f.state.posts, 1);
});

test('lost claim response is reconciled with status instead of a duplicate POST', async t => {
  const f = await setup(t, { handle: ({ req, res, state }) => {
    if (req.url !== '/claim/api/daily') return false;
    state.posts++;
    state.status.claimed_today = true;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('truncated'); return true;
  } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'done');
  assert.match(result.message, /状态接口确认/);
  assert.equal(f.state.posts, 1);
});

test('claim server errors are read back but never blindly replayed', async t => {
  const f = await setup(t, { handle: ({ req, send, state }) => {
    if (req.url !== '/claim/api/daily') return false;
    state.posts++; send(500, { error: 'fixture-access fixture-refresh internal details' }); return true;
  } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.state.posts, 1);
  assert.ok(!JSON.stringify(result).includes('fixture-access'));
  assert.equal(f.state.calls.filter(value => value.path === '/claim/api/status').length, 2);
});

test('rate limiting does not retry or expose the server error', async t => {
  const f = await setup(t, { handle: ({ req, send }) => {
    if (req.url !== '/claim/api/status') return false;
    send(429, { error: 'fixture-access private error' }); return true;
  } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /频繁/);
  assert.equal(f.state.calls.length, 1);
  assert.ok(!JSON.stringify(result).includes('fixture-access'));
});

test('status schema drift prevents claims', async t => {
  const f = await setup(t);
  f.state.status.available = '3.75';
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /响应格式/);
  assert.equal(f.state.posts, 0);
});

test('a successful HTTP response without credited amount is not reported as claimed', async t => {
  const f = await setup(t, { handle: ({ req, send, state }) => {
    if (req.url !== '/claim/api/daily') return false;
    state.posts++; send(200, { ok: true }); return true;
  } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /amount/);
  assert.equal(f.state.posts, 1);
});

test('concurrent expired-session requests rotate once and persist the refreshed session', async t => {
  const f = await setup(t, {}, { consoleToken: 'fixture-expired' });
  const [usage, claim] = await Promise.all([f.plugin.auth.usage(f.getAuth, {}), f.plugin.auth.checkin(f.getAuth)]);
  assert.equal(usage.balance, '$1.25');
  assert.equal(claim.outcome, 'claimed');
  assert.equal(f.state.refreshes, 1);
  assert.equal(f.saves.length, 1);
  assert.equal(f.saves[0].path.id, 'openminds');
  assert.equal((await f.getAuth()).key, 'account-42');
  assert.equal((await f.getAuth()).metadata.refreshToken, 'fixture-rotated');
});

test('near-expiry token is refreshed before sending the status request', async t => {
  const f = await setup(t, {}, { expiresAt: Date.now() + 1000 });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'claimed');
  assert.equal(f.state.calls[0].path, '/api/v1/auth/refresh');
  assert.equal(f.state.refreshes, 1);
});

test('separate Magpie accounts share one rotation but persist it to both accounts', async t => {
  const f = await setup(t);
  const api = consoleClient(f.input, settings({ baseURL: f.baseURL }));
  let one = { type: 'api', key: 'account-one', metadata: { consoleToken: 'fixture-expired', refreshToken: f.state.refresh } };
  let two = { ...one, key: 'account-two' };
  const saved = [];
  f.input.client.auth.set = async ({ body }) => { saved.push(body.key); if (body.key === one.key) one = body; else two = body; };
  await Promise.all([api.request(async () => one, '/claim/api/status'), api.request(async () => two, '/claim/api/status')]);
  assert.equal(f.state.refreshes, 1);
  assert.deepEqual(saved.sort(), ['account-one', 'account-two']);
  assert.equal(one.metadata.consoleToken, 'fixture-renewed');
  assert.equal(two.metadata.consoleToken, 'fixture-renewed');
});

test('an account switched during refresh is never overwritten', async t => {
  const f = await setup(t, {}, { consoleToken: 'fixture-expired' });
  f.state.handle = ({ req }) => {
    if (req.url === '/api/v1/auth/refresh') f.setAuth({ type: 'api', key: 'another-account', metadata: { consoleToken: 'another-session' } });
    return false;
  };
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /账号已变化/);
  assert.equal(f.saves.length, 0);
  assert.equal(f.state.posts, 0);
});

test('persistence failure stops the action after refresh', async t => {
  const f = await setup(t, {}, { consoleToken: 'fixture-expired' });
  f.input.client.auth.set = async () => { throw new Error('fixture-secret-storage-error'); };
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /保存失败/);
  assert.equal(f.state.posts, 0);
  assert.ok(!JSON.stringify(result).includes('fixture-secret-storage-error'));
});

test('caller cancellation is preserved at the HTTP boundary', async t => {
  const f = await setup(t);
  const controller = new AbortController(); controller.abort();
  const result = await f.plugin.auth.usage(f.getAuth, {}, { signal: controller.signal });
  assert.match(result.windows[0].display, /取消/);
  assert.equal(f.state.calls.length, 0);
});

test('redirects are not followed with a login token', async t => {
  const f = await setup(t, { handle: ({ res }) => { res.writeHead(302, { location: '/redirect-target' }); res.end(); return true; } });
  await assert.rejects(jsonRequest(settings({ baseURL: f.baseURL }), '/claim/api/status', { bearer: f.state.access }));
  assert.equal(f.state.calls.length, 1);
});

test('baseURL is a root HTTPS origin, with HTTP allowed only for local fixtures', () => {
  assert.equal(settings().baseURL, 'https://openminds.one');
  for (const baseURL of ['https://example.test/path', 'https://user:pass@example.test/', 'http://example.test', 'https://example.test/?token=x', 'file:///etc/passwd'])
    assert.throws(() => settings({ baseURL }));
  assert.throws(() => settings({ timeoutMs: 0 }));
});
