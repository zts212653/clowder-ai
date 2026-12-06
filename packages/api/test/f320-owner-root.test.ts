import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { finalizeCodexAccountEnvironment } from '../src/config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../src/config/codex-account-launch.js';
import { codexExecutionAccountSnapshot } from '../src/config/codex-execution-account.js';
import { codexManagedLaunchArgs } from '../src/config/codex-managed-launch.js';
import { assertCodexSharedStateRoots } from '../src/config/codex-shared-state.js';
import { prepareCodexHostLaunch } from '../src/domains/cats/services/agents/providers/CodexUnixWebSocketSession.js';
import { readCodexV2OAuthScope } from '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-oauth.js';
import { projectNativeLaunch } from '../src/domains/plugin/declared/agent-adapter/project-agent-native-launch.js';
import { ownedManagedFixture } from './helpers/f320-owned-account.js';

test('final managed environment reads the canonical owner, not an external cwd without a global override', () => {
  const f = ownedManagedFixture();
  try {
    assert.doesNotThrow(() => assertCodexSharedStateRoots(f.owner, { launch: f.launch }));
    const env = finalizeCodexAccountEnvironment(f.launch, {
      cwd: f.external,
      env: {},
      args: codexManagedLaunchArgs(f.launch, []),
    });
    assert.equal(env.CODEX_HOME, f.layout.credentialHome);
    assert.equal(env.CODEX_SQLITE_HOME, f.state);
  } finally {
    f.close();
  }
});

test('the official managed App Server grant keeps the frozen account owner across an external cwd', async () => {
  const f = ownedManagedFixture();
  const savedRoles = catRegistry.getAllConfigs();
  const catId = createCatId('f320-managed-foreign-cwd');
  const model = 'gpt-5.3-codex';
  catRegistry.register(catId, {
    ...catRegistry.getOrThrow('codex-sol').config,
    id: catId,
    clientId: 'openai',
    carrier: 'app_server',
    configurationSource: 'managed_account',
    accountBindingMode: 'override',
    accountRef: f.ref,
    agentProvider: 'plugin:official.agent-codex/codex-app-server',
    defaultModel: model,
    mcpSupport: false,
  });
  try {
    const executionAccount = codexExecutionAccountSnapshot(f.account, f.launch);
    const options = {
      executionAccountProjectRoot: f.owner,
      workingDirectory: f.external,
      codexAccountLaunch: f.launch,
      hostSessionId: 'fixture-durable-f320',
    };
    const invocationId = 'fixture-invocation-f320';
    const context = {
      action: 'openSession',
      cwd: f.external,
      invocationId,
      executionAccount,
      nativeLaunch: projectNativeLaunch(catId, options),
    } as const;
    const job = {
      execution: { invocationId, executionId: 'fixture', catId, userId: 'f320-owner', threadId: 'f320-thread' },
      async take(): Promise<never> {
        assert.fail('admitting a scope must not start a native process');
      },
      async close(): Promise<boolean> {
        return true;
      },
      clearEvidence() {},
    };
    process.env.CAT_CAFE_CONFIG_ROOT = f.external;
    const admitted = await readCodexV2OAuthScope(context, model, job);
    assert.equal(admitted.cwd, f.external);
    assert.equal(admitted.env.CODEX_HOME, f.layout.credentialHome);
    assert.equal(admitted.env.CODEX_SQLITE_HOME, f.state);
    assert.equal(admitted.env.CODEX_CAT_ACCOUNT_OWNER_ROOT, f.owner);
    assert.equal(admitted.env.CODEX_CAT_EXPECTED_USER_ID, f.identity.userId);
    assert.ok(admitted.args.includes('cli_auth_credentials_store="file"'));
    await assert.rejects(
      readCodexV2OAuthScope(
        {
          ...context,
          nativeLaunch: projectNativeLaunch(catId, { ...options, executionAccountProjectRoot: f.external }),
        },
        model,
        job,
      ),
      /managed OAuth account (changed|is unavailable)/,
    );
  } finally {
    f.close();
    catRegistry.reset();
    for (const [id, config] of Object.entries(savedRoles)) catRegistry.register(id, config);
  }
});

test('owner provenance stays stable across execution projects and account note changes', () => {
  const f = ownedManagedFixture();
  try {
    const other = resolveCodexAccountLaunch({ ...f.account, displayName: 'renamed' }, { cwd: f.owner });
    assert.equal(other.accountRevision, f.launch.accountRevision);
    assert.equal(other.credentialHome, f.layout.credentialHome);
  } finally {
    f.close();
  }
});

test('actual owner drift is still refused when the execution project has an empty catalog', () => {
  const f = ownedManagedFixture();
  try {
    const path = join(f.owner, '.cat-cafe/accounts.json');
    const data = JSON.parse(readFileSync(path, 'utf8'));
    data.codex.envVars.CODEX_HOME = f.ambient;
    writeFileSync(path, JSON.stringify(data));
    assert.throws(
      () =>
        finalizeCodexAccountEnvironment(f.launch, {
          cwd: f.external,
          env: {},
          args: codexManagedLaunchArgs(f.launch, []),
        }),
      /state_roots_divergent/,
    );
  } finally {
    f.close();
  }
});

test('saved carrier markers cannot fall back to execution cwd when owner provenance is missing', async () => {
  const f = ownedManagedFixture();
  try {
    const env = finalizeCodexAccountEnvironment(f.launch, {
      cwd: f.owner,
      env: {},
      args: codexManagedLaunchArgs(f.launch, []),
    });
    delete env.CODEX_CAT_ACCOUNT_OWNER_ROOT;
    await assert.rejects(
      () => prepareCodexHostLaunch({ command: 'codex', args: ['app-server'], cwd: f.owner, env }),
      /codex_account_owner_unavailable/,
    );
  } finally {
    f.close();
  }
});

test('owner provenance neither changes prior auth revisions nor accepts a composed-env override', () => {
  const f = ownedManagedFixture();
  try {
    const legacyRevision = createHash('sha256')
      .update(
        JSON.stringify({
          accountRef: f.launch.accountRef,
          authMode: f.launch.authMode,
          credentialHome: f.launch.credentialHome,
          stateRoot: f.launch.stateRoot,
          sqliteHome: f.launch.sqliteHome,
          managed: true,
          identity: { userId: f.identity.userId, workspaceId: f.identity.workspaceId },
        }),
      )
      .digest('hex');
    assert.equal(f.launch.accountRevision, legacyRevision);
    const env = finalizeCodexAccountEnvironment(f.launch, {
      cwd: f.external,
      env: { CODEX_CAT_ACCOUNT_OWNER_ROOT: f.external },
      args: codexManagedLaunchArgs(f.launch, []),
    });
    assert.equal(env.CODEX_CAT_ACCOUNT_OWNER_ROOT, f.owner);
    assert.equal(f.launch.accountOwnerRoot, f.owner);
  } finally {
    f.close();
  }
});
