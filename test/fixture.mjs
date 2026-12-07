import { createServer } from 'node:http';
import { once } from 'node:events';

export async function fixture(overrides = {}) {
  const state = {
    status: { enabled: true, claimed_today: false, claimed_amount: 0, target_usd: 5, balance: 1.25, available: 3.75,
      used_today: 2, astra: { enabled: true, left: 0.5 } },
    access: 'fixture-access', refresh: 'fixture-refresh', calls: [], posts: 0, refreshes: 0, ...overrides,
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    state.calls.push({ path: req.url, method: req.method, bearer: req.headers.authorization, body });
    const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (state.handle && await state.handle({ req, res, body, send, state })) return;
    if (req.url === '/api/v1/auth/login') return send(200, { code: 0, data: { access_token: state.access, refresh_token: state.refresh, expires_in: 3600 } });
    if (req.url === '/api/v1/auth/refresh') {
      state.refreshes++;
      if (body?.refresh_token !== state.refresh) return send(401, { code: 'UNAUTHORIZED', message: 'expired' });
      state.access = 'fixture-renewed'; state.refresh = 'fixture-rotated';
      return send(200, { code: 0, data: { access_token: state.access, refresh_token: state.refresh, expires_in: 3600 } });
    }
    if (req.headers.authorization !== `Bearer ${state.access}`) return send(401, { error: '请先登录' });
    if (req.url === '/api/v1/auth/me') return send(200, { code: 0, data: { id: state.userId ?? 42, email: 'test@example.test' } });
    if (req.url === '/claim/api/status') return send(200, state.status);
    if (req.url === '/claim/api/daily' && req.method === 'POST') {
      state.posts++;
      if (state.status.claimed_today) return send(400, { error: '今日已领取' });
      const amount = state.status.available;
      state.status = { ...state.status, claimed_today: true, claimed_amount: amount, balance: state.status.balance + amount, available: 0 };
      return send(200, { amount });
    }
    return send(404, { error: 'not found' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { state, baseURL: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
