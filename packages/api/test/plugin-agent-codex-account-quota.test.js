import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerCodexQuotaRoutes } from '../dist/routes/accounts-codex-quota.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

const pluginId = 'official.agent-codex';
const workspace = 'synthetic-workspace';
const user = 'synthetic-user';
const authId =
  'x.' +
  Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: workspace },
    }),
  ).toString('base64url') +
  '.x';
const quota = { rate_limit: { primary_window: { used_percent: 14.25, limit_window_seconds: 7200 } } };

test(
  'bundled Codex account quota keeps OAuth authority and rejects stale or disabled Workers',
  { timeout: 90_000 },
  async (t) => {
    const { projectRoot, runtime, setEnabled } = await setupBundledOfficialAgentRuntime(t, [pluginId]);
    const home = join(projectRoot, '.codex');
    const env = {
      HOME: projectRoot,
      CODEX_HOME: home,
      CAT_CAFE_CONFIG_ROOT: projectRoot,
      CAT_CAFE_GLOBAL_CONFIG_ROOT: projectRoot,
      CAT_CAFE_DATA_DIR: join(projectRoot, 'data'),
    };
    for (const [key, value] of Object.entries(env)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    await mkdir(home);
    const authFile = join(home, 'auth.json');
    const observationFile = join(projectRoot, '.cat-cafe', 'native-codex-quota.json');
    let token = 'synthetic-codex-token-v1';
    const writeAuth = () =>
      writeFile(
        authFile,
        JSON.stringify({
          auth_mode: 'chatgpt',
          tokens: {
            access_token: token,
            account_id: workspace,
            id_token: authId,
            refresh_token: 'synthetic-refresh-token',
          },
        }),
      );
    await writeAuth();
    let reads = 0;
    let renewals = 0;
    let response = () =>
      Response.json(quota, {
        headers: {
          'x-codex-primary-used-percent': '99',
          'x-codex-primary-reset-at': '1893456000',
          'x-codex-secondary-used-percent': '7.25',
          'x-codex-credits-balance': '6.23',
          'set-cookie': 'not-a-worker-header',
        },
      });
    const app = Fastify();
    t.after(() => app.close());
    registerCodexQuotaRoutes(
      app,
      async (url, init) => {
        assert.equal(String(url), 'https://chatgpt.com/backend-api/wham/usage');
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'error');
        const headers = new Headers(init.headers);
        assert.equal(headers.get('authorization'), 'Bearer ' + token);
        assert.equal(headers.get('chatgpt-account-id'), workspace);
        assert.equal(headers.get('accept'), 'application/json');
        assert.ok(init.signal);
        reads++;
        return await response();
      },
      async () => {
        renewals++;
        token = 'synthetic-codex-token-renewed';
        await writeAuth();
      },
      runtime.agentAdaptersV2,
    );
    const query = (options = {}) =>
      app.inject({
        method: 'POST',
        url: '/api/accounts/codex/codex/quota',
        headers: { 'x-cat-cafe-user': 'fixture' },
        payload: { projectPath: projectRoot, ...options },
      });
    const first = await query();
    assert.equal(first.statusCode, 200, first.body);
    const reading = first.json().quota;
    assert.equal(reading.status, 'ok', first.body);
    assert.equal(reads, 1);
    assert.equal(reading.owner.accountRef, 'codex');
    assert.deepEqual(reading.items, [
      {
        poolId: 'codex-main',
        label: '2小时使用限额',
        usedPercent: 14.25,
        percentKind: 'used',
        resetsAt: '2030-01-01T00:00:00.000Z',
      },
      { poolId: 'codex-main', label: '每周使用限额', usedPercent: 7.25, percentKind: 'used' },
      { poolId: 'codex-overflow', label: '溢出额度', usedPercent: 6.23, percentKind: 'remaining' },
    ]);
    assert.doesNotMatch(first.body, /synthetic-codex-token|synthetic-refresh-token|not-a-worker-header/);

    response = () => Response.json({ error: { message: 'Bearer ' + token } }, { status: 429 });
    const limited = (await query()).json().quota;
    assert.equal(limited.status, 'unavailable');
    assert.deepEqual(limited.failure, { kind: 'service_unreachable', officialDetail: 'HTTP 429 · Bearer [redacted]' });
    assert.deepEqual(limited.lastSuccess.items, reading.items);
    assert.equal(renewals, 0);

    response = () => Response.json({ error: { code: 'token_expired' } }, { status: 401 });
    assert.equal((await query()).json().quota.failure.kind, 'renewal_required');
    assert.equal(renewals, 0, 'reading may not refresh credentials');
    response = () => Response.json(quota);
    const renewed = (await query({ renewExpired: true })).json().quota;
    assert.equal(renewed.status, 'ok');
    assert.equal(renewals, 1);
    assert.notEqual(renewed.credentialVersion, reading.credentialVersion);

    const saved = await readFile(observationFile, 'utf8');
    response = async () => {
      token = 'synthetic-codex-token-rotated-during-read';
      await writeAuth();
      return Response.json(quota);
    };
    assert.equal((await query()).statusCode, 409);
    assert.equal(await readFile(observationFile, 'utf8'), saved, 'a late old token cannot replace the cached reading');

    await setEnabled(pluginId, false);
    const before = reads;
    const disabled = (await query()).json().quota;
    assert.equal(disabled.status, 'unavailable');
    assert.equal(disabled.failure.kind, 'service_unreachable');
    assert.equal(reads, before, 'disabled Worker may never fall back to Host HTTP');
  },
);
