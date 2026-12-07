import { createHash } from 'node:crypto';
import { PROVIDER, settings, token, jwtExpiry, jsonRequest, consoleClient, validateStatus, errorMessage } from './src/client.mjs';

const usd = value => `$${value.toFixed(2)}`;
const prompt = (key, message, secret = true) => ({ type: secret ? 'password' : 'text', key, message });

export default async function OpenMinds(input = {}, options = {}) {
  const opts = settings(options);
  const api = consoleClient(input, opts);
  const claims = new Map();

  async function authorizeSession(tokens, signal) {
    const access = token(tokens?.access_token);
    if (!access) return { type: 'failed', error: '请填写 OpenMinds 登录令牌 auth_token' };
    let auth = { type: 'api', key: access, metadata: { consoleToken: access,
      refreshToken: token(tokens.refresh_token), expiresAt: jwtExpiry(access) } };
    // Validate/renew the provisional session without touching existing accounts.
    const temporary = consoleClient({ client: { auth: { set: async ({ body }) => { auth = body; } } } }, opts);
    const profile = await temporary.request(async () => auth, '/api/v1/auth/me', { signal });
    const user = profile?.user ?? profile;
    if (user?.id === undefined || user.id === null || String(user.id).trim() === '')
      return { type: 'failed', error: '登录响应缺少账号 ID，请重新登录' };
    await temporary.request(async () => auth, '/claim/api/status', { signal }).then(validateStatus);
    // A stable account marker, never an inference API key. Real session tokens stay
    // in metadata, so token rotation cannot create a different Magpie account.
    const identity = createHash('sha256').update(`${opts.baseURL}\0${String(user.id)}`).digest('hex');
    return { type: 'success', key: `openminds-${identity}`, metadata: { ...auth.metadata,
      userId: String(user.id), ...(typeof user.email === 'string' ? { email: user.email } : {}) } };
  }

  async function status(getAuth, signal) {
    return validateStatus(await api.request(getAuth, '/claim/api/status', { signal }));
  }

  function skip(s) {
    if (!s.enabled) return { outcome: 'inactive', message: 'OpenMinds 每日领取当前暂停' };
    if (s.claimed_today) return { outcome: 'done', message: Number.isFinite(s.claimed_amount)
      ? `今日已领取 ${usd(s.claimed_amount)}` : '今日已领取' };
    if (s.available < 0.01) return { outcome: 'ineligible', message: `余额 ${usd(s.balance)} 已达到今日额度 ${usd(s.target_usd)}，消耗后可再领取` };
    return null;
  }

  async function claim(getAuth) {
    const before = await status(getAuth);
    const skipped = skip(before);
    if (skipped) return skipped;
    try {
      const result = await api.request(getAuth, '/claim/api/daily', { method: 'POST' });
      if (!Number.isFinite(result.amount) || result.amount < 0)
        return { outcome: 'failed', message: '领取响应缺少有效 amount，请到 OpenMinds 每日领取页确认到账情况' };
      return { outcome: 'claimed', credit: result.amount, message: `每日领取成功，到账 ${usd(result.amount)}` };
    } catch (error) {
      // Read back after a lost response; never blindly retry a money-changing POST.
      if (error?.kind === 'done') return { outcome: 'done', message: '今日已领取' };
      if (error?.kind === 'inactive') return { outcome: 'inactive', message: 'OpenMinds 每日领取当前暂停' };
      if (error?.kind === 'captcha') return { outcome: 'captcha', message: errorMessage(error) };
      if (error?.status !== 401 && error?.status !== 403 && error?.status !== 429) {
        try {
          const after = await status(getAuth);
          if (after.claimed_today) return { outcome: 'done', message: '今日已领取，已通过状态接口确认' };
          const skippedAfter = skip(after);
          if (skippedAfter) return skippedAfter;
        } catch { /* Preserve the original failure, without exposing remote text. */ }
      }
      return { outcome: 'failed', message: errorMessage(error) };
    }
  }

  return {
    config: async config => {
      config.provider ??= {};
      config.provider[PROVIDER] ??= { name: 'OpenMinds 每日领取', npm: '@ai-sdk/openai-compatible', api: `${opts.baseURL}/v1`, models: {} };
    },
    provider: { id: PROVIDER, async models() { return {}; } },
    auth: {
      provider: PROVIDER,
      rotating: true,
      methods: [
        {
          type: 'api', keyless: true, label: '导入网页登录令牌（支持自动续期）',
          prompts: [prompt('consoleToken', 'OpenMinds localStorage 中的 auth_token'),
            prompt('refreshToken', 'localStorage 中的 refresh_token（建议填写，用于每日自动续期）')],
          async authorize(inputs, { signal } = {}) {
            try { return await authorizeSession({ access_token: inputs?.consoleToken, refresh_token: inputs?.refreshToken }, signal); }
            catch (error) { return { type: 'failed', error: errorMessage(error) }; }
          },
        },
        {
          type: 'api', keyless: true, label: '邮箱密码登录（密码仅用于本次登录）',
          prompts: [prompt('email', 'OpenMinds 登录邮箱', false), prompt('password', 'OpenMinds 登录密码')],
          async authorize(inputs, { signal } = {}) {
            const email = typeof inputs?.email === 'string' ? inputs.email.trim() : '';
            const password = typeof inputs?.password === 'string' ? inputs.password : '';
            if (!email || !password) return { type: 'failed', error: '请填写登录邮箱和密码' };
            try {
              const result = await jsonRequest(opts, '/api/v1/auth/login', { method: 'POST', body: { email, password }, signal });
              if (result.requires_2fa) return { type: 'failed', error: '账号启用了双因素验证，请在网站登录后选择“导入网页登录令牌”' };
              return await authorizeSession(result, signal);
            } catch (error) { return { type: 'failed', error: errorMessage(error) }; }
          },
        },
      ],
      async usage(getAuth, _provider, { signal } = {}) {
        try {
          const s = await status(getAuth, signal);
          const auth = await getAuth();
          const windows = [{ name: '账户余额', balance: s.balance, unit: 'USD', display: usd(s.balance) },
            { name: '每日免费额度', display: `${s.claimed_today ? '今日已领' : s.enabled ? `可领 ${usd(s.available)}` : '暂停中'} · 补满至 ${usd(s.target_usd)} · 北京时间 0 点刷新` }];
          if (Number.isFinite(s.used_today)) windows.push({ name: '今日用量', amount: s.used_today, unit: 'USD', display: usd(s.used_today) });
          if (s.astra?.enabled && Number.isFinite(s.astra.left)) windows.push({ name: 'Astra 余额', balance: s.astra.left, unit: 'USD', display: usd(s.astra.left) });
          return { balance: usd(s.balance), ...(auth?.metadata?.email ? { user: auth.metadata.email } : {}), windows };
        } catch (error) { return { windows: [{ name: '账户余额', display: errorMessage(error) }] }; }
      },
      async checkin(getAuth) {
        const auth = await getAuth();
        if (!token(auth?.metadata?.consoleToken)) return { outcome: 'ineligible', message: '请先登录 OpenMinds 并导入网页登录令牌' };
        const key = JSON.stringify([input?.magpie?.account?.(PROVIDER) ?? '', auth.key]);
        let pending = claims.get(key);
        if (!pending) {
          pending = claim(getAuth).catch(error => ({ outcome: error?.kind === 'captcha' ? 'captcha' : 'failed', message: errorMessage(error) }));
          claims.set(key, pending);
          pending.finally(() => { if (claims.get(key) === pending) claims.delete(key); }).catch(() => {});
        }
        return pending;
      },
    },
  };
}
