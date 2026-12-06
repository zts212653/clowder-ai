import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { resolveClaudeEffortLevel } from '../dist/config/claude-cli-launch.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('saved native Claude carrier selects its registered contribution and leaves inherited effort unset', () => {
  assert.deepEqual(resolveRuntimeMemberSessionRef({ clientId: 'anthropic', carrier: 'sdk' }), {
    pluginId: 'official.agent-claude-code',
    contributionId: 'claude-sdk',
  });
  assert.deepEqual(resolveRuntimeMemberSessionRef({ clientId: 'anthropic', carrier: 'cli' }), {
    pluginId: 'official.agent-claude-code',
    contributionId: 'claude-code',
  });
  assert.equal(
    resolveClaudeEffortLevel('native-claude', '', undefined, {
      clientId: 'anthropic',
      carrier: 'cli',
      configurationSource: 'native_tool',
      effort: '',
    }),
    '',
  );
});

test('registered native Codex CLI keeps local provider and effort without admitting ambient API authentication', async (t) => {
  t.after(isolateAccountAuthEnvironment());
  const ref = resolveRuntimeMemberSessionRef({ clientId: 'openai', carrier: 'cli' });
  assert.deepEqual(ref, { pluginId: 'official.agent-codex', contributionId: 'codex' });
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const home = join(projectRoot, 'codex-home');
  const receipt = join(projectRoot, 'launch.json');
  const nativeId = '11111111-1111-4111-8111-111111111111';
  const localSettings = [
    'model = "fixture-native-model"',
    'model_provider = "fixture-native-provider"',
    'model_reasoning_effort = "low"',
    '[features]',
    'plugins = true',
    'apps = true',
    '',
  ].join('\n');
  await mkdir(home);
  await writeFile(join(home, 'config.toml'), localSettings);
  const windows = process.platform === 'win32';
  const command = join(projectRoot, windows ? 'codex.cmd' : 'codex');
  const executable = windows ? join(projectRoot, 'fixture-codex.js') : command;
  if (windows) await writeFile(command, '@node "%~dp0\\fixture-codex.js" %*\r\n');
  await writeFile(
    executable,
    [
      ...(windows ? [] : ['#!/usr/bin/env node']),
      "const { writeFileSync, readFileSync } = await import('node:fs');",
      "const { join } = await import('node:path');",
      `if (process.env.CODEX_HOME !== ${JSON.stringify(home)}) throw Error('fixture must never use an external Codex HOME');`,
      `writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ args: process.argv.slice(2),
      config: readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8'),
      ambientKeyPresent: process.env.OPENAI_API_KEY !== undefined }));`,
      'await Array.fromAsync(process.stdin);',
      "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      `send({ type: 'thread.started', thread_id: ${JSON.stringify(nativeId)} });`,
      "send({ type: 'item.completed', item: { id: 'message', type: 'agent_message', text: 'fixture' } });",
      "send({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } });",
    ].join('\n'),
    { mode: 0o700 },
  );
  const previous = { CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH };
  process.env.CODEX_HOME = home;
  process.env.PATH = projectRoot + delimiter + (previous.PATH ?? '');
  process.env.OPENAI_API_KEY = 'fixture-unselected-ambient-key';
  invalidateCliCommand('codex');
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('codex');
  });
  assert.equal(await realpath(resolveCliCommand('codex')), await realpath(command));
  const service = new RegisteredSessionAgentService({
    catId: 'codex',
    ref,
    registry,
    metadata: { provider: 'openai' },
    resolveInstructions: async () => 'fixture role',
  });
  t.after(() => service.releaseAll('fixture-close'));
  for (const [index, sessionId] of [undefined, nativeId].entries()) {
    const messages = await Array.fromAsync(
      service.invoke('fixture', {
        hostSessionId: 'native-codex-inheritance',
        invocationId: `native-codex-${index}`,
        sessionId,
        signal: t.signal,
        workingDirectory: projectRoot,
        executionAccountProjectRoot: projectRoot,
        executionPreferences: {
          clientId: 'openai',
          carrier: 'cli',
          configurationSource: 'native_tool',
          nativeAuthentication: true,
        },
        cliConfigArgs: ['--enable=plugins', '-cfeatures.plugins=true'],
      }),
    );
    assert.equal(messages.at(-1)?.providerOutcome, 'completed', JSON.stringify(messages));
    const { args, config, ambientKeyPresent } = JSON.parse(await readFile(receipt, 'utf8'));
    assert.equal(args[0], 'exec');
    assert.equal(args.includes('resume'), Boolean(sessionId));
    if (sessionId) assert.ok(args.includes(sessionId));
    assert.ok(!args.some((arg) => arg === '--model' || /^model(?:_provider|_reasoning_effort)?=/.test(arg)));
    assert.equal(args.includes('--ignore-user-config'), false);
    assert.equal(args.filter((arg) => arg === 'features.plugins=false').length, 1);
    assert.ok(!args.includes('--enable=plugins') && !args.includes('-cfeatures.plugins=true'));
    assert.ok(!args.some((arg) => arg.startsWith('features.apps=')));
    assert.equal(config, localSettings);
    assert.equal(ambientKeyPresent, false);
  }
});
