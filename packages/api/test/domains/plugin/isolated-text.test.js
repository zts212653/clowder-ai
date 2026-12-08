import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { SessionImplementationRegistry } from '../../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../../../dist/domains/plugin/carrier/plugin-owner-request-context.js';
import { createAgentAdapterV2Access } from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { agentAdapterDeclaration } from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';
import { createIsolatedAgentAdapterLauncher } from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-isolated-text.js';
import { createPluginWorkspaceTextHost } from '../../../dist/domains/plugin/host-surface/neutral/workspace-text.js';
import { createPluginNeutralHost } from '../../../dist/domains/plugin/host-surface/plugin-neutral-host.js';
import { readWindowsJobOwnerRecords } from '../../../dist/utils/windows-job-owner.js';

const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];
const testRoot = resolve(tmpdir());
const adapter = { id: 'echo', clientId: 'fixture', carriers: ['cli'], operations };
const isolated = {
  protocolVersion: 2,
  adapters: [{ ...adapter, operations: [...operations, 'runIsolatedText'], capabilities: { isolatedText: true } }],
};
const pluginId = 'fixture.text';
const pluginInstanceId = 'fixture-instance';
const packageDigest = 'fixture-digest';
const ownerUserId = 'fixture-owner';
const instance = {
  pluginId,
  pluginInstanceId,
  packageDigest,
  lifecycleRevision: 1,
  lifecycleState: 'installed',
  activationState: 'enabled',
  configReadiness: 'ready',
  runtimeState: 'healthy',
};
const manifest = {
  pluginId,
  version: '1.0.0',
  runtime: { transport: 'builtin', entrypoint: './adapter.mjs' },
  features: [
    {
      id: 'echo',
      resources: [
        { type: 'host-capability', id: 'isolated-text' },
        { type: 'host-capability', id: 'workspace-text' },
      ],
    },
  ],
};

test('a V2 adapter opts into the isolated text operation without changing the legacy declaration', () => {
  assert.equal(agentAdapterDeclaration.safeParse({ protocolVersion: 2, adapters: [adapter] }).success, true);
  const result = agentAdapterDeclaration.safeParse(isolated);
  assert.equal(result.success, true, 'the isolated text capability and executable operation must be recognized');
  const accountCapability = { isolatedText: true, isolatedTextAuth: { protocol: 'fixture-http' } };
  assert.equal(
    agentAdapterDeclaration.safeParse({
      protocolVersion: 2,
      adapters: [{ ...isolated.adapters[0], capabilities: accountCapability }],
    }).success,
    true,
    'an adapter can restrict isolated text to a bound account protocol',
  );
  assert.equal(
    agentAdapterDeclaration.safeParse({
      protocolVersion: 2,
      adapters: [{ ...adapter, capabilities: { isolatedTextAuth: accountCapability.isolatedTextAuth } }],
    }).success,
    false,
    'ordinary actions cannot request isolated account credentials',
  );
  assert.equal(
    agentAdapterDeclaration.safeParse({
      protocolVersion: 2,
      adapters: [{ ...adapter, capabilities: { isolatedText: true } }],
    }).success,
    false,
  );
});

test('a registered V2 adapter answers in a fresh owned process using the separate opt-in port', async (t) => {
  const root = await mkdtemp(join(testRoot, 'text-adapter-'));
  const pkg = join(root, 'package');
  const hostData = join(root, 'host-data');
  await mkdir(pkg);
  await mkdir(hostData);
  const source = join(pkg, 'adapter.mjs');
  const privateFile = join(root, 'private.txt');
  await writeFile(privateFile, 'private fixture');
  await writeFile(
    source,
    `
    import { readFileSync, readdirSync, statSync } from 'node:fs';
    export default {
      create() { return { start(host) { return { actions: {
        async 'echo.runIsolatedText'(input, context) {
          if (input.toolExecutionPolicy !== 'none' || Object.keys(host).length !== 0 ||
              !context.signal || context.nativeRuntime || readdirSync(process.cwd()).length ||
              process.env.ISOLATED_TEXT_FIXTURE_PRIVATE !== undefined ||
              process.permission.has('child') || process.permission.has('fs.write', process.cwd()) ||
              (process.platform !== 'win32' && (statSync(process.cwd()).mode & 511) !== 448)) {
            throw new Error('Isolation boundary was not applied');
          }
          try {
            readFileSync(${JSON.stringify(privateFile)});
            throw new Error('Private file unexpectedly readable');
          } catch (error) {
            if (error.code !== 'ERR_ACCESS_DENIED') throw error;
          }
          if (input.text === 'hold') await new Promise(() => setInterval(() => {}, 1000));
          return { status: 'completed', text: input.text };
        },
      } }; } }; },
    };
  `,
  );
  const previousPrivate = process.env.ISOLATED_TEXT_FIXTURE_PRIVATE;
  process.env.ISOLATED_TEXT_FIXTURE_PRIVATE = 'fake-parent-value';
  t.after(async () => {
    if (previousPrivate === undefined) delete process.env.ISOLATED_TEXT_FIXTURE_PRIVATE;
    else process.env.ISOLATED_TEXT_FIXTURE_PRIVATE = previousPrivate;
    assert.equal(dirname(root), testRoot);
    const evidence = process.platform === 'win32' ? await readWindowsJobOwnerRecords(hostData) : undefined;
    if (!evidence?.records.length) await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const packageRecord = { pluginId, packageDigest, packageState: 'installed', manifest };
  const inventory = {
    readAuthority: async () => ({ instance, packageRecord }),
    readCurrentAuthority: async () => ({ instance, packageRecord }),
    snapshot: async () => ({ instances: [instance] }),
  };
  const catId = 'isolated-adapter-fixture';
  const ref = { pluginId, contributionId: 'echo' };
  catRegistry.register(catId, {
    id: catId,
    displayName: 'Fixture',
    defaultModel: 'fixture',
    clientId: 'acp',
    agentProvider: `plugin:${pluginId}/echo`,
  });
  const lifetime = new AbortController();
  let acquisitions = 0;
  let verifications = 0;
  let launchFailure;
  let holdCurrentChecks = 0;
  const launchReached = Promise.withResolvers();
  const launcher = createIsolatedAgentAdapterLauncher({
    dataDir: hostData,
    packages: {
      async resolveInstalledPackage(digest) {
        assert.equal(digest, packageDigest);
        acquisitions++;
        return {
          rootDir: pkg,
          manifest,
          async verifyIntegrity() {
            verifications++;
          },
          async release() {},
        };
      },
    },
  });
  const registry = new SessionImplementationRegistry();
  const access = createAgentAdapterV2Access(
    inventory,
    {
      agentAdapterV2: () => agentAdapterDeclaration.parse(isolated),
      agentAdapterPackageRoot: () => pkg,
      operationActivationSignal: () => lifetime.signal,
      async invoke() {
        throw new Error('The ordinary action runtime must not run');
      },
    },
    undefined,
    undefined,
    (record, action, text, signal, assertCurrent) =>
      launcher(record, action, text, signal, async () => {
        await assertCurrent();
        if (text === 'hold' && ++holdCurrentChecks === 2) {
          setTimeout(launchReached.resolve, 200);
        }
      }).catch((error) => {
        launchFailure = error;
        throw error;
      }),
  );
  const release = access.registerSession({ instance, packageRecord }, registry);
  assert.ok(release);
  const service = new RegisteredSessionAgentService({ catId, ref, registry });
  const deps = {
    pluginInstanceId,
    packageDigest,
    assertActivation() {},
    activationSignal: lifetime.signal,
    inventory,
    isolatedText: {
      listMemberIds: () => [catId, 'missing'],
      prepare: (id) => (id === catId ? service.prepareIsolatedText() : undefined),
    },
    workspaceOwnerUserId: ownerUserId,
  };
  const host = await createPluginNeutralHost(deps);
  const undeclared = await createPluginNeutralHost({
    ...deps,
    inventory: {
      ...inventory,
      readAuthority: async () => ({
        instance,
        packageRecord: { ...packageRecord, manifest: { ...manifest, features: [] } },
      }),
    },
  });
  assert.equal(undeclared.isolatedText, undefined);
  assert.equal(undeclared.workspaceRead, undefined);
  assert.ok(host.isolatedText);
  assert.ok(host.workspaceRead);
  assert.deepEqual(await host.isolatedText.listEligibleMemberIds(), [catId]);
  const cancelled = AbortSignal.abort();
  assert.deepEqual(await host.isolatedText.run({ catId, text: 'stopped' }, cancelled), { status: 'unavailable' });
  assert.deepEqual(await host.isolatedText.run({ catId, text: '猫'.repeat(10_923) }), { status: 'unavailable' });
  assert.equal(acquisitions, 0);
  const answer = await host.isolatedText.run({ catId, text: '你好' });
  if (launchFailure) throw launchFailure;
  assert.deepEqual(answer, { status: 'completed', text: '你好' });
  assert.deepEqual(await readdir(join(hostData, 'isolated-text')), []);
  if (process.platform === 'win32') assert.deepEqual((await readWindowsJobOwnerRecords(hostData)).records, []);
  assert.equal(acquisitions, 1);
  assert.equal(verifications, 1);
  const stopped = host.isolatedText.run({ catId, text: 'hold' });
  await Promise.race([
    launchReached.promise,
    stopped.then(() => {
      throw launchFailure ?? new Error('The isolated runtime did not reach launch');
    }),
  ]);
  if (process.platform === 'win32') assert.equal((await readWindowsJobOwnerRecords(hostData)).records.length, 1);
  lifetime.abort();
  assert.deepEqual(await stopped, { status: 'unavailable' });
  assert.deepEqual(await readdir(join(hostData, 'isolated-text')), []);
  if (process.platform === 'win32') assert.deepEqual((await readWindowsJobOwnerRecords(hostData)).records, []);
  release();
  assert.deepEqual(await host.isolatedText.listEligibleMemberIds(), []);
  assert.deepEqual(await host.isolatedText.run({ catId, text: 'again' }), { status: 'unavailable' });
  assert.equal(acquisitions, 2);
  assert.deepEqual(await host.isolatedText.run({ catId, text: 'disabled' }), { status: 'unavailable' });
});

test('workspace reads a bounded revision only during its authenticated owner request', async (t) => {
  const fixture = await mkdtemp(join(testRoot, 'workspace-text-port-'));
  const root = join(fixture, 'worktree');
  await mkdir(root);
  await writeFile(join(fixture, 'private.md'), 'outside text');
  await symlink(fixture, join(root, 'escape'), 'junction');
  const textPath = join(root, 'guide.md');
  await writeFile(textPath, 'first revision');
  t.after(async () => {
    assert.equal(dirname(fixture), testRoot);
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = createPluginWorkspaceTextHost({
    pluginInstanceId,
    ownerUserId,
    async assertCurrent() {},
    resolveWorktreeRoot: async (id) => {
      assert.equal(id, 'fixture');
      return { root, canonicalWorktreeId: id };
    },
  });
  const input = { worktreeId: 'fixture', path: 'guide.md' };
  const expectedRevision = 'sha256:' + createHash('sha256').update('first revision').digest('hex');
  const signal = new AbortController().signal;
  const readAs = (userId, run) =>
    withPluginOwnerRequest(
      {
        pluginId,
        contributionId: 'fixture-owner-http',
        userId,
        operation: 'write',
        signal,
        requestIdentity: {
          requestId: 'fixture',
          transportRequestId: 'fixture',
          method: 'POST',
          declaredPath: 'register',
          path: 'register',
          bodyDigest: 'fixture',
          queryDigest: 'fixture',
        },
      },
      () => withPluginOwnerWebhook(pluginId, 'fixture-owner-http', pluginInstanceId, false, () => {}, run),
    );
  assert.deepEqual(await workspace.readText(input), { status: 'unavailable' });
  assert.deepEqual(await readAs('other-owner', () => workspace.readText(input)), { status: 'unavailable' });
  assert.deepEqual(await readAs(ownerUserId, () => workspace.readText(input)), {
    status: 'available',
    text: 'first revision',
    revision: expectedRevision,
  });
  await writeFile(textPath, 'changed revision');
  assert.deepEqual(await readAs(ownerUserId, () => workspace.readText({ ...input, expectedRevision })), {
    status: 'unavailable',
  });
  assert.deepEqual(await readAs(ownerUserId, () => workspace.readText({ ...input, path: '../private.txt' })), {
    status: 'unavailable',
  });
  assert.deepEqual(await readAs(ownerUserId, () => workspace.readText({ ...input, path: 'escape/private.md' })), {
    status: 'unavailable',
  });
  await writeFile(textPath, 'a'.repeat(16_385));
  assert.deepEqual(await readAs(ownerUserId, () => workspace.readText(input)), { status: 'unavailable' });
});
