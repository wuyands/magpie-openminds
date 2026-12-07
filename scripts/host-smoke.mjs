// Tests the real entry with a pinned, unmodified official Magpie Bun host.
// File-backed stdio works without named pipes on confined Windows runners.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openSync, closeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from '../test/fixture.mjs';

const HOST_SHA256 = '223444becd7e9ceb44e8dd617aed9d7bbd0f56e6fda5a2fa89e5978e97955a29';
const HOST_COMMIT = '36c4ee039984dd7fc8955315d76881b042d75dbc';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.MAGPIE_HOST_JS || !process.env.BUN_BIN)
  throw new Error('Set MAGPIE_HOST_JS to official internal/plugin/host.js and BUN_BIN to Bun');
const hostPath = resolve(process.env.MAGPIE_HOST_JS);
assert.equal(createHash('sha256').update(await readFile(hostPath)).digest('hex'), HOST_SHA256, 'official host bytes must match the pinned commit');
const site = await fixture();
await mkdir(join(root, '.evidence'), { recursive: true });
const temporary = await mkdtemp(join(root, '.evidence', 'host-'));
const authPath = join(temporary, 'auth.json');
const homePath = join(temporary, 'home');
await mkdir(homePath);
const guardPath = join(temporary, 'local-only.mjs');
await writeFile(guardPath, `const original = globalThis.fetch;
const allowed = ${JSON.stringify(site.baseURL)};
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== allowed) throw new Error('host smoke requires localhost fixture');
  return original(input, init);
};
`);
let serial = 0;
let active;
const checks = [];

async function batch(requests) {
  const number = ++serial;
  const inputPath = join(temporary, `input-${number}.jsonl`);
  const outputPath = join(temporary, `output-${number}.jsonl`);
  const errorPath = join(temporary, `error-${number}.log`);
  const init = { id: 1, method: 'init', params: { authPath, directory: temporary, loadMillis: 4000, listMillis: 4000,
    plugins: [{ spec: 'magpie-openminds', target: root, options: { baseURL: site.baseURL } }] } };
  await writeFile(inputPath, [init, ...requests.map((request, index) => ({ ...request, id: index + 2 }))].map(value => JSON.stringify(value)).join('\n') + '\n');
  const descriptors = [openSync(inputPath, 'r'), openSync(outputPath, 'w'), openSync(errorPath, 'w')];
  try {
    active = spawn(process.env.BUN_BIN, ['--no-install', '--preload', guardPath, hostPath], {
      cwd: temporary, windowsHide: true, stdio: descriptors,
      env: { ...process.env, HOME: homePath, USERPROFILE: homePath,
        XDG_CONFIG_HOME: join(temporary, 'config'), XDG_CACHE_HOME: join(temporary, 'cache') },
    });
  } finally { descriptors.forEach(closeSync); }
  const code = await new Promise((resolveExit, reject) => {
    const timeout = setTimeout(() => { active.kill(); reject(new Error('official host smoke timed out')); }, 20000);
    active.once('error', error => { clearTimeout(timeout); reject(error); });
    active.once('close', code => { clearTimeout(timeout); resolveExit(code); });
  });
  active = undefined;
  assert.equal(code, 0, 'official host exits cleanly');
  const rows = (await readFile(outputPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const get = id => {
    const row = rows.find(value => value.id === id && ('result' in value || 'error' in value));
    assert.ok(row, `RPC ${id} must have a result`);
    assert.equal(row.error, undefined, 'RPC must succeed');
    return row.result;
  };
  const initial = get(1);
  assert.equal(initial.plugins[0].error, undefined);
  return requests.map((_, index) => get(index + 2));
}

try {
  const [prompt] = await batch([{ method: 'prompt', params: { provider: 'openminds', method: 0 } }]);
  assert.equal(prompt.prompt.key, 'consoleToken');
  assert.equal(prompt.prompt.type, 'password');
  checks.push('init and token prompt');

  const [login] = await batch([{ method: 'apiKey', params: { provider: 'openminds', method: 0,
    inputs: { consoleToken: site.state.access, refreshToken: site.state.refresh } } }]);
  assert.equal(login.ok, true);
  const account = login.account;
  const stored = JSON.parse(await readFile(authPath, 'utf8'));
  assert.match(stored[account].key, /^openminds-[0-9a-f]{64}$/);
  assert.equal(stored[account].metadata.consoleToken, 'fixture-access');
  assert.equal(stored[account].metadata.refreshToken, 'fixture-refresh');
  checks.push('token import and host auth persistence');

  const [providers] = await batch([{ method: 'providers', params: {} }]);
  const provider = providers.find(value => value.id === 'openminds');
  assert.equal(provider.checkin, true); assert.equal(provider.usage, true);
  assert.equal(provider.signedIn, true); assert.deepEqual(provider.models, []);
  checks.push('model-less provider and capability flags');

  const [usage] = await batch([{ method: 'usage', params: { provider: 'openminds', account } }]);
  assert.equal(usage.balance, '$1.25');
  assert.equal(usage.windows[2].amount, 2); assert.equal(usage.windows[2].used, null);
  checks.push('normalized usage contract');

  const [claimed] = await batch([{ method: 'checkin', params: { provider: 'openminds', account } }]);
  assert.equal(claimed.outcome, 'claimed'); assert.equal(claimed.credit, 3.75);
  const [done] = await batch([{ method: 'checkin', params: { provider: 'openminds', account } }]);
  assert.equal(done.outcome, 'done'); assert.equal(site.state.posts, 1);
  checks.push('claim then already-claimed without duplicate POST');

  const expired = JSON.parse(await readFile(authPath, 'utf8'));
  expired[account].metadata.consoleToken = 'fixture-expired';
  await writeFile(authPath, JSON.stringify(expired));
  const [renewed] = await batch([{ method: 'usage', params: { provider: 'openminds', account } }]);
  assert.equal(renewed.balance, '$5.00');
  const saved = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(saved[account].metadata.consoleToken, 'fixture-renewed');
  assert.equal(saved[account].metadata.refreshToken, 'fixture-rotated');
  assert.equal(saved[account].key, stored[account].key);
  assert.equal(site.state.refreshes, 1);
  checks.push('expired token refresh persisted in the correct host account');

  const password = 'host-fixture-password-only';
  const [emailLogin] = await batch([{ method: 'apiKey', params: { provider: 'openminds', method: 1,
    inputs: { email: 'fixture@example.test', password } } }]);
  assert.equal(emailLogin.ok, true);
  const emailStoredText = await readFile(authPath, 'utf8');
  const emailStored = JSON.parse(emailStoredText)[emailLogin.account];
  assert.equal(emailStored.metadata.consoleToken, site.state.access);
  assert.equal(emailStored.metadata.password, undefined);
  assert.equal(emailStoredText.includes(password), false);
  checks.push('email login persists tokens without retaining its password');
  const report = { ok: true, hostCommit: HOST_COMMIT, hostSHA256: HOST_SHA256, checks };
  await writeFile(join(root, '.evidence', 'host-smoke-result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (active) active.kill();
  await site.close();
  if (process.env.KEEP_HOST_SMOKE !== '1') await rm(temporary, { recursive: true, force: true });
}
