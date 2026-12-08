import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildKimiLaunchArguments } from '../dist/domains/cats/services/agents/providers/kimi-l0-agent-file.js';

test('native Kimi launch leaves the model with the CLI and retains an explicit override', () => {
  const input = { prompt: 'test-owned prompt', imageAccessDirs: [] };
  const native = buildKimiLaunchArguments(input);
  assert.deepEqual(native.args, ['--output-format', 'stream-json', '-p', input.prompt]);

  for (const model of ['selected-fast', 'fixture/explicit']) {
    const { args } = buildKimiLaunchArguments({ ...input, model });
    assert.deepEqual(args, ['--output-format', 'stream-json', '--model', model, '-p', input.prompt]);
  }
});

test('a saved Kimi argv cannot replace the Host-owned agent file or verified session', () => {
  const input = {
    prompt: 'test-owned prompt',
    imageAccessDirs: [],
    cliConfigArgs: [
      '--agent-file wrong.md --agent wrong-agent --agent-file=wrong.md',
      '--session wrong --session=wrong -Swrong -S wrong --continue -c --fixture-option',
    ],
  };
  const preamble = ['--output-format', 'stream-json'];
  const tail = ['-p', input.prompt, '--fixture-option'];
  assert.deepEqual(buildKimiLaunchArguments({ ...input, agentFile: 'owned.md' }), {
    args: [...preamble, '--agent-file', 'owned.md', ...tail],
    managedArgvFlags: ['--agent-file'],
  });
  assert.deepEqual(buildKimiLaunchArguments({ ...input, resumeSessionId: 'verified-native-id' }), {
    args: [...preamble, '--session', 'verified-native-id', ...tail],
    managedArgvFlags: [],
  });
});
