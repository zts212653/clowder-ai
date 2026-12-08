import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collect, fixture, options, turn } from './fake-session-provider.js';

const initialModel = '["opencode-go","deepseek-v4.1-flash"]';
const selectedModel = '["deepseek-official","deepseek-flash"]';

function modelFixture(t, usesExecutionPreferences = true) {
  const { provider, bridge } = fixture({
    metadata: { provider: 'acp', model: initialModel },
    passHostOptions: true,
  });
  provider.usesExecutionPreferences = usesExecutionPreferences;
  t.after(() => bridge.releaseAll('test_complete'));
  return {
    provider,
    async run(model, observedModel) {
      provider.events = [
        ...(observedModel ? [turn('context', { model: observedModel })] : []),
        turn('output', { text: 'reply' }),
        turn('done', { outcome: 'completed' }),
      ];
      const messages = await collect(
        bridge.invoke('prompt', options(model === undefined ? {} : { executionPreferences: { model, effort: '' } })),
      );
      return messages
        .filter((message) => message.type === 'text' || message.type === 'done')
        .map((message) => [message.type, message.metadata.model]);
    },
  };
}
const expected = (model) => [
  ['text', model],
  ['done', model],
];

test('a warm bridge reports each turn model from the frozen preferences', async (t) => {
  const { provider, run } = modelFixture(t);
  assert.deepEqual(await run(initialModel), expected(initialModel));
  const result = await run(selectedModel);
  assert.equal(provider.calls.open.length, 1);
  assert.equal(provider.calls.start[1].input.hostOptions.executionPreferences.model, selectedModel);
  assert.deepEqual(result, expected(selectedModel));
});

test('a provider using its own model default cannot inherit a stale reply label', async (t) => {
  const { run } = modelFixture(t);
  assert.deepEqual(await run(initialModel), expected(initialModel));
  const cleared = await run('');
  const absent = await run(undefined);
  assert.deepEqual([cleared, absent], [expected('unknown'), expected('unknown')]);
});

test('the current provider context model overrides the requested label', async (t) => {
  const { run } = modelFixture(t);
  assert.deepEqual(await run(selectedModel, 'observed-native-model'), expected('observed-native-model'));
  assert.deepEqual(await run(selectedModel), expected(selectedModel));
});

test('providers without execution preferences keep their existing metadata', async (t) => {
  const { run } = modelFixture(t, false);
  assert.deepEqual(await run(selectedModel), expected(initialModel));
});
