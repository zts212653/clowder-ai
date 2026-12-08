/** Codex is the only provider opted into interrupt-first stall termination. */

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';

const launchUrl = import.meta.resolve('../dist/utils/cli-spawn.js');
const witnessUrl =
  'data:text/javascript,' +
  encodeURIComponent(
    'export { isCliError, isCliTimeout, isLivenessWarning } from ' +
      JSON.stringify(launchUrl) +
      ';' +
      'export async function* spawnCli(launch) { yield { livenessProbe: launch.livenessProbe }; }',
  );
const witness = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url === launchUrl && context.parentURL?.endsWith('/agent-adapter-native-process.js'))
      return { url: witnessUrl, shortCircuit: true };
    return resolved;
  },
});
const { grantAgentAdapterCodexExec } = await import(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js'
);
witness.deregister();

test('ordinary Codex CLI adds interrupt-first without mutating the caller liveness config', async (t) => {
  const parent = realpathSync(tmpdir());
  const root = realpathSync(mkdtempSync(join(parent, 'stall-policy-')));
  const windows = process.platform === 'win32';
  const command = join(root, windows ? 'codex.cmd' : 'codex');
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    invalidateCliCommand('codex');
    assert.equal(dirname(root), parent);
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(command, windows ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  process.env.PATH = root + delimiter + (previousPath ?? '');
  invalidateCliCommand('codex');
  const resolved = realpathSync(resolveCliCommand('codex'));
  assert.equal(windows ? resolved.toLowerCase() : resolved, windows ? command.toLowerCase() : command);

  const callerConfig = { stallAutoKill: true, stallWarningMs: 420_000 };
  const model = 'gpt-5.3-codex';
  const instructions = 'fixture instructions';
  const prompt = 'test stall policy';
  const hostSessionId = 'stall-policy-fixture';
  const request = {
    catId: 'stall-policy-fixture',
    activationSignal: t.signal,
    hostSession: {
      sessionId: hostSessionId,
      cwd: root,
      instructions,
      prompt,
      model,
      hostOptions: {
        livenessProbe: callerConfig,
        executionPreferences: { clientId: 'openai', carrier: 'cli', nativeAuthentication: true, model },
      },
    },
  };
  const opened = grantAgentAdapterCodexExec({ ...request, action: 'openSession' });
  assert.ok(opened?.prepare);
  await opened.prepare({ hostSessionId, instructions, model }, t.signal);
  const started = grantAgentAdapterCodexExec({ ...request, action: 'startTurn' });
  assert.ok(started?.run);
  const stream = await started.run(
    {
      hostSessionId,
      stdin: prompt,
      args: [
        'exec',
        '--json',
        '-c',
        'developer_instructions=' + JSON.stringify(instructions),
        '--model',
        model,
        '--',
        '-',
      ],
    },
    t.signal,
  );
  const frames = await Array.fromAsync(stream);
  assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
  const seen = frames.filter(({ kind }) => kind === 'record').map(({ value }) => value);
  assert.equal(seen.length, 1);
  assert.deepEqual(callerConfig, { stallAutoKill: true, stallWarningMs: 420_000 });
  assert.equal(seen[0].livenessProbe?.stallTerminationMode, 'interrupt-first');
  assert.deepEqual(seen[0].livenessProbe, { ...callerConfig, stallTerminationMode: 'interrupt-first' });
  assert.notEqual(seen[0].livenessProbe, callerConfig);
});
