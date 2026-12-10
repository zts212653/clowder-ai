import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('registered Codex exec projects the trusted custom model catalog and its native window', async (t) => {
  t.after(isolateAccountAuthEnvironment());
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  assert.ok(registry.has(ref));
  const nativeAccountHome = { path: await createAgentLaunchHome(projectRoot) };
  const windows = process.platform === 'win32';
  const cli = join(projectRoot, windows ? 'codex.cmd' : 'codex');
  const fixture = join(projectRoot, windows ? 'fixture-codex.js' : 'codex');
  const receipt = join(projectRoot, 'catalog-launch.json');
  if (windows) writeFileSync(cli, '@node "%~dp0\\fixture-codex.js" %*\r\n');
  writeFileSync(
    fixture,
    [
      ...(windows ? [] : ['#!/usr/bin/env node']),
      "const { readFileSync, writeFileSync } = await import('node:fs');",
      'const args = process.argv.slice(2);',
      "const value = args.find((arg) => arg.startsWith('model_catalog_json='))?.slice('model_catalog_json='.length);",
      'const path = value && JSON.parse(value);',
      "const catalog = path && JSON.parse(readFileSync(path, 'utf8'));",
      `writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ args, catalog }), { mode: 0o600 });`,
      'await Array.fromAsync(process.stdin);',
      "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      "send({ type: 'thread.started', thread_id: '11111111-1111-4111-8111-111111111111' });",
      "send({ type: 'turn.started' });",
      "send({ type: 'item.completed', item: { id: 'message', type: 'agent_message', text: 'catalog fixture' } });",
      "send({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });",
    ].join('\n'),
    { mode: 0o700 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = projectRoot + delimiter + (originalPath ?? '');
  invalidateCliCommand('codex');
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    invalidateCliCommand('codex');
  });
  assert.equal(realpathSync.native(resolveCliCommand('codex')), realpathSync.native(cli));

  for (const [model, nativeWindow] of [
    ['gpt-5.6-sol', null],
    ['deepseek-flash', 200_000],
    ['deepseek-flash', null],
  ]) {
    await t.test(`${model} with native window ${nativeWindow ?? 'unset'}`, async (st) => {
      const service = new RegisteredSessionAgentService({
        catId: 'codex',
        ref,
        registry,
        metadata: { provider: 'openai', model },
        resolveInstructions: async () => 'catalog fixture instructions',
      });
      st.after(() => service.releaseAll('fixture-close'));
      const id = `catalog-${model}-${nativeWindow ?? 'unset'}`;
      rmSync(receipt, { force: true });
      const messages = await Array.fromAsync(
        service.invoke('catalog fixture', {
          hostSessionId: id,
          invocationId: id,
          signal: st.signal,
          workingDirectory: projectRoot,
          executionAccountProjectRoot: projectRoot,
          nativeAccountHome,
          executionPreferences: { clientId: 'openai', carrier: 'cli', model, nativeAuthentication: true },
          contextNativeWindowTokens: nativeWindow,
          contextCapacity: { windowTokens: 258_400, inputCeilingTokens: 240_000, actionable: true },
          cliConfigArgs: [
            '--config model_catalog_json=unapproved-a.json',
            '-c=model_catalog_json=unapproved-b.json',
            '--config=model_catalog_json=unapproved-c.json',
            '-c tools.update_plan.enabled=true',
          ],
        }),
      );
      assert.deepEqual(
        messages.filter(({ type }) => type === 'error'),
        [],
      );
      assert.equal(messages.at(-1)?.providerOutcome, 'completed');
      const { args, catalog } = JSON.parse(readFileSync(receipt, 'utf8'));
      assert.ok(!args.some((arg) => arg.includes('unapproved-') || arg.includes('tools.update_plan.enabled')));
      assert.deepEqual(
        args.filter((arg) => arg.startsWith('model_context_window=')),
        nativeWindow === null ? [] : [`model_context_window=${nativeWindow}`],
      );
      const catalogArgs = args.filter((arg) => arg.startsWith('model_catalog_json='));
      const encodedPath = catalogArgs[0]?.slice('model_catalog_json='.length);
      if (model === 'gpt-5.6-sol') {
        assert.equal(encodedPath, undefined);
        assert.deepEqual(catalogArgs, []);
        return;
      }
      assert.ok(encodedPath);
      const path = JSON.parse(encodedPath);
      assert.deepEqual(catalogArgs, [`model_catalog_json=${JSON.stringify(path)}`]);
      assert.equal(args[args.indexOf(catalogArgs[0]) - 1], '--config');
      assert.equal(existsSync(path), false, 'the private catalog is retired with the native process');
      const entry = catalog.models.find((item) => item.slug === model);
      assert.equal(entry.context_window, nativeWindow ?? undefined);
      assert.equal(entry.max_context_window, nativeWindow ?? undefined);
      assert.ok(entry.supported_reasoning_levels.some((level) => level.effort === 'max'));
      assert.match(entry.model_messages.instructions_template, /Codex CLI/);
      assert.doesNotMatch(entry.model_messages.instructions_template, /\{\{|update_plan/);
    });
  }
});
