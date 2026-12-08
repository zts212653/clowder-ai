import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId, type NativeSessionBinding } from '@cat-cafe/shared';
import { HostProviderLaunchRejected } from '../../src/domains/cats/services/agents/session-contract/types.js';
import type { AgentAdapterRuntimeGrant } from '../../src/domains/plugin/declared/agent-adapter-access.js';
import {
  readSavedAgyRecovery,
  SavedAgyResumeUnavailable,
} from '../../src/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-saved-recovery.js';
import { grantAgentAdapterNativeRuntime as grant } from '../../src/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import type { AgentAdapterSessionScope } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';
import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';

const ref = { pluginId: 'official.agent-agy', contributionId: 'agy' };
const { admission } = officialAgentArchiveFixture(ref.pluginId, ref.contributionId);
const attachmentRejected = 'AGY ACP 仅支持文本和图片输入，本次请求未送出。';
const accountRejected = 'AGY ACP 未获准执行当前会话或回合，本次请求未送出。';

test('saved AGY ACP validates the new turn while recovering the original durable Host session', async (t) => {
  const nativeId = '76717c81-70fa-417f-82fb-03964cec5b9e';
  const audit = {
    invocationId: 'turn-after-restart',
    executionId: 'new-dispatch',
    threadId: 'original-thread',
    userId: 'original-owner',
    catId: createCatId('saved-agy-fixture'),
  };
  const binding: NativeSessionBinding = {
    v: 1,
    carrier: 'agy_acp',
    cliSessionId: nativeId,
    workspaceRoot: process.cwd(),
    profileHome: join(process.cwd(), 'fixture-profile'),
    l0Hash: 'fixture',
    model: 'fixture-model',
    permissionMode: 'request-review',
    agentName: `cat-cafe-${audit.catId}`,
  };
  const original = {
    id: 'original-host-session',
    status: 'active' as const,
    seq: 1,
    messageCount: 2,
    compressionCount: null,
    createdAt: 1,
    updatedAt: 2,
    threadId: audit.threadId,
    userId: audit.userId,
    catId: audit.catId,
    cliSessionId: nativeId,
    nativeSessionBinding: binding,
  };
  const get = t.mock.fn((id: string) => (id === original.id ? original : null));
  const hostOptions = {
    hostSessionId: original.id,
    auditContext: audit,
    agyAcpRecovery: { legacyDataRoot: binding.profileHome, store: { get } },
    nativeSessionBinding: binding,
  };
  const scope = {
    sessionId: audit.invocationId,
    cwd: binding.workspaceRoot,
    instructions: 'Fixture',
    resumeNativeSessionId: nativeId,
    resumePolicy: 'fail',
    hostOptions,
  } satisfies AgentAdapterSessionScope;

  await assert.rejects(
    readSavedAgyRecovery({ ...scope, sessionId: 'another-turn' }, audit.catId, nativeId),
    SavedAgyResumeUnavailable,
  );
  assert.equal(get.mock.callCount(), 0);
  const recovery = await readSavedAgyRecovery(scope, audit.catId, nativeId);
  assert.equal(recovery?.hostSessionId, original.id);
  assert.equal(recovery?.resume, nativeId);
  assert.deepEqual(get.mock.calls[0]?.arguments, [original.id]);
  await assert.rejects(
    readSavedAgyRecovery(
      { ...scope, hostOptions: { ...hostOptions, auditContext: { ...audit, userId: 'another-owner' } } },
      audit.catId,
      nativeId,
    ),
    SavedAgyResumeUnavailable,
  );
});

test(
  'saved AGY ACP admits images and rejects foreign packages, fallback resume, and non-image files before launch',
  { timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'saved-agy-acp-'));
    const template = join(root, 'cat-template.json');
    const catId = createCatId('saved-agy-fixture');
    const config = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' as const };
    const model = 'gemini-4-argon-high';
    writeFileSync(template, JSON.stringify({ breeds: [{ catId, variants: [{ acp: config }] }] }));
    const original = catRegistry.getAllConfigs();
    catRegistry.register(catId, {
      id: catId,
      name: 'AGY ACP fixture',
      displayName: 'AGY ACP fixture',
      avatar: '/fixture.png',
      color: { primary: '#000000', secondary: '#ffffff' },
      mentionPatterns: [],
      clientId: 'acp',
      carrier: 'acp',
      defaultModel: model,
      mcpSupport: false,
      roleDescription: 'Fixture',
      personality: 'Fixture',
      configurationTemplatePath: template,
    });
    t.after(() => {
      catRegistry.reset();
      Object.entries(original).forEach(([id, item]) => {
        catRegistry.register(id, item);
      });
      rmSync(root, { recursive: true, force: true });
    });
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
      ...ref,
      action: 'openSession',
      catId,
      pluginInstanceId: admission.instance.pluginInstanceId,
      packageDigest: admission.instance.packageDigest,
      packageProvenance: admission.packageRecord.provenance,
      activationSignal: t.signal,
      hostSession: scope,
    } satisfies Parameters<AgentAdapterRuntimeGrant>[0];
    assert.equal(grant({ ...request, packageDigest: 'unreviewed' }), undefined);
    assert.equal(
      grant({
        ...request,
        packageProvenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-agy' },
      }),
      undefined,
    );
    assert.ok(grant(request)?.acpStdio);
    assert.ok(
      grant({
        ...request,
        hostSession: {
          ...scope,
          hostOptions: {
            ...scope.hostOptions,
            frozenAcpMcpServers: [{ name: 'fixture', type: 'http', url: 'https://example.invalid/mcp', headers: [] }],
          },
        },
      })?.acp,
    );
    assert.ok(
      grant({
        ...request,
        hostSession: {
          ...scope,
          hostOptions: {
            executionAccountProjectRoot: root,
            nativeFileAccount: { storage: 'cli_file', credentialHome: root },
          },
        },
      })?.prepare,
    );
    assert.equal(
      grant({
        ...request,
        hostSession: { ...scope, resumeNativeSessionId: 'old-uuid', resumePolicy: 'start_new' },
      }),
      undefined,
    );
    const image = {
      ...scope.hostOptions,
      contentBlocks: [{ type: 'image' as const, url: '/uploads/fixture.png' }],
    };
    assert.ok(grant({ ...request, hostSession: { ...scope, hostOptions: image } })?.acpStdio);
    const attached = {
      ...scope.hostOptions,
      contentBlocks: [
        {
          type: 'file' as const,
          url: '/uploads/fixture.txt',
          fileName: 'fixture.txt',
          mimeType: 'text/plain',
          fileSize: 1,
        },
      ],
    };
    assert.throws(
      () => grant({ ...request, hostSession: { ...scope, hostOptions: attached } }),
      (error) => error instanceof HostProviderLaunchRejected && error.message === attachmentRejected,
    );

    const { registry, setEnabled } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
    const provider = registry.resolve(ref, { catId });
    assert.ok(provider);
    const { hostOptions, ...session } = scope;
    await assert.rejects(provider.openSession({ ...session, hostOptions: attached }, t.signal), {
      message: attachmentRejected,
    });
    await assert.rejects(provider.openSession({ ...session, hostOptions, executionAccount: undefined }, t.signal), {
      message: accountRejected,
    });
    await setEnabled(ref.pluginId, false);
    assert.equal(registry.has(ref), false);
  },
);
