import assert from 'node:assert/strict';
import { copyFile, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry } from '@cat-cafe/shared';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { writeCredential } from '../dist/config/credentials.js';
import { probeCliVersion } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { claudeV2CatalogRef } from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('the archived Claude SDK Worker serves an external program through the Host stdio port', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  t.after(isolateAccountAuthEnvironment());
  const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [claudeV2CatalogRef.pluginId]);
  const workspace = await realpath(projectRoot);
  const windows = process.platform === 'win32';
  const launcher = join(workspace, windows ? 'claude.cmd' : 'claude');
  const program = join(workspace, 'claude-fixture.js');
  await copyFile(fileURLToPath(new URL('./fixtures/fake-claude-sdk-external.cjs', import.meta.url)), program);
  await writeFile(
    launcher,
    windows ? '@node "%~dp0\\claude-fixture.js" %*\r\n' : `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`,
    { mode: 0o700 },
  );
  const environment = {
    PATH: workspace + delimiter + (process.env.PATH ?? ''),
    CAT_CAFE_CONFIG_ROOT: workspace,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: workspace,
    CAT_CAFE_DATA_DIR: join(workspace, 'state'),
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  invalidateCliCommand('claude');
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('claude');
  });
  assert.equal(await realpath(resolveCliCommand('claude')), await realpath(launcher));
  const catId = 'fixture-claude-sdk';
  const accountRef = 'fixture-claude-sdk-account';
  writeCatalogAccount(workspace, accountRef, {
    clientId: 'anthropic',
    authType: 'api_key',
    baseUrl: 'https://fixture.invalid',
  });
  writeCredential(accountRef, { apiKey: 'sk-' + 'a'.repeat(40) }, workspace);
  const original = catRegistry.getAllConfigs();
  catRegistry.register(catId, {
    ...original.opus,
    id: catId,
    clientId: 'anthropic',
    carrier: 'sdk',
    configurationSource: 'managed_account',
    accountRef,
    mcpSupport: false,
    agentProvider: `plugin:${claudeV2CatalogRef.pluginId}/${claudeV2CatalogRef.contributionId}`,
  });
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(original)) catRegistry.register(id, config);
  });
  const provider = registry.resolve(claudeV2CatalogRef, { catId });
  assert.ok(provider);
  const executionAccount = { accountRef, authType: 'api_key', accountRevision: 'fixture-account-revision' };
  const hostOptions = {
    hostSessionId: 'fixture-durable-session',
    workingDirectory: workspace,
    executionAccountProjectRoot: workspace,
    executionAccount,
    executionPreferences: { clientId: 'anthropic', carrier: 'sdk', model: 'fixture', nativeAuthentication: false },
    beforeProviderLaunch: async (prepared) => assert.ok(prepared.nativeInstructions.length),
  };
  const receipt = join(workspace, 'claude-fixture-calls.jsonl');

  for (const resume of [undefined, { nativeSessionId: nativeId, onUnavailable: 'fail' }]) {
    const sessionId = resume ? 'external-resume' : 'external-first';
    const opened = await provider.openSession(
      {
        sessionId,
        cwd: workspace,
        executionAccount,
        hostOptions,
        instructions: resume ? 'resumed fixture identity' : 'first fixture identity',
        model: 'fixture',
        resume,
      },
      t.signal,
    );
    assert.ok(opened.ok, `${sessionId}: ${JSON.stringify(opened)}`);
    assert.equal(opened.binding.state, resume ? 'bound' : 'pending_first_input');
    const turn = await provider.startTurn(
      sessionId,
      { hostOptions, invocation: { invocationId: sessionId }, prompt: { kind: 'frozen', text: 'fixture' } },
      t.signal,
    );
    assert.ok(turn.ok);
    const events = await Array.fromAsync(turn.events);
    if (!resume) assert.ok(events.some((event) => event.type === 'native_bound' && event.nativeSessionId === nativeId));
    assert.ok(events.some((event) => event.type === 'output' && event.text === 'external-runtime-used'));
    assert.equal(events.at(-1)?.outcome, 'completed');
    assert.deepEqual(await provider.release(sessionId, 'fixture-complete'), { ok: true });
  }
  const launches = (await readFile(receipt, 'utf8'))
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  assert.deepEqual(launches, [
    { resume: false, diagnostics: false },
    { resume: true, diagnostics: false },
  ]);
  for (const prompt of ['fixture-stderr', 'fixture-stderr-window']) {
    const opened = await provider.openSession(
      {
        sessionId: prompt,
        cwd: workspace,
        executionAccount,
        hostOptions,
        instructions: 'external fixture identity',
        model: 'fixture',
      },
      t.signal,
    );
    assert.ok(opened.ok);
    const result = await provider.startTurn(
      prompt,
      { hostOptions, invocation: { invocationId: prompt }, prompt: { kind: 'frozen', text: prompt } },
      t.signal,
    );
    assert.ok(result.ok);
    const events = await Array.fromAsync(result.events);
    assert.equal(events.at(-1)?.outcome, 'failed');
    assert.deepEqual(await provider.release(prompt, 'fixture-complete'), { ok: true });
    const diagnostics = events.filter(({ type }) => type === 'error').map(({ message }) => message);
    if (prompt === 'fixture-stderr') {
      assert.deepEqual(diagnostics, ['error: provider initialization failed']);
    } else {
      assert.deepEqual(
        {
          redacted: diagnostics.some((message) => /redacted/i.test(message)),
          partialTokenExposed: diagnostics.some((message) => message.includes('a'.repeat(20))),
        },
        { redacted: true, partialTokenExposed: false },
      );
    }
  }
});

test('the current external version probe releases the event loop and honours cancellation', async () => {
  const parseVersion = (text) => text.trim();
  const controller = new AbortController();
  const probe = probeCliVersion(process.execPath, controller.signal, parseVersion, { isolatedEnv: true });
  queueMicrotask(() => controller.abort());
  await assert.rejects(probe, { name: 'AbortError' });
  assert.equal(
    await probeCliVersion(process.execPath, new AbortController().signal, parseVersion, { isolatedEnv: true }),
    process.version,
  );
});
