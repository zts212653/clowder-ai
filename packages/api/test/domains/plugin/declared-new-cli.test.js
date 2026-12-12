import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import { validatePluginCatalog } from '@clowder-ai/plugin-contract';
import { SessionImplementationRegistry } from '../../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createHostOfficialPluginCatalog } from '../../../dist/domains/plugin/manager/host-official-catalog.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../../dist/domains/plugin/runtime-composition.js';

const worker = `
async function run(planId, input, { nativeRuntime, signal }) {
  const child = await nativeRuntime.openProcess({ planId, hostSessionId: input.sessionId }, signal);
  try {
    const [parts, status] = await Promise.all([
      Array.fromAsync(child.stdout),
      child.exit[Symbol.asyncIterator]().next(),
    ]);
    if (status.value?.code !== 0 || status.value?.signal !== null) return;
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } finally {
    await child.terminate();
  }
}
export default { create: () => ({ start: () => {
  const sessions = new Map();
  return { actions: {
    'demo.describe': () => ({
      title: 'Declared CLI',
      applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' },
    }),
    'demo.detect': (_, { nativeRuntime, signal }) => nativeRuntime.inspect(signal),
    async 'demo.openSession'(input, context) {
      const result = await run('open', input, context);
      if (!result || (input.resume && result.id !== input.resume.nativeSessionId))
        return { ok: false, code: 'resume_unavailable' };
      sessions.set(input.sessionId, result.id);
      return { ok: true, binding: { state: 'bound', nativeSessionId: result.id } };
    },
    async *'demo.startTurn'(input, context) {
      const result = await run('turn', input, context);
      if (!result || result.id !== sessions.get(input.sessionId)) {
        yield { type: 'done', outcome: 'failed', errorCode: 'unconfirmed_binding' };
        return;
      }
      yield { type: 'native_bound', nativeSessionId: result.id };
      yield { type: 'output', text: result.reply };
      yield { type: 'done', outcome: 'completed' };
    },
    'demo.cancel': () => ({ ok: false, code: 'turn_ended' }),
    'demo.release': ({ sessionId }) => { sessions.delete(sessionId); return { ok: true }; },
  }, stop: () => sessions.clear() };
} }) };
`;

test('a catalog CLI can install, launch and resume through its declaration alone', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'declared-new-cli-'));
  const projectRoot = join(root, 'workspace');
  const packageRoot = join(root, 'package');
  await Promise.all([mkdir(projectRoot), mkdir(packageRoot)]);
  const registry = new SessionImplementationRegistry();
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    agentSessionImplementations: registry,
    messageStore: new MessageStore(),
  });
  const previousPath = process.env.PATH;
  process.env.PATH = [dirname(process.execPath), previousPath].join(delimiter);
  t.after(async () => {
    try {
      await runtime.shutdown('test');
    } finally {
      process.env.PATH = previousPath;
      assert.equal(dirname(await realpath(root)), temp);
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const ref = { pluginId: 'test.declared-cli', contributionId: 'demo' };
  const packageName = '@fixture/declared-cli';
  const version = '1.0.0';
  const manifest = {
    pluginId: ref.pluginId,
    version,
    contractVersion: '0.4.0-candidate.2',
    name: 'Declared CLI',
    description: 'Synthetic declared CLI for a Host transport test.',
    icon: { type: 'svg', src: 'fixture.svg' },
    features: [{ id: ref.contributionId, name: 'Declared CLI', resources: [] }],
    runtime: { transport: 'builtin', entrypoint: 'worker.mjs', dataDirectory: 'declared-cli' },
  };
  const executable = { source: 'path', command: basename(process.execPath) };
  const common = { executable, cwd: 'workspace', transport: 'stdio' };
  const state = 'fixture-native-id.txt';
  const open = `const fs=require('node:fs');const resume=process.argv[2];const file=${JSON.stringify(state)};
if (!resume) fs.writeFileSync(file,require('node:crypto').randomUUID());
const id=fs.readFileSync(file,'utf8');if(resume&&resume!==id)process.exit(2);
console.log(JSON.stringify({id}));`;
  const turn = `const fs=require('node:fs');
console.log(JSON.stringify({id:fs.readFileSync(${JSON.stringify(state)},'utf8'),reply:'Native: '+process.argv[1]}));`;
  await Promise.all([
    writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version })),
    writeFile(join(packageRoot, 'plugin.yaml'), JSON.stringify(manifest)),
    writeFile(join(packageRoot, 'fixture.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
    writeFile(join(packageRoot, 'worker.mjs'), worker),
    writeFile(
      join(packageRoot, 'agent-adapter-v2.json'),
      JSON.stringify({
        protocolVersion: 2,
        adapters: [
          {
            id: ref.contributionId,
            clientId: 'fixture-native-cli',
            carriers: ['cli'],
            operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
            sessionIdPattern: '^[0-9a-f-]{36}$',
            launchPlan: [
              {
                ...common,
                id: 'open',
                action: 'openSession',
                args: ['-e', open, '--', { input: 'resumeSessionId', flag: '--resume' }],
              },
              { ...common, id: 'turn', action: 'startTurn', args: ['-e', turn, '--', { input: 'prompt' }] },
            ],
          },
        ],
      }),
    ),
  ]);
  await promisify(execFile)('tar', ['-czf', 'plugin.tgz', 'package'], { cwd: root });
  const archive = await readFile(join(root, 'plugin.tgz'));
  const archiveUrl = `https://registry.npmjs.org/${packageName}/-/declared-cli-${version}.tgz`;
  const packageDigest = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  const catalog = {
    schemaVersion: '1',
    plugins: [
      {
        pluginId: ref.pluginId,
        name: manifest.name,
        description: manifest.description,
        icon: manifest.icon,
        publisher: { id: 'fixture', name: 'Fixture' },
        keywords: ['cli'],
        versions: [
          {
            version,
            contractVersion: manifest.contractVersion,
            manifestPath: 'plugin.yaml',
            artifact: {
              kind: 'npm',
              packageName,
              version,
              tarballUrl: archiveUrl,
              integrity: packageDigest,
              shasum: createHash('sha1').update(archive).digest('hex'),
              provenance: {
                repository: 'https://github.com/clowder-fixture/declared-cli',
                sourceDirectory: 'packages/declared-cli',
              },
            },
          },
        ],
      },
    ],
  };
  const validated = validatePluginCatalog(catalog);
  assert.ok(validated.valid, JSON.stringify(validated.errors));
  const catalogProvider = createHostOfficialPluginCatalog(async () => catalog);
  const snapshot = await catalogProvider.snapshot();
  assert.equal(snapshot.status, 'fresh', snapshot.errorCode);
  assert.ok(
    snapshot.entries.some(
      ({ catalogId, packageDigest: digest }) => catalogId === ref.pluginId && digest === packageDigest,
    ),
  );
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [],
    catalogProvider,
    fetchOfficialArchive: async (requested) => {
      assert.equal(requested.archiveUrl, archiveUrl);
      assert.equal(requested.packageDigest, packageDigest);
      return archive;
    },
  });
  await manager.install({
    source: { kind: 'catalog', catalogId: ref.pluginId },
    expectedVersion: version,
    expectedDigest: packageDigest,
  });
  const installed = (await manager.get(ref.pluginId)).plugin;
  await manager.setEnabled(ref.pluginId, { enabled: true, expectedRevision: installed.lifecycleRevision });
  const authority = await runtime.inventoryStore.readCurrentAuthority(ref.pluginId);
  assert.equal(authority.packageRecord.provenance.kind, 'catalog');
  assert.equal(authority.instance.packageDigest, packageDigest);
  assert.equal(registry.has(ref), true);
  assert.deepEqual(await runtime.agentAdaptersV2.detect(ref), { status: 'ready' });

  const catId = 'demo-cli-fixture';
  const get = catRegistry.tryGet.bind(catRegistry);
  t.mock.method(catRegistry, 'tryGet', (id) =>
    id === catId
      ? { config: { carrier: 'cli', agentProvider: `plugin:${ref.pluginId}/${ref.contributionId}` } }
      : get(id),
  );
  const service = new RegisteredSessionAgentService({
    catId,
    ref,
    registry,
    metadata: { provider: 'fixture-native-cli' },
    resolveInstructions: async () => 'Fixture',
  });
  const invoke = (prompt, invocationId, sessionId) =>
    Array.fromAsync(
      service.invoke(prompt, {
        invocationId,
        hostSessionId: invocationId,
        sessionId,
        workingDirectory: projectRoot,
        signal: t.signal,
      }),
    );
  const initial = await invoke('hello', 'initial');
  const native = await readFile(join(projectRoot, state), 'utf8');
  assert.equal(initial.find((event) => event.type === 'session_init')?.sessionId, native);
  assert.equal(initial.find((event) => event.type === 'text')?.content, 'Native: hello');
  assert.equal(initial.at(-1)?.providerOutcome, 'completed');
  await service.releaseAll('fixture-reopen');
  const resumed = await invoke('again', 'resumed', native);
  assert.equal(resumed.find((event) => event.type === 'session_init')?.sessionId, native);
  assert.equal(resumed.find((event) => event.type === 'text')?.content, 'Native: again');
  assert.equal(resumed.at(-1)?.providerOutcome, 'completed');
  assert.equal(await readFile(join(projectRoot, state), 'utf8'), native);

  const enabled = (await manager.get(ref.pluginId)).plugin;
  await manager.setEnabled(ref.pluginId, { enabled: false, expectedRevision: enabled.lifecycleRevision });
  assert.equal(registry.has(ref), false);
  await assert.rejects(runtime.agentAdaptersV2.detect(ref), { code: 'INSTANCE_NOT_RUNNABLE' });
  await service.releaseAll('fixture-end');
});
