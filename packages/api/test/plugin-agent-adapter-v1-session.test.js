import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import { tarArchive } from '../scripts/bundled-plugin-artifacts.mjs';
import { canonicalGzip } from '../scripts/canonical-gzip.mjs';

test(
  'only the trusted active V1 Worker gets the exact Host session grant and retained native stream',
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'adapter-v1-session-fixture-'));
    const ref = { pluginId: 'local.adapter-v1-fixture', contributionId: 'print' };
    const declaration = {
      protocolVersion: 1,
      id: ref.contributionId,
      operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
    };
    const manifest = {
      pluginId: ref.pluginId,
      name: 'V1 adapter fixture',
      version: '1.0.0',
      contractVersion: '0.4.0-candidate.2',
      features: [{ id: 'adapter', name: 'Adapter', capabilities: [], resources: [] }],
      runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
    };
    const entrypoint = `
    export default { create: () => ({ start() {
      const sessions = new Map();
      return { actions: {
        describe() { return { protocolVersion: 1, title: 'Fixture' }; },
        detect() { return { candidates: [] }; },
        async openSession(input, context) {
          if ('hostOptions' in input || 'cwd' in input || 'executionAccount' in input) throw Error('unexpected host data');
          if (input.resume.onUnavailable !== 'fail' || context.nativeRuntime.run) throw Error('open grant widened');
          const result = await context.nativeRuntime.prepare({
            hostSessionId: input.sessionId,
            instructions: input.instructions,
            resumeNativeSessionId: input.resume.nativeSessionId,
          }, context.signal);
          sessions.set(input.sessionId, result.nativeSessionId);
          return { ok: true, binding: { state: 'bound', nativeSessionId: result.nativeSessionId } };
        },
        async *startTurn(input, context) {
          if ('hostOptions' in input || 'executionAccount' in input || context.nativeRuntime.prepare)
            throw Error('turn grant widened');
          const stream = await context.nativeRuntime.run({
            hostSessionId: input.sessionId, args: [sessions.get(input.sessionId)], stdin: input.prompt,
          }, context.signal);
          for await (const row of stream) {
            if (row.kind === 'record') yield { type: 'output', text: row.value };
            else yield { type: 'done', outcome: row.code === 0 ? 'completed' : 'failed' };
          }
        },
        cancel() { return { ok: true }; },
        release(input) { sessions.delete(input.sessionId); return { ok: true }; },
      }, stop() { sessions.clear(); } };
    } }) };
  `;
    const bytes = canonicalGzip(
      tarArchive(
        Object.entries({
          'package.json': JSON.stringify({ name: 'adapter-v1-fixture', version: manifest.version, type: 'module' }),
          'manifest.json': JSON.stringify(manifest),
          'agent-adapter.json': JSON.stringify(declaration),
          'entrypoint.mjs': entrypoint,
        }).map(([name, contents]) => ({ name: 'package/' + name, bytes: Buffer.from(contents) })),
      ),
    );
    const digest = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const archive = join(root, 'adapter.tgz');
    await writeFile(archive, bytes);

    const registry = new SessionImplementationRegistry();
    const account = { accountRef: 'fixture', authType: 'api_key', accountRevision: 'fixture-revision' };
    const prepared = [];
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot: root,
      agentSessionImplementations: registry,
      resolveAgentAdapterV1Grant({ instance }, current) {
        if (
          instance.packageDigest !== digest ||
          instance.pluginId !== ref.pluginId ||
          current.id !== ref.contributionId
        )
          return;
        return {
          requireExactSavedResume: true,
          nativeRuntime({ action, hostSession }) {
            if (action === 'openSession')
              return {
                async prepare(input, signal) {
                  signal.throwIfAborted();
                  assert.deepEqual(hostSession.executionAccount, account);
                  assert.equal(input.hostSessionId, hostSession.sessionId);
                  assert.equal(input.resumeNativeSessionId, hostSession.resumeNativeSessionId);
                  prepared.push(input.resumeNativeSessionId);
                  return { nativeSessionId: input.resumeNativeSessionId };
                },
              };
            if (action === 'startTurn')
              return {
                async *run(input, signal) {
                  signal.throwIfAborted();
                  assert.deepEqual(input.args, [hostSession.nativeSessionId]);
                  assert.equal(input.stdin, hostSession.prompt);
                  yield { kind: 'record', value: 'first:' + input.stdin };
                  yield { kind: 'record', value: 'second:' + input.args[0] };
                  if (input.stdin === 'reload') hostSession.recordNativeExitDiagnostic('kimi_session_updated');
                  yield { kind: 'exit', code: input.stdin === 'reload' ? 1 : 0 };
                },
              };
          },
        };
      },
      messageStore: new MessageStore(),
      contract: { manifestContractRange: '0.4.0-candidate.2', validateManifest },
    });
    t.after(() => runtime.shutdown('v1-session-fixture'));
    const { manager } = createPluginManagerRuntimeComposition({
      runtime,
      catalogManifests: [],
      catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
    });
    await manager.install({ source: { kind: 'local-archive', path: archive } });
    assert.equal(registry.has(ref), false);
    async function toggle(enabled) {
      const { plugin } = await manager.get(ref.pluginId);
      return manager.setEnabled(ref.pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
    }
    await toggle(true);

    const service = new RegisteredSessionAgentService({ catId: 'fixture', registry, ref });
    const invoke = (prompt, executionAccount = account) =>
      Array.fromAsync(
        service.invoke(prompt, {
          hostSessionId: 'host-session',
          invocationId: 'turn-' + prompt,
          sessionId: 'old-native',
          workingDirectory: root,
          executionAccount,
          accountEnv: { SEED_CREDENTIAL: 'synthetic-host-only' },
        }),
      );
    const success = await invoke('hello');
    assert.deepEqual(prepared, ['old-native']);
    assert.deepEqual(
      success.filter(({ type }) => type === 'text').map(({ content }) => content),
      ['first:hello', 'second:old-native'],
    );
    assert.equal(success.at(-1).metadata.sessionId, 'old-native');
    const changed = await invoke('changed-account', { ...account, accountRevision: 'different' });
    assert.equal(changed.at(-1).errorCode, 'session_unavailable');
    const conflict = await invoke('reload');
    assert.equal(conflict.at(-1).errorCode, 'kimi_session_updated');
    assert.equal(conflict.at(-1).metadata.sessionId, 'old-native');

    await toggle(false);
    assert.equal(registry.has(ref), false);
    const disabled = await invoke('disabled');
    assert.equal(disabled.at(-1).errorCode, 'session_implementation_unavailable');
  },
);
