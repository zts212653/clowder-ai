import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { BUNDLED_PACKAGE_ARCHIVES } from '../dist/domains/plugin/bundled-package-index.js';
import { FilesystemVerifiedPluginPackageLocator } from '../dist/domains/plugin/external-runtime/filesystem-package-locator.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

const pluginId = 'official.agent-claude-code';
const nativeSessionId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const session = { sessionId: 'test-host-session', model: 'fixture-model', instructions: 'Fixture role' };
const turn = { sessionId: session.sessionId, invocationId: 'fixture-turn', prompt: 'primary message' };

const cases = [
  [
    'delivery error with a single echo',
    false,
    (uuid) => ({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      num_turns: 0,
      user_message_uuid: uuid,
    }),
  ],
  [
    'synthetic API error',
    false,
    (uuid) => ({
      type: 'assistant',
      is_api_error_message: true,
      user_message_uuid: uuid,
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'fixture auth error' }] },
    }),
  ],
  [
    'heartbeat',
    false,
    (uuid) => ({
      type: 'stream_event',
      event: { type: 'ping' },
      user_message_uuids: [uuid],
    }),
  ],
  [
    'local command',
    false,
    (uuid) => ({
      type: 'result',
      subtype: 'success',
      local_command: '/help',
      user_message_uuids: [uuid],
    }),
  ],
  [
    'subagent assistant',
    false,
    (uuid) => ({
      type: 'assistant',
      parent_tool_use_id: 'subagent',
      user_message_uuid: uuid,
      message: { model: 'fixture', content: [] },
    }),
  ],
  [
    'assistant for a foreign UUID',
    false,
    () => ({
      type: 'assistant',
      user_message_uuid: 'unknown-input',
      message: { model: 'fixture', content: [] },
    }),
  ],
  [
    'main assistant with the single UUID form',
    true,
    (uuid) => ({
      type: 'assistant',
      user_message_uuid: uuid,
      message: { model: 'fixture', content: [] },
    }),
  ],
  [
    'main stream with a folded duplicate UUID',
    true,
    (uuid) => ({
      type: 'stream_event',
      event: { type: 'message_start', message: { content: [] } },
      user_message_uuids: [uuid, uuid],
    }),
  ],
  [
    'a model turn that consumed input before erroring',
    true,
    (uuid) => ({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      num_turns: 1,
      user_message_uuids: [uuid],
      usage: { input_tokens: 10, output_tokens: 1 },
    }),
  ],
];

test('the official Claude SDK Worker requires main-query model evidence for first input and Append', async (t) => {
  const { runtime } = await setupBundledOfficialAgentRuntime(t, [pluginId]);
  const locator = new FilesystemVerifiedPluginPackageLocator(runtime.paths.packagesRoot);
  const worker = await locator.resolveInstalledPackage(BUNDLED_PACKAGE_ARCHIVES[pluginId].packageDigest);
  try {
    const entrypoint = pathToFileURL(join(worker.rootDir, worker.manifest.runtime.entrypoint));
    const { createClaudeSdkAdapter } = await import(entrypoint.href);
    for (const primary of [true, false]) {
      for (const [name, consumed, frame] of cases) {
        await t.test(`${primary ? 'first' : 'Append'} ${name}`, async () => {
          const { actions } = createClaudeSdkAdapter(({ prompt }) => ({
            async *[Symbol.asyncIterator]() {
              const inputs = prompt[Symbol.asyncIterator]();
              const first = (await inputs.next()).value;
              yield { type: 'system', subtype: 'init', session_id: nativeSessionId };
              const input = primary ? first : (await inputs.next()).value;
              yield { ...frame(input.uuid), session_id: nativeSessionId };
            },
            close() {},
          }));
          const context = {
            signal: AbortSignal.timeout(5_000),
            nativeRuntime: {
              openProcess() {
                assert.fail('the test uses a synthetic SDK query');
              },
            },
          };
          assert.equal(actions.openSession(session, context).ok, true);
          const deliveryId = primary ? 'primary-id' : 'append-id';
          const output = actions.startTurn({ ...turn, initialDeliveryId: 'primary-id' }, context);
          assert.deepEqual((await output.next()).value, { type: 'native_bound', nativeSessionId });
          if (!primary) {
            assert.deepEqual(await actions.input({ ...turn, deliveryId, text: 'Append message' }, context), {
              status: 'accepted',
            });
          }
          const receipts = (await Array.fromAsync(output)).filter(({ type }) => type === 'input_read');
          assert.deepEqual(receipts, consumed ? [{ type: 'input_read', deliveryId }] : []);
        });
      }
    }
  } finally {
    await worker.release();
  }
});
