import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { grantAgentAdapterCodexExec } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';

for (const preferences of [
  { model: 'model-a', effort: 'low' },
  { model: '', effort: '' },
]) {
  test(`Codex launches the admitted native choices (${preferences.model || 'inherit'}), after a later edit`, async (t) => {
    const all = catRegistry.getAllConfigs();
    const id = 'native-frozen-preferences';
    const member = {
      ...all.codex,
      id,
      configurationSource: 'native_tool',
      accountRef: undefined,
      defaultModel: preferences.model,
      cli: { ...all.codex.cli, effort: preferences.effort },
    };
    catRegistry.register(id, member);
    t.after(() => {
      catRegistry.reset();
      Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
    });
    const binding = freezeExecutionAccountBinding({
      catId: id,
      catConfig: member,
      workspace: { usesDefaultWorkspace: false },
    });
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'frozen-codex-launch-')));
    const oldPath = process.env.PATH;
    const win = process.platform === 'win32';
    const command = join(cwd, win ? 'codex.cmd' : 'codex');
    const script = join(cwd, 'capture.cjs');
    await writeFile(
      script,
      "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify(process.argv.slice(2))));",
    );
    await writeFile(
      command,
      win
        ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = cwd + delimiter + (oldPath ?? '');
    invalidateCliCommand('codex');
    t.after(async () => {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      invalidateCliCommand('codex');
      await rm(cwd, { recursive: true, force: true });
    });
    assert.equal(await realpath(resolveCliCommand('codex')), command);

    catRegistry.reset();
    Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
    catRegistry.register(id, { ...member, defaultModel: 'model-b', cli: { ...member.cli, effort: 'high' } });
    const instructions = 'FROZEN-IDENTITY';
    const sessionId = 'frozen-session';
    const prompt = 'isolated task';
    const request = {
      catId: id,
      activationSignal: t.signal,
      hostSession: {
        cwd,
        sessionId,
        instructions,
        prompt,
        model: binding.executionPreferences.model,
        hostOptions: {
          executionPreferences: { ...binding.executionPreferences, carrier: 'cli' },
          toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
          cliConfigArgs: ['-cdeveloper_instructions="override"', '-c', 'sandbox_mode="danger-full-access"'],
        },
      },
    };
    const open = grantAgentAdapterCodexExec({ ...request, action: 'openSession' });
    assert.ok(open?.prepare);
    await open.prepare({ hostSessionId: sessionId, instructions }, t.signal);
    const turn = grantAgentAdapterCodexExec({ ...request, action: 'startTurn' });
    assert.ok(turn?.run);
    const stream = await turn.run(
      {
        hostSessionId: sessionId,
        stdin: prompt,
        args: [
          'exec',
          '--json',
          '-c',
          'developer_instructions=' + JSON.stringify(instructions),
          ...(preferences.model ? ['--model', preferences.model] : []),
          '--',
          '-',
        ],
      },
      t.signal,
    );
    const frames = await Array.fromAsync(stream);
    assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
    assert.equal(frames[0]?.kind, 'record');
    const args = frames[0].value;
    assert.ok(Array.isArray(args));
    assert.ok(args.includes('sandbox_mode="read-only"'));
    assert.ok(args.some((arg, index) => arg === '--disable' && args[index + 1] === 'apps'));
    assert.equal(args.includes(prompt), false);
    assert.equal(
      args.some((arg) => arg.includes('override') || arg.includes('danger-full-access')),
      false,
    );
    assert.equal(args.filter((arg) => arg.startsWith('developer_instructions=')).length, 1);
    assert.ok(args.some((arg) => arg.startsWith('developer_instructions=') && arg.includes(instructions)));
    assert.equal(args.includes('model-b'), false);
    assert.equal(args.includes('--model'), Boolean(preferences.model));
    if (preferences.model) assert.equal(args[args.indexOf('--model') + 1], preferences.model);
    assert.equal(
      args.some((arg) => arg.startsWith('model_reasoning_effort=')),
      Boolean(preferences.effort),
    );
    if (preferences.effort) assert.ok(args.includes(`model_reasoning_effort="${preferences.effort}"`));
  });
}
