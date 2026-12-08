import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/index.js';
import { tarArchive } from '../../scripts/bundled-plugin-artifacts.mjs';
import { canonicalGzip } from '../../scripts/canonical-gzip.mjs';

const contractVersion = '0.4.0-candidate.0';
export const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];
export const describe = (version) => ({
  protocolVersion: 1,
  label: `Fixture ${version}`,
  capabilities: {
    resume: { status: 'supported', data: { mode: 'native' } },
    tools: { status: 'unsupported' },
    login: { status: 'unknown', reason: 'not_configured' },
    input: { status: 'unsupported' },
    inspectInput: { status: 'unsupported' },
    compact: { status: 'unsupported' },
    modelCatalog: { status: 'unknown', reason: 'not_probed' },
    quota: { status: 'unsupported' },
  },
});

export async function setup(t, agentSessionImplementations, grantAgentAdapterNativeRuntime) {
  const temp = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(temp, 'agent-adapter-admission-'));
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    agentSessionImplementations,
    grantAgentAdapterNativeRuntime,
    messageStore: new MessageStore(),
    contract: { manifestContractRange: contractVersion, validateManifest },
  });
  t.after(async () => {
    await runtime.shutdown();
    assert.equal(dirname(projectRoot), temp);
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 });
  });
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [],
    catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
  });
  async function install({
    pluginId,
    version = '1.0.0',
    declaration,
    actionNames = operations,
    description = describe(version),
    hangingDescribe = false,
    detection = { candidates: [] },
    extraDeclarations = {},
    executable,
  }) {
    const manifest = {
      pluginId,
      name: pluginId,
      version,
      contractVersion,
      features: [{ id: 'agent', name: 'Agent adapter', capabilities: [], resources: [] }],
      runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
    };
    assert.deepEqual(validateManifest(manifest).errors ?? [], []);
    const entrypoint =
      executable ??
      [
        'let observedAbort = false;',
        'export default { create: () => ({ start: () => ({',
        'actions: Object.fromEntries(' +
          JSON.stringify(actionNames) +
          ".map(name => [name, (input, control) => name === 'describe' ? " +
          (hangingDescribe
            ? `new Promise((_, reject) => {
              if (Object.keys(input).length !== 0 || !control?.signal) {
                reject(new Error('Missing separate adapter call context'));
                return;
              }
              control.signal.addEventListener('abort', () => {
                observedAbort = true;
                reject(control.signal.reason);
              }, { once: true });
            })`
            : JSON.stringify(description)) +
          " : name === 'detect' ? " +
          "(observedAbort ? { candidates: [{id: 'aborted', label: 'Aborted', state: {status: 'unavailable', reason: 'metadata_cancelled'}}] } : " +
          JSON.stringify(detection) +
          ') ' +
          ' : ({name})])),',
        'stop() {}',
        '}) }) };',
      ].join('\n');
    const archive = join(projectRoot, `${pluginId}-${version}.tgz`);
    const files = [
      ['manifest.json', JSON.stringify(manifest)],
      ['package.json', JSON.stringify({ name: pluginId, version, type: 'module' })],
      ...(declaration === undefined ? [] : [['agent-adapter.json', JSON.stringify(declaration)]]),
      ...Object.entries(extraDeclarations).map(([file, value]) => [file, JSON.stringify(value)]),
      ['entrypoint.mjs', entrypoint],
    ].map(([name, content]) => ({ name: `package/${name}`, bytes: Buffer.from(content) }));
    await writeFile(archive, canonicalGzip(tarArchive(files)));
    return manager.install({ source: { kind: 'local-archive', path: archive } });
  }
  return { manager, runtime, install };
}

export const declaration = (id) => ({ protocolVersion: 1, id, operations });

export async function exerciseAdapterProcessLifetime(t, ref, declaration) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'adapter-process-'));
  const registry = new SessionImplementationRegistry();
  const children = [];
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    agentSessionImplementations: registry,
    resolveAgentAdapterV2Transport: ({ instance }, candidate, invokeModule) => {
      if (instance.pluginId !== ref.pluginId || candidate.id !== ref.contributionId) return;
      return (action, params, signal) =>
        invokeModule(action, params, signal, action === 'openSession' ? { openProcess } : undefined);
    },
    messageStore: new MessageStore(),
    contract: { manifestContractRange: '0.4.0-candidate.2', validateManifest },
  });
  t.after(() => runtime.shutdown('adapter-process-test'));
  async function openProcess(input, signal) {
    assert.deepEqual(input, { hostSessionId: 'host-session', args: ['--echo'] });
    signal.throwIfAborted();
    const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
      cwd: projectRoot,
      stdio: 'pipe',
      windowsHide: true,
    });
    const closed = once(child, 'close');
    children.push(closed);
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    await once(child, 'spawn');
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      exit: (async function* () {
        const [code, signal] = await closed;
        yield { code, signal };
      })(),
      write: (chunk) =>
        new Promise((resolve, reject) => {
          child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
        }),
      async endInput() {
        child.stdin.end();
      },
      async terminate() {
        child.kill();
        await closed;
      },
    };
  }
  // Open the outcome stream immediately. Its pending pull leaves RPC available for future turns.
  const source = `
  export default { create: () => ({ start() {
    let active;
    const drain = async (stream) => { for await (const _ of stream) {} };
    return { actions: {
      describe(_, context) {
        if (context.nativeRuntime?.openProcess) throw Error('metadata received the process grant');
        return { title: 'Process fixture' };
      },
      detect() { return { status: 'ready' }; },
      async openSession(input, { nativeRuntime, signal }) {
        const handle = await nativeRuntime.openProcess({ hostSessionId: input.sessionId, args: ['--echo'] }, signal);
        void drain(handle.stderr);
        const [stdout, exit] = [handle.stdout, handle.exit].map((stream) => stream[Symbol.asyncIterator]());
        active = { handle, stdout, outcome: exit.next() };
        return { ok: true, binding: { state: 'bound', nativeSessionId: 'old-native-id' } };
      },
      async *startTurn(input, context) {
        if (context.nativeRuntime?.openProcess) throw Error('turn received the opening grant');
        if (input.prompt === 'finish') {
          await active.handle.endInput();
          const { value } = await active.outcome;
          if (value.code !== 0) throw Error('missing exit status');
          await drain(active.stdout);
          try {
            await active.handle.write(new TextEncoder().encode('stale'));
            throw Error('closed process accepted write');
          } catch (error) {
            if (error.name !== 'InvalidStateError') throw error;
          }
          yield { type: 'output', text: 'closed' };
        } else {
          await active.handle.write(new TextEncoder().encode(input.prompt));
          yield { type: 'output', text: new TextDecoder().decode((await active.stdout.next()).value) };
        }
        yield { type: 'done', outcome: 'completed' };
      },
      cancel() { return { ok: true }; },
      async release() { await active.handle.terminate(); return { ok: true }; },
    }, stop() {} };
  } }) };
`;
  const pack = {
    'manifest.json': JSON.stringify({
      pluginId: ref.pluginId,
      name: 'Process fixture',
      version: '1.0.0',
      contractVersion: '0.4.0-candidate.2',
      features: [{ id: 'agent', name: 'Agent adapter', capabilities: [], resources: [] }],
      runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
    }),
    'package.json': JSON.stringify({ name: ref.pluginId, version: '1.0.0', type: 'module' }),
    'agent-adapter-v2.json': JSON.stringify({ ...declaration, operations: declaration.operations.slice(0, 6) }),
    'entrypoint.mjs': source,
  };
  const archive = join(projectRoot, 'process.tgz');
  await writeFile(
    archive,
    canonicalGzip(
      tarArchive(
        Object.entries(pack).map(([name, content]) => ({
          name: `package/${name}`,
          bytes: Buffer.from(content),
        })),
      ),
    ),
  );
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [],
    catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
  });
  await manager.install({ source: { kind: 'local-archive', path: archive } });
  const toggle = async (enabled) => {
    const { plugin } = await manager.get(ref.pluginId);
    return manager.setEnabled(ref.pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
  };
  await toggle(true);
  const invoke = async (service, prompt) =>
    Array.fromAsync(
      service.invoke(prompt, {
        hostSessionId: 'host-session',
        sessionId: 'old-native-id',
        invocationId: 'turn-' + prompt,
        workingDirectory: projectRoot,
      }),
    );
  const cat = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
  for (const [prompt, output] of [
    ['hello', 'hello'],
    ['again', 'again'],
    ['finish', 'closed'],
  ]) {
    const receipts = await invoke(cat, prompt);
    assert.equal(receipts.find(({ type }) => type === 'text')?.content, output, JSON.stringify(receipts.at(-1)));
    assert.equal(receipts.at(-1).metadata.sessionId, 'old-native-id');
  }
  assert.equal(children.length, 1);
  assert.deepEqual(await children[0], [0, null]);
  const restored = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
  assert.equal((await invoke(restored, 'resume')).find(({ type }) => type === 'text')?.content, 'resume');
  assert.equal(children.length, 2);
  await toggle(false);
  const [code, signal] = await children[1];
  assert.ok(code !== 0 || signal !== null, 'the still-active native child was terminated');
  assert.equal((await invoke(restored, 'unavailable')).at(-1).errorCode, 'session_implementation_unavailable');
}
