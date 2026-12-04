import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type CatConfig, createCatId } from '@cat-cafe/shared';
import { AgyNativeAgentService } from '../src/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { createMemberResourceDescription } from '../src/domains/plugin/member-sessions/resources.js';
import { createMemberRuntime } from '../src/domains/plugin/member-sessions/runtime.js';
import { createPluginMemberSessions } from '../src/domains/plugin/member-sessions/service.js';
import type { MemberSessionGrant } from '../src/domains/plugin/member-sessions/types.js';
import { memberSessionFixture } from './helpers/plugin-member-session-fixture.js';

function fixture(t: TestContext, localLogin = false) {
  const root = mkdtempSync(join(tmpdir(), 'agy-member-account-'));
  const previous = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const directory = join(root, '.cat-cafe');
  mkdirSync(directory);
  writeFileSync(
    join(directory, 'accounts.json'),
    JSON.stringify({
      existing: { clientId: 'google', authType: 'oauth' },
      gateway: { clientId: 'google', authType: 'api_key', baseUrl: 'https://gemini-gateway.example.test' },
    }),
  );
  writeFileSync(join(directory, 'credentials.json'), JSON.stringify({ gateway: { apiKey: 'fixture-only-key' } }));
  const profile = {
    enabled: true,
    carrier: 'native' as const,
    profileId: 'member',
    ...(localLogin ? { loginMode: 'local' as const } : { homeRoot: join(root, 'profiles') }),
    model: 'gemini-3.8-flash-high',
  };
  const config = {
    id: createCatId('member'),
    clientId: 'google',
    carrier: 'cli',
    agyProfile: profile,
    defaultModel: profile.model,
    ...(localLogin ? { configurationSource: 'native_tool' } : { accountRef: 'existing' }),
  } as CatConfig;
  let queries = 0;
  const service = new AgyNativeAgentService({
    catId: config.id,
    profile,
    l0CompilerFn: async () => {
      queries++;
      throw new Error('preflight must not invoke a provider');
    },
  });
  const runtime = createMemberRuntime({
    config: () => config,
    service: () => service,
    workspace: async () => ({ usesDefaultWorkspace: false, workingDirectory: root, workingProjectRoot: root }),
  });
  const describe = createMemberResourceDescription({
    projectRoot: root,
    config: () => config,
    service: () => service,
    memory: async () => [],
  });
  return { root, config, runtime, describe, queries: () => queries };
}

test('native member discovery marks third-party API accounts unavailable before selection', async (t) => {
  const f = fixture(t),
    base = memberSessionFixture();
  const result = await f.describe('member', base.scope());
  assert.equal(result.accounts.find((account) => account.accountRef === 'existing')?.available, true);
  assert.equal(result.accounts.find((account) => account.accountRef === 'gateway')?.available, false);
  assert.equal(
    result.accounts.find((account) => account.accountRef === 'gateway')?.reason,
    'member_account_unavailable',
  );
  assert.equal(f.queries(), 0);
});

test('native member preparation rejects an API account before persisting a grant and preserves OAuth', async (t) => {
  const f = fixture(t),
    base = memberSessionFixture();
  const port = createPluginMemberSessions({
    ...base.deps,
    resolveRuntime: (input, scope) => f.runtime.snapshot(input, scope),
  }).forInstance(base.scope());
  await assert.rejects(
    base.owner(() =>
      port.prepare({ ...base.prepareInput, accountSelection: { accountRef: 'gateway', authType: 'api_key' } }),
    ),
    /agy_scoped_native_account_unavailable/,
  );
  assert.equal(
    [...base.rows.values()].some((row) => (row.value as { schema?: string })?.schema === 'host.member-session.v1'),
    false,
  );
  const session = await base.owner(() => port.prepare(base.prepareInput));
  assert.equal(session.runtime.account.accountRef, 'existing');
  assert.equal(session.runtime.account.authType, 'oauth');
  assert.equal(base.sends(), 0);
  assert.equal(f.queries(), 0);
});

test('local AGY discovery and member sessions use only the implicitly admitted host login', async (t) => {
  const f = fixture(t, true);
  const base = memberSessionFixture();
  const scope = base.scope();
  const described = await f.describe('member', scope);
  assert.equal(described.available, true);
  assert.equal(described.accounts.length, 1);
  const [local] = described.accounts;
  assert.equal(local.accountRef, described.defaultAccountRef);
  assert.equal(local.selection, undefined, 'host login must not be offered as a caller-selectable account');
  for (const accountRef of [local.accountRef, 'existing']) {
    await assert.rejects(
      f.runtime.snapshot({ ...base.prepareInput, accountSelection: { accountRef, authType: 'oauth' } }, scope),
      /AGY local login cannot use an execution account override/,
    );
  }
  const port = createPluginMemberSessions({
    ...base.deps,
    resolveRuntime: (input, scope) => f.runtime.snapshot(input, scope),
  }).forInstance(scope);
  const grant = await base.owner(() => port.prepare(base.prepareInput));
  assert.equal(grant.runtime.account.accountRef, local.accountRef);
  assert.equal(grant.runtime.account.accountRevision, local.accountRevision);
  const stored = [...base.rows.values()].find((row) => (row.value as MemberSessionGrant)?.sessionId === grant.sessionId)
    ?.value as MemberSessionGrant | undefined;
  assert.ok(stored);
  const frame = await f.runtime.acquire(stored, scope);
  try {
    assert.deepEqual(frame.runtime, grant.runtime);
    assert.equal(frame.binding.resolvedAccount, null);
    assert.equal(frame.binding.accountEnv, undefined);
  } finally {
    await frame.release();
  }
  // A stored local grant cannot become a managed account override.
  Object.assign(f.config, {
    agyProfile: { ...f.config.agyProfile, loginMode: 'isolated' },
    configurationSource: 'managed_account',
    accountRef: 'existing',
  });
  await assert.rejects(f.runtime.snapshot(stored, scope), /member_session_runtime_changed/);
  assert.equal(base.sends(), 0);
  assert.equal(f.queries(), 0);
});
