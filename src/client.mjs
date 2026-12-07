export const PROVIDER = 'openminds';
export const DEFAULT_ORIGIN = 'https://openminds.one';

export function settings(options = {}) {
  const url = new URL(options.baseURL ?? DEFAULT_ORIGIN);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('baseURL 须为站点根地址，例如 https://openminds.one');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error('远程站点请使用 HTTPS');
  const timeoutMs = options.timeoutMs ?? 20000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000)
    throw new Error('timeoutMs 须为 1000–120000 的整数');
  return { baseURL: url.origin, timeoutMs };
}

export function token(value) {
  return typeof value === 'string' ? value.trim().replace(/^Bearer\s+/i, '').trim() : '';
}

export function jwtExpiry(value) {
  try {
    const { exp } = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch { return 0; }
}

export class ServiceError extends Error {
  constructor(status, reason = '', kind = '') {
    // Remote messages may echo credentials; expose only status and a bounded code.
    super(`OpenMinds 请求失败（HTTP ${status}${reason ? `, ${reason}` : ''}）`);
    this.status = status;
    this.reason = reason;
    this.kind = kind;
  }
}

export function errorKind(value) {
  const message = [value?.reason, value?.code, value?.message, typeof value?.error === 'string' ? value.error : ''].join(' ');
  if (/captcha|turnstile|人机|验证码/i.test(message)) return 'captcha';
  if (/already.{0,20}(?:claim|check)|(?:今天|今日).{0,8}已.{0,8}领|已.{0,8}领取|重复领取/i.test(message)) return 'done';
  if (/disabled|not.enabled|inactive|暂停|未开启|未开放/i.test(message)) return 'inactive';
  if (/balance.*full|余额已满|余额.*充足|无需领取/i.test(message)) return 'full';
  return '';
}

export function errorMessage(error) {
  if (error?.kind === 'captcha') return '请先在 OpenMinds 网站完成验证，再导入登录令牌';
  if (error?.status === 401) return 'OpenMinds 登录已过期，请重新登录或导入 auth_token 和 refresh_token';
  if (error?.status === 403) return 'OpenMinds 返回 403，请在网站检查账号状态或完成验证';
  if (error?.status === 429) return 'OpenMinds 请求过于频繁，稍后重试';
  if (error?.name === 'AbortError') return '请求已取消';
  if (error?.name === 'TimeoutError') return 'OpenMinds 请求超时，稍后重试';
  if (error instanceof ServiceError) return error.message;
  if (error?.code === 'SESSION_CHANGED') return '登录账号已变化，请重新运行';
  if (error?.code === 'PERSIST_FAILED') return '登录令牌已续期，但保存失败，请重新导入登录';
  if (error?.code === 'NO_SESSION') return '请先登录 OpenMinds';
  if (error?.code === 'REFRESH_MISSING') return '登录已过期，请同时导入 refresh_token 以启用自动续期';
  if (error?.code === 'INVALID_DATA') return 'OpenMinds 响应格式发生变化，请到网站确认状态';
  return 'OpenMinds 网络请求失败，请检查网络和 Magpie 代理设置';
}

function localError(code) { return Object.assign(new Error(code), { code }); }

export async function jsonRequest(options, path, { bearer, method = 'GET', body, signal } = {}) {
  if (!path.startsWith('/') || path.startsWith('//')) throw localError('INVALID_DATA');
  const headers = new Headers({ accept: 'application/json', 'accept-language': 'zh', 'x-user-ui-request': '1' });
  if (bearer) headers.set('authorization', `Bearer ${token(bearer)}`);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const response = await fetch(options.baseURL + path, {
    method, headers, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let value;
  try { value = await response.json(); }
  catch { throw new ServiceError(response.status, 'INVALID_JSON', response.status === 403 ? 'captcha' : ''); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw localError('INVALID_DATA');
  const reason = typeof value.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.code) ? value.code : '';
  if (!response.ok || (value.code !== undefined && value.code !== 0 && value.code !== '0') || typeof value.error === 'string')
    throw new ServiceError(response.status, reason, errorKind(value));
  return value.data ?? value;
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

// Refreshes are shared; persistence remains scoped to the account selected by Magpie.
export function consoleClient(input, options) {
  const refreshes = new Map();
  const saves = new Map();
  const requireSession = auth => {
    if (!token(auth?.metadata?.consoleToken)) throw localError('NO_SESSION');
    return auth;
  };
  async function renew(getAuth, stale, signal) {
    const current = requireSession(await getAuth());
    if (current.key !== stale.key) throw localError('SESSION_CHANGED');
    if (current.metadata.consoleToken !== stale.metadata.consoleToken) return current;
    const md = current.metadata;
    if (!md.refreshToken) throw localError('REFRESH_MISSING');
    const rotation = JSON.stringify([md.consoleToken, md.refreshToken]);
    const selected = input?.magpie?.account?.(PROVIDER) ?? current.key;
    const saveKey = JSON.stringify([selected, current.key, rotation]);
    let saving = saves.get(saveKey);
    if (!saving) {
      for (const [key, entry] of refreshes) if (entry.until < Date.now()) refreshes.delete(key);
      let entry = refreshes.get(rotation);
      if (!entry) {
        if (refreshes.size >= 256) throw localError('INVALID_DATA');
        entry = { until: Infinity };
        entry.promise = (async () => {
          const data = await jsonRequest(options, '/api/v1/auth/refresh', { method: 'POST', body: { refresh_token: md.refreshToken } });
          if (!token(data.access_token)) throw localError('INVALID_DATA');
          return { consoleToken: token(data.access_token), refreshToken: token(data.refresh_token) || md.refreshToken,
            expiresAt: Number.isFinite(data.expires_in) && data.expires_in > 0 ? Date.now() + data.expires_in * 1000 : jwtExpiry(data.access_token) };
        })();
        refreshes.set(rotation, entry);
        entry.promise.then(() => { entry.until = Date.now() + 60000; }, () => refreshes.delete(rotation));
      }
      saving = (async () => {
        const updatedTokens = await entry.promise;
        const latest = requireSession(await getAuth());
        if (latest.key !== current.key || (input?.magpie?.account && input.magpie.account(PROVIDER) !== selected)) throw localError('SESSION_CHANGED');
        if (latest.metadata.consoleToken !== md.consoleToken) return latest;
        const updated = { ...latest, metadata: { ...latest.metadata, ...updatedTokens } };
        if (!input?.client?.auth?.set) throw localError('PERSIST_FAILED');
        try { await input.client.auth.set({ path: { id: PROVIDER }, body: updated }); }
        catch { throw localError('PERSIST_FAILED'); }
        return updated;
      })();
      saves.set(saveKey, saving);
      saving.finally(() => { if (saves.get(saveKey) === saving) saves.delete(saveKey); }).catch(() => {});
    }
    return waitFor(saving, signal);
  }
  async function request(getAuth, path, { method = 'GET', signal } = {}) {
    let auth = requireSession(await getAuth());
    const expires = auth.metadata.expiresAt || jwtExpiry(auth.metadata.consoleToken);
    if (auth.metadata.refreshToken && expires && expires <= Date.now() + 30000) auth = await renew(getAuth, auth, signal);
    const call = current => jsonRequest(options, path, { method, signal, bearer: requireSession(current).metadata.consoleToken });
    try { return await call(auth); }
    catch (error) {
      // An HTTP 401 is definitive: the action was not accepted. Other POST failures
      // are never replayed here because the server may already have credited it.
      if (error.status !== 401 || !auth.metadata.refreshToken) throw error;
      auth = await renew(getAuth, auth, signal);
      return call(auth);
    }
  }
  return { request };
}

export function validateStatus(value) {
  if (typeof value?.enabled !== 'boolean' || typeof value?.claimed_today !== 'boolean' ||
      !Number.isFinite(value.balance) || !Number.isFinite(value.target_usd) || !Number.isFinite(value.available) ||
      value.target_usd < 0 || value.available < 0) throw localError('INVALID_DATA');
  return value;
}
