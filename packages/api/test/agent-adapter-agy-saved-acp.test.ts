import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import type { AgentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../src/domains/cats/services/agents/session-contract/types.js';
import { createAgentAdapterV1SessionProvider } from '../src/domains/plugin/declared/agent-adapter/agent-adapter-v1-session-provider.js';
import { resolveSavedAgyAcpV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-acp-grant.js';
import { resolveAgyNativeV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-native-grant.js';
import { agyMcpAdapterDigest } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';
import type { ResolveAgentAdapterV1Grant } from '../src/domains/plugin/declared/agent-adapter-v1-access.js';
import { setupAgentAdapterV1Archive } from './helpers/agent-adapter-v1-archive.js';

const packageDigest = 'sha512-DYQtrZuirXlde2L/T6hB981ckpSrYPkFalZzZXDHgcjMkakvgRV9Mkqc/O/s6wCHWGRMzX3UwBjUyiSnrH35YQ==';
const pluginId = 'official.agent-agy';
const declaration: AgentAdapterDeclaration = {
  protocolVersion: 1,
  id: 'agy',
  operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
};
const admission = {
  instance: { pluginId, pluginInstanceId: 'agy-fixture', packageDigest },
  packageRecord: {
    pluginId,
    packageDigest,
    provenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-agy' },
  },
} as Parameters<ResolveAgentAdapterV1Grant>[0];

test(
  'saved AGY ACP admits only the exact package and rejects attachments before launching',
  {
    timeout: 60_000,
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'saved-agy-acp-'));
    const template = join(root, 'cat-template.json');
    const catId = createCatId('saved-agy-fixture');
    const config = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' as const };
    const model = 'gemini-4-argon-high';
    writeFileSync(template, JSON.stringify({ breeds: [{ catId, variants: [{ acp: config }] }] }));
    const original = catRegistry.getAllConfigs();
    const fixture = Object.values(original)[0];
    assert.ok(fixture);
    catRegistry.register(catId, { ...fixture, id: catId, configurationTemplatePath: template });
    t.after(() => {
      catRegistry.reset();
      Object.entries(original).forEach(([id, item]) => {
        catRegistry.register(id, item);
      });
      rmSync(root, { recursive: true, force: true });
    });

    assert.equal(
      resolveSavedAgyAcpV1Grant(
        { ...admission, instance: { ...admission.instance, packageDigest: 'unreviewed' } },
        declaration,
      ),
      undefined,
    );
    const grant = resolveSavedAgyAcpV1Grant(admission, declaration);
    assert.ok(grant?.requireExactSavedResume);
    const scope = {
      sessionId: 'saved-host',
      cwd: root,
      instructions: 'Isolated role',
      model,
      executionAccount: {
        authType: 'oauth' as const,
        accountRef: 'saved-google',
        accountRevision: 'one',
        displayName: 'Fixture',
      },
      hostOptions: {
        registeredAcpLaunch: {
          projectRoot: root,
          config,
          agyProfile: { enabled: true, carrier: 'acp' as const, profileId: 'fixture', model },
        },
      },
    };
    const request = {
      action: 'openSession' as const,
      catId,
      lifetime: new AbortController().signal,
      packageRoot: root,
    };
    assert.ok(grant.nativeRuntime({ ...request, hostSession: scope })?.acpStdio);
    const combined = resolveAgyNativeV1Grant(admission, declaration);
    assert.ok(combined?.nativeRuntime({ ...request, hostSession: scope })?.acpStdio);
    const paired = resolveAgyNativeV1Grant(
      {
        instance: { ...admission.instance, packageDigest: agyMcpAdapterDigest },
        packageRecord: { ...admission.packageRecord, packageDigest: agyMcpAdapterDigest },
      },
      declaration,
    );
    assert.ok(paired?.nativeRuntime({ ...request, hostSession: scope })?.acp);
    assert.ok(
      combined?.nativeRuntime({
        ...request,
        hostSession: {
          ...scope,
          hostOptions: {
            executionAccountProjectRoot: root,
            agyAccount: { storage: 'cli_file', credentialHome: root },
          },
        },
      })?.prepare,
    );
    assert.equal(
      grant.nativeRuntime({
        ...request,
        hostSession: { ...scope, resumeNativeSessionId: 'old-uuid', resumePolicy: 'start_new' },
      }),
      undefined,
    );
    assert.throws(
      () =>
        grant.nativeRuntime({
          ...request,
          hostSession: {
            ...scope,
            hostOptions: {
              ...scope.hostOptions,
              contentBlocks: [{ type: 'image', url: 'fixture.png' }],
            },
          },
        }),
      HostProviderLaunchRejected,
    );

    const archive = process.env.CLOWDER_AGY_SAVED_ACP_ARCHIVE;
    await t.test(
      'the paired archive on the normal V1 registry rejects attachments before Worker launch',
      { skip: !archive },
      async (fixture) => {
        assert.ok(archive);
        const registry = new SessionImplementationRegistry();
        const { manager } = await setupAgentAdapterV1Archive(fixture, registry, resolveAgyNativeV1Grant);
        await manager.install({ source: { kind: 'local-archive', path: archive } });
        const installed = (await manager.get(pluginId)).plugin;
        await manager.setEnabled(pluginId, { enabled: true, expectedRevision: installed.lifecycleRevision });
        const provider = registry.resolve({ pluginId, contributionId: 'agy' }, { catId });
        assert.ok(provider);
        await assert.rejects(
          provider.openSession(
            {
              ...scope,
              hostOptions: { ...scope.hostOptions, contentBlocks: [{ type: 'image', url: 'fixture.png' }] },
            },
            request.lifetime,
          ),
          (error) =>
            error instanceof HostProviderLaunchRejected && error.message === 'AGY ACP 仅支持文本输入，本次请求未送出。',
        );
        await assert.rejects(
          provider.openSession({ ...scope, executionAccount: undefined }, request.lifetime),
          (error) =>
            error instanceof HostProviderLaunchRejected &&
            error.message === 'AGY ACP 未获准执行当前会话或回合，本次请求未送出。',
        );
        const active = (await manager.get(pluginId)).plugin;
        await manager.setEnabled(pluginId, { enabled: false, expectedRevision: active.lifecycleRevision });
      },
    );
  },
);

test('an unavailable saved AGY native ID never opens a successor in V1', async () => {
  const opens: unknown[] = [];
  const signal = new AbortController().signal;
  const provider = createAgentAdapterV1SessionProvider(
    async (action, params) => {
      assert.equal(action, 'openSession');
      opens.push(params.resume);
      return { ok: false, code: 'resume_unavailable', reason: 'Fixture conversation unavailable' };
    },
    signal,
    { requireExactSavedResume: true },
  );
  const result = await provider.openSession(
    {
      sessionId: 'original-host',
      cwd: tmpdir(),
      instructions: 'Isolated role',
      resume: { nativeSessionId: 'original-native', onUnavailable: 'start_new' },
    },
    signal,
  );
  assert.equal(result.ok, false);
  assert.deepEqual(opens, [{ nativeSessionId: 'original-native', onUnavailable: 'fail' }]);
});
